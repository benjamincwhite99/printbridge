// FotosCraft — Supabase Edge Function: scheduled poller for video/COLMAP
// reconstruction jobs (video_jobs table). Invoked once a minute by Supabase
// Cron (see supabase-migration-005.sql) rather than by any browser — this is
// what lets a job finish and notify the user even if the tab that started it
// was closed hours ago.
//
// Deploy:  supabase functions deploy video-job-poller --no-verify-jwt
// Secrets: supabase secrets set POLLER_SECRET=<random>
//          (WORKER_BASE_URL, WORKER_API_KEY, RESEND_API_KEY already set for
//          video-worker-proxy / notify-* functions)

import { createClient } from "npm:@supabase/supabase-js@2";

const WORKER_BASE_URL = (Deno.env.get("WORKER_BASE_URL") ?? "").replace(/\/+$/, "");
const WORKER_API_KEY = Deno.env.get("WORKER_API_KEY") ?? "";
const RESEND_KEY = Deno.env.get("RESEND_API_KEY") ?? "";
const STALE_AFTER_MS = 3 * 60 * 60 * 1000; // 3 hours unreachable → give up

function esc(str: string): string {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// Comparing a secret is not the same as comparing a string. `!==` short-circuits
// at the first differing byte, so how long it takes is a function of how much of
// the supplied header matched — over enough samples that is the secret itself,
// recovered one byte at a time. Network jitter buries the signal well past the
// point of practicality here, so this is defence in depth.
//
// Compares SHA-256 DIGESTS rather than the raw strings. Digests are always 32
// bytes, so the loop runs a fixed number of iterations and there is never a
// length check to short-circuit on — a plain byte-wise compare would still have
// to bail early when the lengths differ, which leaks the secret's length.
//
// Returns false on an unset secret, keeping the original fail-closed behaviour:
// a function deployed without POLLER_SECRET rejects everything rather than
// accepting an empty header. That matters more here than in the other
// functions — this one is deployed --no-verify-jwt, so this check is the ONLY
// thing standing in front of it.
async function secretMatches(supplied: string | null, expected: string): Promise<boolean> {
  if (!expected) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(supplied ?? "")),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ]);
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

// Return the generation credit a run consumed when that run did not produce a
// usable model. Called on every terminal failure — worker error, stall, and the
// worker's own quality gate rejecting the mesh (which arrives here as
// status "failed", deliberately, so this one path covers all three).
//
// Idempotent by construction: refund_generation_credit claims a ledger row
// under a partial unique index on (video_job_id, reason), so the poller running
// again a minute later cannot pay a second time. That matters more than it
// looks — this function has no memory and re-reads every running job each tick.
// deno-lint-ignore no-explicit-any
// Returns true only if a credit actually moved back.
//
// This used to check `error` alone and log success otherwise — but the RPC
// signals refusal with a NULL return, not an error, so a refused refund was
// logged as a refund AND the customer was emailed "your credit has been
// returned". Since migration 026 added a 5-per-24h cap, refusal is a state that
// really occurs, so the caller has to be able to see it. (Fourth instance in
// this repo of trusting a call that succeeded without checking what it did.)
async function refundCredit(supa: any, userId: string, jobId: string, why: string): Promise<boolean> {
  const { data, error } = await supa.rpc("refund_generation_credit",
    { p_user_id: userId, p_video_job_id: jobId });
  if (error) {
    console.error(`[video-job-poller] REFUND FAILED job=${jobId} user=${userId} ` +
                  `(${why}): ${error.message} — this account is owed a credit`);
    return false;
  }
  if (data === null || data === undefined) {
    // No consume row, or the refund cap was reached. Not an error, and not
    // something a retry will change — do not claim it happened.
    console.warn(`[video-job-poller] refund REFUSED job=${jobId} user=${userId} (${why}) ` +
                 `— cap reached or no matching consume row; customer not credited`);
    return false;
  }
  console.log(`[video-job-poller] refunded credit job=${jobId} user=${userId} (${why}) balance=${data}`);
  return true;
}

