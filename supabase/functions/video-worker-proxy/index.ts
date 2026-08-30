// FotosCraft — Supabase Edge Function: authenticated proxy to the local
// video/COLMAP reconstruction worker (gui/server.py in the photo3d-pipeline
// repo, reached over an ngrok tunnel).
//
// The worker itself only trusts a shared secret (X-Worker-Key) that must
// never reach the browser — this function holds that secret in its own env
// vars and is the only thing allowed to talk to the tunnel directly. The
// browser talks only to this function, authenticated with the caller's own
// Supabase session (same pattern as create-checkout-session).
//
// Deploy: supabase functions deploy video-worker-proxy
// Secrets: supabase secrets set WORKER_BASE_URL=https://<your>.ngrok-free.app WORKER_API_KEY=...

import { createClient } from "npm:@supabase/supabase-js@2";
import { DEFAULT_ORIGIN, originFor, withCors } from "../_shared/cors.ts";

const CORS = {
  // Fallback only — withCors() stamps the caller's own allowed origin
  // on the way out. See ../_shared/cors.ts.
  "Access-Control-Allow-Origin": DEFAULT_ORIGIN,
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

const WORKER_BASE_URL = (Deno.env.get("WORKER_BASE_URL") ?? "").replace(/\/+$/, "");
const WORKER_API_KEY = Deno.env.get("WORKER_API_KEY") ?? "";

// Every body this proxy forwards is small JSON — `{ source_url }` for upload,
// and `start` builds its own from an allowlist. Nothing legitimate comes close
// to this, so it is a ceiling on abuse rather than a limit anyone will meet.
const MAX_FORWARDED_BODY_BYTES = 16 * 1024;

function jsonError(status: number, error: string) {
  return new Response(JSON.stringify({ error }), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });
}

// The only result files the worker serves. Anything else is a traversal probe.
// Mirrors omegaworker's WEB_FILES — if they drift, a deliverable becomes
// unreachable and the only symptom is a 400 from here. `preview/model.glb` was
// removed from both on 2026-08-04; reconstructions no longer produce one.
const WORKER_FILES = new Set([
  "exports/model.stl",
  "preview/turntable.png",
]);

// deno-lint-ignore no-explicit-any
async function ownsJob(supa: any, jobId: string, userId: string): Promise<boolean> {
  const { data } = await supa
    .from("video_jobs")
    .select("id")
    .eq("id", jobId)
    .eq("user_id", userId)
    .maybeSingle();
  return !!data;
}

// A run id the worker will accept: `fc-` plus 32 hex characters. Generated
// here rather than by the worker because the credit has to be debited against
// it before the job exists — see the `start` branch below. The shape is pinned
// on both sides; the worker refuses anything that does not match.
function newRunId(): string {
  return "fc-" + crypto.randomUUID().replace(/-/g, "");
}

// Platform-wide brake, independent of credits and of the per-user limiter.
//
// Credits are the intended control, but they are only as correct as the code
// that grants them: a bug in the webhook branch, a Stripe test key left live, a
// promo that grants instead of charges, and suddenly the paid gate is not a
// gate. Each run is ~$1.20 of Modal compute that no credit balance can claw
// back once spent.
//
// So this counts actual started jobs, not credits, and refuses past the cap
// whatever the balances say. Sized well above any plausible real day at this
// stage and well below a bill worth panicking about: 200 runs ≈ $240.
const DAILY_JOB_CAP = 200;

// deno-lint-ignore no-explicit-any
async function underDailyCap(supa: any): Promise<boolean> {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const { count, error } = await supa
    .from("video_jobs")
    .select("id", { count: "exact", head: true })
    .gte("created_at", since);
  if (error) {
    console.error("[video-worker-proxy] daily cap check failed:", error.message);
    // Fails CLOSED, unlike the rate limiter above. That one guards against
    // nuisance; this one guards against an unbounded bill, and "the database
    // is unreachable" is not a good reason to start spending freely.
    return false;
  }
  if ((count ?? 0) >= DAILY_JOB_CAP) {
    console.error(`[video-worker-proxy] DAILY CAP HIT: ${count} jobs in 24h ` +
                  `(cap ${DAILY_JOB_CAP}) — refusing new reconstructions`);
    return false;
  }
  return true;
}

