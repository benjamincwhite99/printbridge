// FotosCraft — Supabase Edge Function: hired maker records carrier + tracking
// Called from dashboard.js by the accepted maker on a paid, in-progress job.
// Deploy:  supabase functions deploy mark-shipped
//
// Why this is a function and not a client write through RLS:
//
// job_shipments (migration 024) has SELECT policies and nothing else. Giving
// the maker an UPDATE policy would mean RLS decides WHICH ROW they may write,
// and a trigger would then have to decide WHICH COLUMNS — because RLS gates
// rows, not columns, and the row it would be gating holds the buyer's home
// address. That is the exact shape migrations 014 and 016 exist to clean up
// after. Doing the write here under the service role means the maker holds no
// write privilege on the table at all, and the "may they change the address?"
// question never has to be answered.
//
// It also puts the status transition and the buyer's email in one place, so a
// job can never be `shipped` with no tracking number attached to it.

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

// See the note in stripe-webhook: a subject is a header, not markup.
function mailSubject(str: string): string {
  return String(str ?? "").replace(/[\r\n\t]+/g, " ").trim().slice(0, 150);
}

// Carrier and tracking number are free text typed by the maker and rendered on
// the buyer's dashboard and in their inbox. The DB CHECKs in migration 024 are
// the backstop; this is the front one, and it also strips the CR/LF that would
// otherwise reach mailSubject-adjacent territory in the body.
function clean(value: unknown, max: number): string {
  return String(value ?? "").replace(/[\r\n\t]+/g, " ").trim().slice(0, max);
}

// One send per user per minute, same lock as every other mailer here: the PK on
// request_log. Without it the hired maker can re-submit tracking in a loop and
// mail-bomb the buyer off our Resend domain.
// deno-lint-ignore no-explicit-any
async function underRateLimit(supa: any, userId: string): Promise<boolean> {
  const minute = new Date(Math.floor(Date.now() / 60000) * 60000).toISOString();
  const { error } = await supa
    .from("request_log")
    .insert({ user_id: userId, action: "mark-shipped", minute });
  if (!error) return true;
  if (error.code === "23505") return false;
  console.error("[mark-shipped] rate limit check failed:", error.message);
  return true; // fail open — a logging outage must not strand a real shipment
}

const json = (body: unknown, status: number) =>
  new Response(JSON.stringify(body), {
    status, headers: { ...CORS, "Content-Type": "application/json" },
  });

