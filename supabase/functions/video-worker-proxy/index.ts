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

const CORS = {
  "Access-Control-Allow-Origin": "https://www.fotoscraft.com",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

const WORKER_BASE_URL = (Deno.env.get("WORKER_BASE_URL") ?? "").replace(/\/+$/, "");
const WORKER_API_KEY = Deno.env.get("WORKER_API_KEY") ?? "";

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

Deno.serve(async (req: Request) => {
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
      workerPath = `/api/jobs/${encodeURIComponent(job)}`;
      workerMethod = "GET";
      break;
    case "file": {
      if (!job || !relpath) return jsonError(400, "Missing job or path");
      if (!(await ownsJob(supa, job, user.id))) return jsonError(404, "Not found");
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
        if (parsed?.tier) startTier = String(parsed.tier);
      } catch {
        // ignore — fall back to default tier label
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

      body = JSON.stringify({ ...parsed, run_id: runId });
      workerHeaders.set("content-type", "application/json");
    } else {
      body = req.body ?? undefined;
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
    return jsonError(502, `Worker unreachable: ${msg}`);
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
});
