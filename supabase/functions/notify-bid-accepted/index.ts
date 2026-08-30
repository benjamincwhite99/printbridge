// FotosCraft — Supabase Edge Function: email maker when their bid is accepted
// Called from dashboard.js after acceptBid() — fire-and-forget, caller is the job owner.
// Deploy:  supabase functions deploy notify-bid-accepted

import { createClient } from "npm:@supabase/supabase-js@2";
import { DEFAULT_ORIGIN, originFor, withCors } from "../_shared/cors.ts";

const CORS = {
  // Fallback only — withCors() stamps the caller's own allowed origin
  // on the way out. See ../_shared/cors.ts.
  "Access-Control-Allow-Origin": DEFAULT_ORIGIN,
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

function esc(str: string): string {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// A subject line is a mail HEADER, not markup, and the two want opposite things.
// esc() is the wrong tool twice over: it renders "&amp;" to the reader, and it
// leaves CR/LF untouched — the one class of character that can actually mean
// something structural in a header. Resend builds the MIME message from JSON and
// very likely encodes this itself, so this is defence in depth rather than a
// demonstrated injection; it costs one function call and removes the question.
//
// Collapses CR/LF (and the tab that can continue a folded header) to spaces,
// then bounds the result. jobs.title is capped at 120 by migration 013, but it
// is written by the job owner and read by a stranger, so the cap is restated at
// the point of use rather than inherited.
function mailSubject(str: string): string {
  return String(str ?? "").replace(/[\r\n\t]+/g, " ").trim().slice(0, 150);
}

// One send per user per minute. Owning a job used to be enough to loop this
// endpoint and spam the maker off our Resend domain, burning quota and
// sender reputation. The PK on request_log is the lock.
// deno-lint-ignore no-explicit-any
async function underRateLimit(supa: any, userId: string): Promise<boolean> {
  const minute = new Date(Math.floor(Date.now() / 60000) * 60000).toISOString();
  const { error } = await supa
    .from("request_log")
    .insert({ user_id: userId, action: "notify-bid-accepted", minute });
  if (!error) return true;
  if (error.code === "23505") return false;
  console.error("[notify-bid-accepted] rate limit check failed:", error.message);
  return true; // fail open — a logging outage must not block real notifications
}

const handler = async (req: Request): Promise<Response> => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405, headers: CORS });

  // Require the caller's Supabase JWT
  const token = req.headers.get("authorization")?.replace("Bearer ", "").trim();
  if (!token) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401, headers: { ...CORS, "Content-Type": "application/json" },
    });
  }

  const supa = createClient(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? ""
  );

  const { data: { user }, error: authErr } = await supa.auth.getUser(token);
  if (authErr || !user) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401, headers: { ...CORS, "Content-Type": "application/json" },
    });
  }

  if (!(await underRateLimit(supa, user.id))) {
    return new Response(JSON.stringify({ error: "Too many requests" }), {
      status: 429, headers: { ...CORS, "Content-Type": "application/json" },
    });
  }

  const RESEND_KEY = Deno.env.get("RESEND_API_KEY");
  if (!RESEND_KEY) {
    console.error("[notify-bid-accepted] RESEND_API_KEY not set");
    return new Response("Email config missing", { status: 500, headers: CORS });
  }

  let jobId: string, bidId: string;
  try {
    ({ jobId, bidId } = await req.json());
  } catch {
    return new Response("Invalid JSON", { status: 400, headers: CORS });
  }
  if (!jobId || !bidId) return new Response("Missing jobId or bidId", { status: 400, headers: CORS });

  // Verify the caller owns the job.
  // `accepted_bid_id` rides along on the same read because owning the job is
  // NOT the same fact as having accepted this bid — see the state check below.
  const { data: job } = await supa
    .from("jobs")
    .select("title, owner_id, accepted_bid_id")
    .eq("id", jobId)
    .single();

  if (!job) {
    return new Response(JSON.stringify({ error: "Job not found" }), {
      status: 404, headers: { ...CORS, "Content-Type": "application/json" },
    });
  }
  if (job.owner_id !== user.id) {
    return new Response(JSON.stringify({ error: "Forbidden" }), {
      status: 403, headers: { ...CORS, "Content-Type": "application/json" },
    });
  }

  // An email that says "your bid was selected" has to be gated on the bid
  // actually being selected. Until this check existed the only gates were
  // "you own the job" and "the bid is on that job", which every losing bid on
  // your own job also satisfies — so a buyer could walk their own bid list and
  // send each maker a hiring notice, from our SPF/DKIM/DMARC-verified domain,
  // for a job they never accepted and never paid for. The 1/min limiter only
  // set the pace; it did not stop it. Makers have no way to tell that email
  // from a real one, and its own text ("the buyer is completing payment now")
  // makes the lie hold for as long as they are willing to wait for filament
  // they will never be paid for.
  //
  // 409, not 403: the caller is legitimately the owner, the request is simply
  // out of order with the job's state. It leaks nothing — the owner can read
  // accepted_bid_id off their own row anyway.
  //
  // Deliberately NOT also requiring paid_at. startCheckout() in dashboard.js
  // fires this immediately after acceptBid() and BEFORE the Stripe redirect
  // (dashboard.js:137-146), so "reserved but not yet paid" is the normal state
  // at this point in the flow; a paid_at requirement would silence the real
  // notification for every commission.
  if (job.accepted_bid_id !== bidId) {
    return new Response(JSON.stringify({ error: "That bid has not been accepted" }), {
      status: 409, headers: { ...CORS, "Content-Type": "application/json" },
    });
  }

  const { data: bid } = await supa
    .from("bids")
    .select("bidder_id, bidder_name, price, days_estimate")
    .eq("id", bidId)
    .eq("job_id", jobId)
    .single();

  if (!bid?.bidder_id) {
    console.error("[notify-bid-accepted] Bid not found:", { jobId, bidId });
    return new Response(JSON.stringify({ error: "Bid not found" }), {
      status: 404, headers: { ...CORS, "Content-Type": "application/json" },
    });
  }

  const { data: { user: maker } } = await supa.auth.admin.getUserById(bid.bidder_id);
  const makerEmail = maker?.email;
  if (!makerEmail) {
    console.error("[notify-bid-accepted] Maker email not found:", bid.bidder_id);
    return new Response("Maker not found", { status: 404, headers: CORS });
  }

  const html = `
    <div style="font-family: sans-serif; max-width: 520px; margin: 0 auto;">
      <h2 style="color: #059669;">Your bid was selected!</h2>
      <p>Great news — the buyer chose your bid for:</p>
      <p style="padding: 0.75rem 1rem; background: #f0fdf4; border-left: 3px solid #059669; border-radius: 4px;">
        <strong>${esc(job.title)}</strong>
      </p>
      <p>Agreed price: <strong>$${bid.price}</strong> &nbsp;·&nbsp; Timeline: <strong>${bid.days_estimate} days</strong></p>
      <p>The buyer is completing payment now. Once payment clears you'll receive a second email with the print files and full job details.</p>
      <a href="https://www.fotoscraft.com/dashboard.html" style="display:inline-block;margin-top:1rem;padding:0.6rem 1.25rem;background:#059669;color:white;border-radius:6px;text-decoration:none;font-weight:700;">View my dashboard →</a>
      <p style="margin-top: 2rem; font-size: 0.8rem; color: #9ca3af;">FotosCraft — 3D print commissioning marketplace</p>
    </div>
  `;

  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${RESEND_KEY}` },
    body: JSON.stringify({
      from: "FotosCraft <commissions@fotoscraft.com>",
      to: makerEmail,
      subject: mailSubject(`Your bid was selected — ${job.title}`),
      html,
    }),
  });

  if (!res.ok) {
    console.error("[notify-bid-accepted] Resend failed:", await res.text());
    return new Response("Email failed", { status: 500, headers: CORS });
  }

  // Ids are enough to trace a delivery; the address is PII in a retained log.
  console.log(`[notify-bid-accepted] Sent for job=${jobId} bid=${bidId}`);
  return new Response("ok", { status: 200, headers: CORS });
};

// Every response leaves through withCors so the allow-origin matches the
// caller instead of one hardcoded hostname. Wrapping here rather than at each
// `return` keeps it impossible to add a new early-return that forgets it.
Deno.serve((req: Request) => handler(req).then((res) => withCors(res, req)));