const handler = async (req: Request): Promise<Response> => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405, headers: CORS });

  const token = req.headers.get("authorization")?.replace("Bearer ", "").trim();
  if (!token) return json({ error: "Unauthorized" }, 401);

  const supa = createClient(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? ""
  );

  const { data: { user }, error: authErr } = await supa.auth.getUser(token);
  if (authErr || !user) return json({ error: "Unauthorized" }, 401);

  if (!(await underRateLimit(supa, user.id))) {
    return json({ error: "Too many requests" }, 429);
  }

  let body: { jobId?: string; carrier?: string; trackingNumber?: string };
  try {
    body = await req.json();
  } catch {
    return json({ error: "Invalid JSON" }, 400);
  }

  const jobId = body.jobId;
  const carrier = clean(body.carrier, 60);
  const trackingNumber = clean(body.trackingNumber, 100);

  if (!jobId) return json({ error: "Missing jobId" }, 400);
  if (!carrier) return json({ error: "Carrier is required" }, 400);
  if (!trackingNumber) return json({ error: "Tracking number is required" }, 400);

  // Authorise against the DB, never against the request. Three conditions, and
  // each rules out a different way this could be called wrongly:
  //   accepted_maker_id — someone who merely bid, or a stranger
  //   paid_at           — a bid reserved by acceptBid() but never paid for
  //   status            — a job already shipped, delivered or closed
  const { data: job } = await supa
    .from("jobs")
    .select("id, title, owner_id, accepted_maker_id, paid_at, status")
    .eq("id", jobId)
    .single();

  if (!job) return json({ error: "Job not found" }, 404);

  if (job.accepted_maker_id !== user.id || !job.paid_at) {
    // One message for both, so this cannot be used to probe which paid jobs
    // exist or who was hired for them.
    console.warn(`[mark-shipped] refused: user=${user.id} job=${jobId} maker=${job.accepted_maker_id} paid=${!!job.paid_at}`);
    return json({ error: "Forbidden" }, 403);
  }

  if (job.status !== "in_progress") {
    return json({ error: `This commission is ${job.status}, not in progress` }, 409);
  }

  // The address row is created by stripe-webhook at payment. Its absence means
  // this is a digital commission that was never asked for one — those close out
  // through "Mark as delivered", not through here.
  // One statement rather than a read then a write. job_id is the PRIMARY KEY of
  // job_shipments (migration 024), so zero rows now means one of exactly two
  // things — no row exists, or the row is already shipped — and the branch
  // below distinguishes them with a single follow-up read rather than widening
  // the window between a check and a write.
  const { data: shippedRows, error: shipErr } = await supa
    .from("job_shipments")
    .update({
      carrier,
      tracking_number: trackingNumber,
      shipped_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq("job_id", jobId)
    // Only an unshipped row. `jobs_guard_maker_update()` guards the owner's
    // payment and derived columns but NOT `status`, so a buyer can PATCH a
    // `shipped` job back to `in_progress`; without this filter the maker could
    // then be walked through here again and overwrite the only tracking number
    // the system holds, plus send the buyer a second "on its way" mail.
    .is("shipped_at", null)
    .select("job_id");

  if (shipErr) {
    console.error("[mark-shipped] Failed to record tracking:", shipErr.message);
    return json({ error: "Could not save tracking" }, 500);
  }

  if (!shippedRows?.length) {
    // Distinguish "never had an address" from "already shipped" — both are 409,
    // but telling a maker to mark an already-shipped job as delivered instead
    // is the wrong instruction and reads like the feature is broken.
    const { data: existing } = await supa
      .from("job_shipments")
      .select("shipped_at")
      .eq("job_id", jobId)
      .maybeSingle();
    if (existing?.shipped_at) {
      return json({ error: "This commission is already marked shipped" }, 409);
    }
    return json({ error: "This commission has no shipping address — mark it delivered instead" }, 409);
  }

  // Status second. If this fails the tracking is already stored, so a retry is
  // harmless and the buyer's dashboard is merely a step behind — whereas
  // flipping status first and failing here would show a shipped job with no way
  // to find out where it went.
  //
  // `.eq("status", "in_progress")` makes the transition itself atomic: two tabs
  // submitting at once, only one moves the job and sends the mail.
  const { data: movedRows, error: statusErr } = await supa
    .from("jobs")
    .update({ status: "shipped", updated_at: new Date().toISOString() })
    .eq("id", jobId)
    .eq("status", "in_progress")
    .select("id");

  if (statusErr) {
    console.error("[mark-shipped] Failed to set status:", statusErr.message);
    return json({ error: "Could not update job status" }, 500);
  }

  if (!movedRows?.length) {
    // Lost the race. The tracking write above is idempotent, so nothing is
    // broken — just don't send a second email.
    console.log(`[mark-shipped] job=${jobId} already left in_progress, skipping email`);
    return json({ ok: true }, 200);
  }

  // Email the buyer. Failing to send must not roll back the shipment — the
  // parcel is genuinely in the post and the dashboard already reflects it — so
  // this returns 200 with a flag rather than an error the maker has to retry.
  const RESEND_KEY = Deno.env.get("RESEND_API_KEY");
  if (!RESEND_KEY) {
    console.error("[mark-shipped] RESEND_API_KEY not set");
    return json({ ok: true, emailed: false }, 200);
  }

  const { data: { user: buyer } } = await supa.auth.admin.getUserById(job.owner_id);
  const buyerEmail = buyer?.email;
  if (!buyerEmail) {
    console.error("[mark-shipped] Buyer email not found for owner:", job.owner_id);
    return json({ ok: true, emailed: false }, 200);
  }

  const html = `
    <div style="font-family: sans-serif; max-width: 520px; margin: 0 auto;">
      <h2 style="color: #059669;">Your print is on its way</h2>
      <p>Your maker has shipped:</p>
      <p style="padding: 0.75rem 1rem; background: #f0fdf4; border-left: 3px solid #059669; border-radius: 4px;">
        <strong>${esc(job.title)}</strong>
      </p>
      <p>Carrier: <strong>${esc(carrier)}</strong><br>
         Tracking number: <strong>${esc(trackingNumber)}</strong></p>
      <p>Track it with the carrier directly. When it arrives, confirm delivery in your dashboard to close the commission.</p>
      <a href="https://www.fotoscraft.com/dashboard.html" style="display:inline-block;margin-top:1rem;padding:0.6rem 1.25rem;background:#059669;color:white;border-radius:6px;text-decoration:none;font-weight:700;">View my dashboard →</a>
      <p style="margin-top: 2rem; font-size: 0.8rem; color: #9ca3af;">FotosCraft — 3D print commissioning marketplace</p>
    </div>
  `;

  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${RESEND_KEY}` },
    body: JSON.stringify({
      from: "FotosCraft <commissions@fotoscraft.com>",
      to: buyerEmail,
      subject: mailSubject(`Shipped — ${job.title}`),
      html,
    }),
  });

  if (!res.ok) {
    console.error("[mark-shipped] Resend failed:", await res.text());
    return json({ ok: true, emailed: false }, 200);
  }

  console.log(`[mark-shipped] job=${jobId} maker=${user.id} carrier=${carrier}`);
  return json({ ok: true, emailed: true }, 200);
};

// Every response leaves through withCors so the allow-origin matches the
// caller instead of one hardcoded hostname. Wrapping here rather than at each
// `return` keeps it impossible to add a new early-return that forgets it.
Deno.serve((req: Request) => handler(req).then((res) => withCors(res, req)));
