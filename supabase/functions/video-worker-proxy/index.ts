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
const WORKER_FILES = new Set([
  "preview/model.glb",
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
  if (workerMethod === "POST") {
    const contentType = req.headers.get("content-type");
    if (contentType) workerHeaders.set("content-type", contentType);
    if (action === "start") {
      const startBodyText = await req.text();
      try {
        const parsed = JSON.parse(startBodyText);
        if (parsed?.tier) startTier = parsed.tier;
      } catch {
        // ignore — fall back to default tier label
      }
      body = startBodyText;
    } else {
      body = req.body ?? undefined;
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
    return jsonError(502, `Worker unreachable: ${msg}`);
  }

  const outHeaders = new Headers(CORS);
  const passThroughContentType = workerResp.headers.get("content-type");
  if (passThroughContentType) outHeaders.set("content-type", passThroughContentType);

  // On a successful job start, record it in video_jobs so the scheduled
  // video-job-poller function can track it to completion without the
  // browser tab needing to stay open.
  if (action === "start" && workerResp.ok) {
    const bodyText = await workerResp.text();
    let jobId: string | undefined;
    try {
      jobId = JSON.parse(bodyText)?.id;
    } catch {
      // worker didn't return JSON — nothing to record
    }
    if (jobId) {
      const { error: insertErr } = await supa
        .from("video_jobs")
        .insert({ id: jobId, user_id: user.id, tier: startTier, status: "running" });
      if (insertErr) console.error("[video-worker-proxy] video_jobs insert failed:", insertErr.message);
    }
    console.log(`[video-worker-proxy] action=start job=${jobId ?? ""} user=${user.id} status=${workerResp.status}`);
    return new Response(bodyText, { status: workerResp.status, headers: outHeaders });
  }

  console.log(`[video-worker-proxy] action=${action} job=${job ?? ""} user=${user.id} status=${workerResp.status}`);
  return new Response(workerResp.body, { status: workerResp.status, headers: outHeaders });
});
