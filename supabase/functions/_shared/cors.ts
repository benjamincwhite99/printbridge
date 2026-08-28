// FotosCraft — shared CORS policy for every browser-called edge function.
//
// Why this file exists. The allowed origin used to be a string literal copied
// into each function, and it drifted: all seven copies named
// `https://www.fotoscraft.com` while all nine canonical tags and sitemap.xml
// advertised the apex — which serves the site directly, with no redirect to
// www. So subscriptions, credit packs, commission checkout, the billing
// portal, mark-shipped, the video-worker proxy and the bid-accepted email
// were every one of them unreachable from the hostname the site tells search
// engines is canonical. Nothing caught it for days because every automated
// check probes with curl, and curl does not enforce CORS.
//
// One copy now, so the next hostname change cannot half-land.
// The regression guard is verify-security.sh #43, which sends a real Origin
// header and asserts on the reply.
//
// THE SET IS CLOSED AND MUST STAY CLOSED. Never answer with the caller's
// Origin unless it is in ALLOWED_ORIGINS. Echoing an arbitrary Origin is a
// genuine vulnerability; the bug this file fixes was only an availability bug
// precisely because the old static header never reflected anything.

export const ALLOWED_ORIGINS = new Set([
  "https://fotoscraft.com",
  "https://www.fotoscraft.com",
]);

/** Canonical origin — the fallback for non-browser callers and unknown origins. */
export const DEFAULT_ORIGIN = "https://fotoscraft.com";

/**
 * The origin to answer this request on: the caller's own when we allow it,
 * the canonical apex otherwise.
 *
 * Also the right base for Stripe success/cancel/return URLs. Supabase auth
 * sessions live in localStorage and localStorage is per-origin, so returning a
 * user who started on www to the apex would land them looking signed out
 * immediately after paying. Send them back to the host they came from.
 */
export function originFor(req: Request): string {
  const origin = req.headers.get("Origin") ?? "";
  return ALLOWED_ORIGINS.has(origin) ? origin : DEFAULT_ORIGIN;
}

/**
 * Stamp the per-request allow-origin onto a response on its way out.
 *
 * Deliberately touches only Allow-Origin and Vary — Allow-Methods and
 * Allow-Headers stay whatever the function itself set, since they differ
 * (video-worker-proxy allows GET).
 *
 * Always builds a fresh Response: headers on a response that came back from
 * fetch() are immutable, and video-worker-proxy passes upstream responses
 * straight through.
 */
export function withCors(res: Response, req: Request): Response {
  const headers = new Headers(res.headers);
  headers.set("Access-Control-Allow-Origin", originFor(req));
  // Without this a shared cache can hand the apex a response minted for www.
  headers.set("Vary", "Origin");
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}