async function sendEmail(to: string, subject: string, html: string) {
  if (!RESEND_KEY) {
    console.error("[video-job-poller] RESEND_API_KEY not set, skipping email");
    return;
  }
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${RESEND_KEY}` },
    body: JSON.stringify({ from: "FotosCraft <commissions@fotoscraft.com>", to, subject, html }),
  });
  if (!res.ok) console.error("[video-job-poller] Resend failed:", await res.text());
}

// `badge` was escaped here and `score` was not, one interpolation apart. The
// TypeScript annotation says number, but this value arrives as JSON from the
// worker over the tunnel and nothing checks it at runtime — a worker answering
// {"score": "<img src=x onerror=…>"} put that straight into an email sent from
// our own verified, DKIM-signed sender.
//
// Neither does the DB catch it: video_jobs.score is INT, so a string is
// rejected there, but that UPDATE's error is not checked and the email is built
// from snap.score directly rather than from what was stored.
//
// Coerced rather than escaped. Escaping would render the injection harmlessly
// as text; a score is a number or it is nothing, and saying so here means the
// email cannot carry worker-authored anything.
function readyEmailHtml(score: number | null, badge: string | null) {
  const n = Number(score);
  const scoreText = score != null && Number.isFinite(n)
    ? `Score ${Math.round(n)}/100${badge ? ` (${esc(badge)})` : ""}`
    : "Ready to view";
  return `
    <div style="font-family: sans-serif; max-width: 520px; margin: 0 auto;">
      <h2 style="color: #059669;">Your 3D model is ready</h2>
      <p>Your video reconstruction finished processing. ${scoreText}.</p>
      <a href="https://www.fotoscraft.com/dashboard.html" style="display:inline-block;margin-top:1rem;padding:0.6rem 1.25rem;background:#059669;color:white;border-radius:6px;text-decoration:none;font-weight:700;">
        View my model →
      </a>
      <p style="margin-top: 2rem; font-size: 0.8rem; color: #9ca3af;">FotosCraft — 3D print commissioning marketplace</p>
    </div>
  `;
}

function failedEmailHtml(message: string) {
  return `
    <div style="font-family: sans-serif; max-width: 520px; margin: 0 auto;">
      <h2 style="color: #dc2626;">Your video reconstruction didn't finish</h2>
      <p>${esc(message)}</p>
      <a href="https://www.fotoscraft.com/create.html" style="display:inline-block;margin-top:1rem;padding:0.6rem 1.25rem;background:#0f172a;color:white;border-radius:6px;text-decoration:none;font-weight:700;">
        Try again →
      </a>
      <p style="margin-top: 2rem; font-size: 0.8rem; color: #9ca3af;">FotosCraft — 3D print commissioning marketplace</p>
    </div>
  `;
}

async function uploadResultFile(
  supa: ReturnType<typeof createClient>,
  jobId: string,
  userId: string,
  relpath: string,
  filename: string
): Promise<string | null> {
  let fileResp: Response;
  try {
    fileResp = await fetch(`${WORKER_BASE_URL}/api/jobs/${encodeURIComponent(jobId)}/file/${relpath}`, {
      headers: { "X-Worker-Key": WORKER_API_KEY },
    });
  } catch (err) {
    console.error(`[video-job-poller] fetch ${relpath} failed for ${jobId}:`, err);
    return null;
  }
  if (!fileResp.ok) {
    console.error(`[video-job-poller] fetch ${relpath} returned ${fileResp.status} for ${jobId}`);
    return null;
  }
  const bytes = await fileResp.arrayBuffer();
  const storagePath = `${userId}/${jobId}/${filename}`;
  // contentType is pinned, not inherited. This used to be the worker's own
  // response header — a remote box deciding how Storage would later serve the
  // file back, which is the same hole db.js had with the browser-supplied
  // File.type: a `text/html` response would have been stored as text/html and
  // RENDERED when the maker opened the download. These are GLB/STL binaries.
  // Nothing written to this bucket should ever render.
  //
  // It is also what makes the bucket's allowed_mime_types allowlist (migration
  // 018) safe to keep at exactly one entry — every writer now sends this and
  // only this. Widening it here means widening it there too.
  const { error: uploadErr } = await supa.storage
    .from("job-files")
    .upload(storagePath, bytes, { contentType: "application/octet-stream", upsert: true });
  if (uploadErr) {
    console.error(`[video-job-poller] storage upload failed for ${storagePath}:`, uploadErr.message);
    return null;
  }
  // Return the path, not a public URL — the bucket is private as of
  // migration-006 and the browser signs these on demand (see db.js signedUrl).
  return storagePath;
}

Deno.serve(async (req: Request) => {
  const POLLER_SECRET = Deno.env.get("POLLER_SECRET") ?? "";
  if (!(await secretMatches(req.headers.get("x-poller-secret"), POLLER_SECRET))) {
    return new Response("Unauthorized", { status: 401 });
  }

  if (!WORKER_BASE_URL || !WORKER_API_KEY) {
    return new Response("Worker not configured", { status: 503 });
  }

  const supa = createClient(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? ""
  );

  // `stl_path` is read for the checkpoint in the `complete` branch below, not
  // for anything a client sees: a row still `running` that already carries a
  // path is one whose deliverable was stored but whose terminal transition did
  // not land, and re-fetching 95 MiB to rediscover that is the whole cost this
  // avoids. Service role, so this widens no grant.
  const { data: running, error: fetchErr } = await supa
    .from("video_jobs")
    .select("id, user_id, updated_at, stl_path")
    .eq("status", "running");

  if (fetchErr) {
    console.error("[video-job-poller] Failed to load running jobs:", fetchErr.message);
    return new Response("DB error", { status: 500 });
  }

  // A job whose status the worker will not give us, for longer than any real
  // reconstruction takes. Terminal: mark stalled, refund, tell the customer.
  //
  // `updated_at` is only advanced by the `running` branch below, i.e. by a
  // status the worker actually answered, so this clock measures time since the
  // last successful contact rather than time since the job started.
  // deno-lint-ignore no-explicit-any
  async function giveUpIfStale(job: any, why: string): Promise<boolean> {
    const staleMs = Date.now() - new Date(job.updated_at as string).getTime();
    if (staleMs <= STALE_AFTER_MS) return false;
    await supa.from("video_jobs").update({
      status: "stalled",
      error_message: why,
      updated_at: new Date().toISOString(),
    }).eq("id", job.id);
    const credited = await refundCredit(supa, job.user_id as string, job.id as string, "stalled");
    const { data: { user } } = await supa.auth.admin.getUserById(job.user_id as string);
    if (user?.email) {
      await sendEmail(user.email, "Your video reconstruction stalled", failedEmailHtml(
        "We lost contact with the reconstruction worker and couldn't finish this job. " + (credited
          ? "Your model credit has been returned, so you can try again at no cost."
          : "You've reached the limit on automatic credit returns for today — reply to " +
            "this email and we'll sort it out.")
      ));
    }
    console.error(`[video-job-poller] gave up on job ${job.id}: ${why}`);
    return true;
  }

  let checked = 0;
  for (const job of running ?? []) {
    checked++;
    let statusResp: Response;
    try {
      statusResp = await fetch(`${WORKER_BASE_URL}/api/jobs/${encodeURIComponent(job.id)}`, {
        headers: { "X-Worker-Key": WORKER_API_KEY },
      });
    } catch (err) {
      // Worker/tunnel unreachable — leave running unless it's been stuck too long
      await giveUpIfStale(job, "Worker unreachable");
      console.error(`[video-job-poller] job ${job.id} unreachable:`, err);
      continue;
    }

    // A worker that *answers* and refuses used to be an unbounded retry: only
    // a thrown fetch reached the staleness check, so a job the worker no longer
    // knows about was polled forever. That is not hypothetical — the backend
    // swap left `job-20260706-225045` in `running`, 404ing on every tick for
    // four weeks, never terminated and never refunded. `prune_runs` deleting a
    // run directory produces exactly the same 404, so this is a live path and
    // not just history.
    //
    // Still not immediate: a job can 404 in the window between `start`
    // returning an id and the orchestrator writing its first status, and
    // terminating that would refund a run that is about to burn an A100. Three
    // hours of a worker refusing to answer is a job that is not coming back.
    if (!statusResp.ok) {
      console.error(`[video-job-poller] job ${job.id} status check returned ${statusResp.status}`);
      await giveUpIfStale(job, `Worker returned ${statusResp.status}`);
      continue;
    }

    const snap = await statusResp.json();
    const status = snap.status as string;

    if (status === "running" || !status) {
      await supa.from("video_jobs").update({
        pct: snap.pct ?? 0,
        stage: snap.stage ?? null,
        stage_label: snap.stage_label ?? null,
        updated_at: new Date().toISOString(),
      }).eq("id", job.id);
      continue;
    }

    const { data: { user } } = await supa.auth.admin.getUserById(job.user_id as string);
    const email = user?.email;

    if (status === "complete" || status === "complete_with_warnings") {
      // The STL is the product, so it is fetched first and alone.
      //
      // Two reasons it is not in the Promise.all any more. It is ~95 MiB — the
      // delivered run's was 100,000,084 bytes — and holding it alongside the
      // GLB while both are ArrayBuffers put roughly 99 MiB of this edge
      // function's memory ceiling in play at once for no benefit. And if it
      // cannot be stored there is nothing to deliver, so fetching the previews
      // afterwards is work the failure path should never do.
      //
      // Reused from the row when a previous tick already stored it. The
      // terminal UPDATE at the bottom of this branch is what moves the job off
      // `running`; if that statement fails, the worker keeps answering
      // `200 complete` and this branch runs again next minute. Without the
      // checkpoint below that meant re-fetching ~95 MiB from the tunnel and
      // re-uploading it to Storage every 60s, indefinitely — `upsert: true`
      // made each repeat a no-op that still paid full freight for the bytes.
      const stlUrl = (job.stl_path as string | null) ?? await uploadResultFile(
        supa, job.id as string, job.user_id as string, "exports/model.stl", "model.stl");

      // A reconstruction that succeeded and then could not be stored is a
      // failed delivery, and until now it was invisible: uploadResultFile
      // returns null, nothing read it, and the row was marked complete with
      // stl_path null while "Your 3D model is ready" went out. The customer
      // paid $8, waited half an hour, got the mail, and found no printable
      // file — with a GLB rendering in the viewer to suggest it had worked.
      //
      // This is not hypothetical. Storage refuses a standard upload over
      // 50 MB, and the STL is ~95 MiB, so today this is the expected outcome
      // rather than an edge case.
      if (!stlUrl) {
        const why = "We finished your model but could not store the printable file.";
        await supa.from("video_jobs").update({
          status: "failed",
          error_message: "Deliverable upload failed: model.stl could not be written to storage",
          score: Number.isFinite(Number(snap.score)) ? Math.round(Number(snap.score)) : null,
          badge: typeof snap.badge === "string" ? snap.badge.slice(0, 60) : null,
          updated_at: new Date().toISOString(),
        }).eq("id", job.id);
        // Refund before the email, matching the `failed` branch: a Resend
        // outage must not leave someone charged for an undelivered model.
        const credited = await refundCredit(supa, job.user_id as string, job.id as string, "delivery_failed");
        if (email) {
          await sendEmail(email, "Your video reconstruction didn't work out",
            failedEmailHtml(why + (credited
              ? " Your model credit has been returned, so trying again costs nothing."
              : " You've reached the limit on automatic credit returns for today —" +
                " reply to this email and we'll sort it out.")));
        }
        console.error(`[video-job-poller] job ${job.id} reconstructed but model.stl could not be stored`);
        continue;
      }

      // The turntable is best effort: losing it costs a thumbnail, not the
      // thing paid for, and refunding someone who is holding a good STL because
      // a PNG failed would be the wrong trade. Logged loudly so it is never
      // silent the way the STL used to be.
      //
      // No GLB is fetched. Reconstructions stopped producing one — the site has
      // no viewer for them, so it was ~40s of worker time and a 3.4 MiB round
      // trip per run to fill a column nothing rendered. `glb_path` is left
      // untouched rather than dropped: old rows keep their preview, and nothing
      // reads the column on the delivery path any more.

      // Checkpoint the deliverable the moment it is stored, before anything
      // that can fail. The bytes are the expensive half; recording where they
      // went is one narrow statement. See the `stlUrl` comment above for what
      // this is defending against.
      if (!job.stl_path) {
        const { error: ckErr } = await supa
          .from("video_jobs").update({ stl_path: stlUrl }).eq("id", job.id);
        if (ckErr) {
          console.error(`[video-job-poller] job ${job.id}: stl_path checkpoint failed: ` +
                        `${ckErr.message} — a retry will re-transfer the STL`);
        }
      }

      const turntableUrl = await uploadResultFile(
        supa, job.id as string, job.user_id as string, "preview/turntable.png", "turntable.png");
      if (!turntableUrl) console.error(`[video-job-poller] job ${job.id}: turntable.png not stored`);

      // `score` and `badge` are coerced here for the same reason the two failure
      // branches coerce them: `snap` is the worker's JSON and nothing validates
      // it, `video_jobs.score` is INT, and this repo deploys independently of
      // the worker. This branch was the only one of the three still writing
      // both raw — and the only one standing in front of a 95 MiB round trip.
      //
      // The result is checked rather than discarded, which is the sixth
      // instance of the same lesson here. An unchecked failure on this exact
      // statement left `status` at `running`, so the next tick re-entered this
      // whole branch against a worker still answering `200 complete` — the
      // 3-hour staleness escape is unreachable on that path because nothing
      // throws. That is a permanent per-minute re-delivery loop, and the email
      // below went with it every time.
      //
      // `.eq("status", "running")` makes the transition atomic, matching
      // mark-shipped and stripe-webhook: two overlapping ticks, one winner, one
      // email.
      const { data: doneRows, error: doneErr } = await supa.from("video_jobs").update({
        status,
        pct: 100,
        score: Number.isFinite(Number(snap.score)) ? Math.round(Number(snap.score)) : null,
        badge: typeof snap.badge === "string" ? snap.badge.slice(0, 60) : null,
        stl_path: stlUrl,
        turntable_path: turntableUrl,
        updated_at: new Date().toISOString(),
      }).eq("id", job.id).eq("status", "running").select("id");

      if (doneErr || !doneRows?.length) {
        // Deliberately no email. The STL is stored and the checkpoint above
        // records it, so the next tick is cheap and will retry the transition —
        // but "your model is ready" must not go out once per minute until it
        // succeeds. Zero rows is not swallowed: it means another tick already
        // moved this job, and that tick sent the mail.
        console.error(`[video-job-poller] job ${job.id} DELIVERED BUT NOT RECORDED ` +
                      `(${doneErr?.message ?? "zero rows — already moved by another tick"}) ` +
                      `stl=${stlUrl} — not emailing`);
        continue;
      }

      if (email) {
        await sendEmail(email, "Your 3D model is ready", readyEmailHtml(snap.score ?? null, snap.badge ?? null));
      }
    } else if (status === "failed") {
      const message = (snap.error && (snap.error.user_message || snap.error)) || "Reconstruction failed";
      await supa.from("video_jobs").update({
        status: "failed",
        error_message: String(message),
        // Recorded even on failure: a rejection carries the score that caused
        // it, and support cannot answer "why was this refunded" without it.
        score: Number.isFinite(Number(snap.score)) ? Math.round(Number(snap.score)) : null,
        badge: typeof snap.badge === "string" ? snap.badge.slice(0, 60) : null,
        updated_at: new Date().toISOString(),
      }).eq("id", job.id);

      // Before the email, so a Resend outage cannot leave a customer charged
      // for a failed run. The refund is idempotent; the email is not critical.
      const credited = await refundCredit(supa, job.user_id as string, job.id as string, "failed");

      if (email) {
        // The copy has to follow the refund, not assume it. Past the 5-per-24h
        // cap (migration 026) no credit moves, and promising one that did not
        // is worse than saying nothing — the customer checks the balance.
        await sendEmail(email, "Your video reconstruction didn't work out",
          failedEmailHtml(String(message) + (credited
            ? " Your model credit has been returned, so trying again costs nothing."
            : " This run used a model credit. You've reached the limit on automatic" +
              " credit returns for today — reply to this email and we'll sort it out.")));
      }
    }
  }

  console.log(`[video-job-poller] checked ${checked} running job(s)`);
  return new Response(JSON.stringify({ checked }), { headers: { "Content-Type": "application/json" } });
});