// Per-account brake, which the platform cap above is not.
//
// DAILY_JOB_CAP bounds the bill but not who spends it: one account could
// legitimately consume the entire 200 and 503 every other customer. And the
// per-minute limiter bounds *rate*, not *volume* — 1/min sustained is ~1,440
// starts/day, well past the platform cap.
//
// The loop this closes: a run that completes but fails the quality gate is
// reported "failed", and the poller refunds it (deliberately — see migration
// 026). So credits alone never bounded run count. Migration 026 caps refunds;
// this caps starts. Either one alone leaves a gap, because a user can also just
// buy more credits.
//
// Six is above any honest day (a reconstruction is ~37 minutes, so six is most
// of a working day of them) and far below the platform cap.
const DAILY_USER_JOB_CAP = 6;

// deno-lint-ignore no-explicit-any
async function underUserDailyCap(supa: any, userId: string): Promise<boolean> {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const { count, error } = await supa
    .from("video_jobs")
    .select("id", { count: "exact", head: true })
    .eq("user_id", userId)
    .gte("created_at", since);
  if (error) {
    console.error("[video-worker-proxy] per-user cap check failed:", error.message);
    return false; // fail CLOSED, same reasoning as underDailyCap
  }
  if ((count ?? 0) >= DAILY_USER_JOB_CAP) {
    console.warn(`[video-worker-proxy] per-user cap hit: user=${userId} ` +
                 `${count} runs in 24h (cap ${DAILY_USER_JOB_CAP})`);
    return false;
  }
  return true;
}

// One call per user per action per minute. The PK on request_log does the
// work — a duplicate insert means they already called this minute.
// deno-lint-ignore no-explicit-any
async function underRateLimit(supa: any, userId: string, action: string): Promise<boolean> {
  const minute = new Date(Math.floor(Date.now() / 60000) * 60000).toISOString();
  const { error } = await supa.from("request_log").insert({ user_id: userId, action, minute });
  if (!error) return true;
  if (error.code === "23505") return false; // unique violation → already called
  console.error("[video-worker-proxy] rate limit check failed:", error.message);
  return true; // fail open: a logging outage must not block real work
}

// N calls per user per action per minute, built out of the same PK collision.
// Each caller claims one of N numbered slots for the current minute; the first
// free slot wins and all N taken means the limit is reached.
//
// Fail-open on a transient error, like underRateLimit — but NOT fail-open on a
// missing limiter, and the distinction is at the bottom of this function. This
// header used to say it "guards nuisance, not money"; that is wrong for the
// `file` action, whose own comment below traces an egress flood through starved
// status polls to a `stalled` job, and a stalled job is REFUNDED.
//
// The slot scan runs inside Postgres (claim_minute_slot, migration 028) rather
// than as a loop of round trips here. It used to restart at slot 0 on every
// call, so the k-th call in a minute cost k INSERTs — 55 of them to serve 10
// `status` calls — and every call past the limit cost a flat n failed writes
// before answering 429. That inverts a limiter: each refused request cost the
// caller one request and cost us n write attempts.
//
// Same algorithm and the same row shape (`action = "status:3"`), so the PK does
// the work exactly as before and prune_request_log() still collects it.
// deno-lint-ignore no-explicit-any
async function underRateLimitN(supa: any, userId: string, action: string, n: number): Promise<boolean> {
  const minute = new Date(Math.floor(Date.now() / 60000) * 60000).toISOString();
  const { data, error } = await supa.rpc("claim_minute_slot", {
    p_user: userId, p_action: action, p_minute: minute, p_limit: n,
  });
  if (error) {
    // "The function does not exist" is not a transient error, and it is the one
    // error a fail-open limiter must not forgive. This function and its
    // migration deploy separately, so between a deploy and a `db push` — or
    // after a migration that was never run — every call would land here and be
    // waved through, silently and permanently, with nothing but a log line.
    //
    // That is not a nuisance window. The `file` limiter below exists because an
    // unmetered `file` action saturates the tunnel and starves the poller's
    // status polls, and a job the poller cannot reach goes `stalled`, which
    // REFUNDS it — an egress flood turning into free credits.
    //
    // PGRST202 is PostgREST failing to resolve the function in its schema
    // cache; 42883 is Postgres's own undefined_function. The cache reload lags
    // the migration, so both are reachable even with correct deploy order.
    const missing = error.code === "PGRST202" || error.code === "42883";
    if (missing) {
      console.error(`[video-worker-proxy] claim_minute_slot is MISSING (${error.code}) — ` +
                    `refusing ${action}. Push migration 20260809000000.`);
      return false; // fail CLOSED: an absent limiter is not an open door
    }
    console.error("[video-worker-proxy] rate limit check failed:", error.message);
    return true; // fail open, unchanged: a logging outage must not block real work
  }
  return data === true;
}

