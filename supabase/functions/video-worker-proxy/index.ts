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
      workerPath = "/api/upload";
      break;
    case "start":
      workerPath = "/api/jobs";
      break;
    case "status":
      if (!job) return jsonError(400, "Missing job");
      workerPath = `/api/jobs/${encodeURIComponent(job)}`;
      workerMethod = "GET";
      break;
    case "file":
      if (!job || !relpath) return jsonError(400, "Missing job or path");
      workerPath = `/api/jobs/${encodeURIComponent(job)}/file/${relpath}`;
      workerMethod = "GET";
      break;
    default:
      return jsonError(400, "Unknown action");
  }

  // 4. Forward to the worker, attaching the real secret ourselves
  const workerHeaders = new Headers({ "X-Worker-Key": WORKER_API_KEY });
  let body: BodyInit | undefined;
  if (workerMethod === "POST") {
    const contentType = req.headers.get("content-type");
    if (contentType) workerHeaders.set("content-type", contentType);
    body = req.body ?? undefined;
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

  console.log(`[video-worker-proxy] action=${action} job=${job ?? ""} user=${user.id} status=${workerResp.status}`);
  return new Response(workerResp.body, { status: workerResp.status, headers: outHeaders });
});