const handler = async (req: Request): Promise<Response> => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });

  // 1. Require an auth token — no anonymous access to the worker
  const token = req.headers.get("authorization")?.replace("Bearer ", "").trim();
  if (!token) return jsonError(401, "Unauthorized");

  const supa = createClient(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? ""
  );

  // 2. Validate the token belongs to a real user
  const { data: { user }, error: authErr } = await supa.auth.getUser(token);
  if (authErr || !user) return jsonError(401, "Unauthorized");

  if (!WORKER_BASE_URL || !WORKER_API_KEY) {
    return jsonError(503, "Video worker is not configured");
  }

  // 3. Figure out which worker route this call maps to
  const url = new URL(req.url);
  const action = url.searchParams.get("action");
  const job = url.searchParams.get("job");
  const relpath = url.searchParams.get("path");

  let workerPath: string;
  let workerMethod = req.method;
  switch (action) {
    case "upload":
      // Unmetered before this: the body streams straight through the tunnel to
      // the GPU box, so any account could push unbounded video at it without
      // ever reaching the `start` limiter below.
      if (!(await underRateLimit(supa, user.id, "upload"))) {
        return jsonError(429, "Too many uploads — try again in a minute");
      }
      workerPath = "/api/upload";
      break;
    case "start":
      // Starting a job books GPU time — one per user per minute.
      if (!(await underRateLimit(supa, user.id, "start"))) {
        return jsonError(429, "Too many reconstructions started — try again in a minute");
      }
      // Checked before the credit is debited, so hitting the cap costs the
      // customer nothing and needs no refund.
      if (!(await underDailyCap(supa))) {
        return jsonError(503, "Reconstructions are paused right now — please try again later");
      }
      // Same, per account. Ordered after the platform cap so a saturated
      // platform reads as "paused" rather than blaming the customer.
      if (!(await underUserDailyCap(supa, user.id))) {
        return jsonError(429,
          `You've started ${DAILY_USER_JOB_CAP} reconstructions in the last 24 hours, ` +
          `which is our daily limit per account. Try again tomorrow.`);
      }
      // The credit is taken further down, immediately before the worker call.
      // Not here: everything between here and there can still fail, and a
      // credit consumed for a job that was never started is money taken for
      // nothing.
      workerPath = "/api/jobs";
      break;
    case "status":
      if (!job) return jsonError(400, "Missing job");
      // Verifying the token proves *a* user, not *this* job's user. Without
      // this check any account could read anyone else's job by guessing ids.
      if (!(await ownsJob(supa, job, user.id))) return jsonError(404, "Not found");
      // Cheap per call, but every call occupies a worker request slot, and the
      // poller's once-a-minute status read is what decides whether a run is
      // alive or "stalled" (which refunds). Neither this action nor `file` is
      // reached by the site at all — app.js only calls `upload` and `start` —
      // so anything hitting them in volume is not the product.
      if (!(await underRateLimitN(supa, user.id, "status", 10))) {
        return jsonError(429, "Too many status checks — try again in a minute");
      }
      workerPath = `/api/jobs/${encodeURIComponent(job)}`;
      workerMethod = "GET";
      break;
    case "file": {
      if (!job || !relpath) return jsonError(400, "Missing job or path");
      if (!(await ownsJob(supa, job, user.id))) return jsonError(404, "Not found");
      // `file` was the one action with no limiter at all, and it is the
      // expensive one to leave open: each call streams a whole STL (up to
      // ~95 MiB) out of the worker. Unmetered, an owner replaying it in a loop
      // saturates the tunnel and the worker's request slots, which starves the
      // once-a-minute status polls the poller depends on — and a job the poller
      // cannot reach goes "stalled", which refunds it. So an egress flood turns
      // into free credits for everyone whose run was in flight.
      //
      // Deliberately more permissive than 1/min: a legitimate download is one
      // call, but a resumed/retried browser download is a handful.
      if (!(await underRateLimitN(supa, user.id, "file", 5))) {
        return jsonError(429, "Too many file requests — try again in a minute");
      }
      // `relpath` used to be interpolated raw while `job` was encoded, so
      // ?path=../../../../etc/passwd walked straight out of the job dir.
      // These three are the only files the worker ever exposes.
      if (!WORKER_FILES.has(relpath)) return jsonError(400, "Invalid path");
      workerPath = `/api/jobs/${encodeURIComponent(job)}/file/${relpath}`;
      workerMethod = "GET";
      break;
    }
    default:
      return jsonError(400, "Unknown action");
  }

  // 4. Forward to the worker, attaching the real secret ourselves.
  // For `start`, read the (small) JSON body up front — we need `tier` out of
  // it to record the video_jobs row below, and a Request body can only be
  // read once, so this has to happen before it's handed to fetch().
  const workerHeaders = new Headers({ "X-Worker-Key": WORKER_API_KEY });
  let body: BodyInit | undefined;
  let startTier = "preview";
  let runId = "";
  if (workerMethod === "POST") {
    const contentType = req.headers.get("content-type");
    if (contentType) workerHeaders.set("content-type", contentType);
    if (action === "start") {
      const startBodyText = await req.text();
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(startBodyText);
      } catch {
        return jsonError(400, "Invalid JSON body");
      }

      // `tier` is client-supplied and lands in a TEXT NOT NULL column carrying
      // CHECK (tier IN ('preview','print','studio')) from migration 019. It used
      // to be relayed as-is, so any value outside that set — `"x"`, or `"preview"`
      // with a NUL byte — passed the worker (which ignores tier entirely) and
      // then failed the video_jobs INSERT *after* the run had started. That is
      // the ORPHANED RUN branch: the GPU is burning, but no row exists, so
      // underDailyCap() cannot see it and the 200/day platform cap is disarmed
      // at will. Validate here, before anything is spent.
      const TIERS = new Set(["preview", "print", "studio"]);
      if (parsed.tier !== undefined) {
        const t = String(parsed.tier);
        if (!TIERS.has(t)) return jsonError(400, "Invalid tier");
        startTier = t;
      }

      // Blind SSRF, closed by pinning the origin rather than the scheme.
      //
      // The worker fetches `input_path` server-side, and its whole validation is
      // `startsWith("https://")` — but urllib's default opener follows redirects,
      // so one 302 reaches http://169.254.169.254/ or an RFC1918 address from
      // inside the Modal container. `upload` is also skippable: nothing checked
      // that input_path came from an upload response or belonged to the caller.
      //
      // The only legitimate value is a Supabase Storage signed URL for this
      // user's own object, and both halves of that are known here.
      const SUPA_HOST = new URL(Deno.env.get("SUPABASE_URL") ?? "https://invalid.invalid").host;
      let inputUrl: URL;
      try {
        inputUrl = new URL(String(parsed.input_path ?? ""));
      } catch {
        return jsonError(400, "Invalid input_path");
      }
      if (
        inputUrl.protocol !== "https:" ||
        inputUrl.host !== SUPA_HOST ||
        !inputUrl.pathname.startsWith(`/storage/v1/object/sign/job-files/${user.id}/`)
      ) {
        console.warn(`[video-worker-proxy] rejected input_path user=${user.id} host=${inputUrl.host}`);
        return jsonError(400, "Invalid input_path");
      }
      // The id is ours, not the client's: it keys the credit, the video_jobs
      // row and the run directory on the worker's volume.
      runId = newRunId();

      // Debit BEFORE the worker call, keyed on that id. This is a single
      // atomic UPDATE guarded by a non-negative CHECK, so two simultaneous
      // starts cannot both spend the last credit — the second gets 402 rather
      // than a free ~$1.20 of GPU time. Consuming after the fact would mean
      // reading the balance, starting the job, and hoping; the read and the
      // start are not one operation and the gap is exactly where a free run
      // lives.
      const { data: remaining, error: creditErr } = await supa.rpc(
        "consume_generation_credit",
        { p_user_id: user.id, p_video_job_id: runId },
      );
      if (creditErr) {
        console.error("[video-worker-proxy] credit debit failed:", creditErr.message);
        return jsonError(500, "Could not check your model credits");
      }
      if (remaining === null) {
        // Fail closed. A logging outage may fail open (see underRateLimit);
        // spending money must not.
        return jsonError(402, "You need a model credit to start a reconstruction");
      }
      console.log(`[video-worker-proxy] debited 1 credit user=${user.id} run=${runId} remaining=${remaining}`);

      // Send an explicit object, never `{...parsed}`. Spreading the client's
      // body forwarded every key it chose to include straight to the worker;
      // `/api/jobs` happens to read only `input_path` and `run_id` today, so
      // nothing was exploitable through it — but that is a property of the
      // worker's current parser, not a guarantee, and the two repos deploy
      // independently. An allowlist here means a knob added to the worker
      // later cannot become client-controlled by default.
      body = JSON.stringify({ input_path: inputUrl.toString(), tier: startTier, run_id: runId });
      workerHeaders.set("content-type", "application/json");
    } else {
      // `/api/upload` stopped accepting bytes on 2026-08-04 — it takes a small
      // JSON `{ source_url }` and the browser uploads to Storage itself. This
      // was still streaming `req.body` straight through unbounded, so an
      // authenticated caller could push arbitrary volume at the GPU box once a
      // minute forever, with only the rate limiter between them and the tunnel.
      // Buffer it instead and refuse anything that is not the small body the
      // route is documented to take.
      const raw = await req.text();
      if (raw.length > MAX_FORWARDED_BODY_BYTES) {
        return jsonError(413, "Request body too large");
      }
      body = raw.length ? raw : undefined;
    }
  }

  // Put a debited credit back when the job it paid for never started. Safe to
  // call more than once: the ledger's partial unique index on
  // (video_job_id, reason) makes the second one a no-op.
  async function refundStart(why: string) {
    if (action !== "start" || !runId) return;
    const { error } = await supa.rpc("refund_generation_credit",
      { p_user_id: user.id, p_video_job_id: runId });
    if (error) {
      console.error(`[video-worker-proxy] REFUND FAILED user=${user.id} run=${runId} ` +
                    `after ${why}: ${error.message} — this account is owed a credit`);
    } else {
      console.log(`[video-worker-proxy] refunded credit user=${user.id} run=${runId} after ${why}`);
    }
  }

  let workerResp: Response;
  try {
    workerResp = await fetch(`${WORKER_BASE_URL}${workerPath}`, {
      method: workerMethod,
      headers: workerHeaders,
      body,
      // deno-lint-ignore no-explicit-any
      ...(body ? ({ duplex: "half" } as any) : {}),
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    await refundStart("worker unreachable");
    // The message stays in the log, not in the response. Deno's fetch errors
    // embed the target URL, so returning it handed every authenticated caller
    // the worker's tunnel hostname — the one value this function exists to keep
    // on the server side. With the host known, only X-Worker-Key stands between
    // an attacker and the GPU box directly, bypassing every control here.
    console.error(`[video-worker-proxy] worker unreachable action=${action}: ${msg}`);
    return jsonError(502, "The reconstruction worker is unavailable right now");
  }

  const outHeaders = new Headers(CORS);
  const passThroughContentType = workerResp.headers.get("content-type");
  if (passThroughContentType) outHeaders.set("content-type", passThroughContentType);

  // On a successful job start, record it in video_jobs so the scheduled
  // video-job-poller function can track it to completion without the
  // browser tab needing to stay open.
  if (action === "start") {
    const bodyText = await workerResp.text();
    let jobId: string | undefined;
    try {
      jobId = JSON.parse(bodyText)?.id;
    } catch {
      // worker didn't return JSON — nothing to record
    }

    // The worker refused, or answered with something we cannot track. Either
    // way no reconstruction is running, so the credit goes back.
    if (!workerResp.ok || !jobId) {
      await refundStart(`worker returned ${workerResp.status}`);
      console.error(`[video-worker-proxy] start failed user=${user.id} run=${runId} ` +
                    `status=${workerResp.status}`);
      return new Response(bodyText, { status: workerResp.status, headers: outHeaders });
    }

    // The worker must have used the id we debited against. If it invented its
    // own, the refund path and the poller would key on different strings and a
    // failed run would silently never be refunded.
    if (jobId !== runId) {
      await refundStart(`worker returned id ${jobId}, expected ${runId}`);
      return jsonError(502, "Worker returned an unexpected job id");
    }

    const { error: insertErr } = await supa
      .from("video_jobs")
      .insert({ id: jobId, user_id: user.id, tier: startTier, status: "running" });
    if (insertErr) {
      // The job IS running and is burning GPU time, so this does not refund —
      // but without the row the poller will never see it, never email, and
      // never refund on failure. It has to be loud.
      console.error(`[video-worker-proxy] ORPHANED RUN ${jobId} user=${user.id}: ` +
                    `video_jobs insert failed: ${insertErr.message}`);
    }
    console.log(`[video-worker-proxy] action=start job=${jobId} user=${user.id} status=${workerResp.status}`);
    return new Response(bodyText, { status: workerResp.status, headers: outHeaders });
  }

  console.log(`[video-worker-proxy] action=${action} job=${job ?? ""} user=${user.id} status=${workerResp.status}`);
  return new Response(workerResp.body, { status: workerResp.status, headers: outHeaders });
};

// Every response leaves through withCors so the allow-origin matches the
// caller instead of one hardcoded hostname. Wrapping here rather than at each
// `return` keeps it impossible to add a new early-return that forgets it.
Deno.serve((req: Request) => handler(req).then((res) => withCors(res, req)));
