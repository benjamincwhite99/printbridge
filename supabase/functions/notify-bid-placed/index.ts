// FotosCraft — Supabase Edge Function: email buyer when a bid is placed
// Triggered via Supabase DB Webhook on INSERT into bids.
// Deploy:  supabase functions deploy notify-bid-placed --no-verify-jwt
//          The flag is REQUIRED. The caller is a Supabase DB webhook, which
//          sends no JWT — deploying without it makes the platform reject every
//          call before this file runs, and bid notifications stop silently.
//          `DB_WEBHOOK_SECRET` below is the entire gate, by design. Omitting
//          this flag from a deploy comment already caused a real outage in
//          stripe-webhook on 2026-08-03; it is not a formality.
// Secret:  supabase secrets set RESEND_API_KEY=re_...
//          supabase secrets set DB_WEBHOOK_SECRET=<random>
// Webhook: Supabase Dashboard → Database → Webhooks → New webhook
//          Table: bids, Event: INSERT, URL: https://<ref>.supabase.co/functions/v1/notify-bid-placed
//          HTTP headers → add x-webhook-secret: <same random value>

import { createClient } from "npm:@supabase/supabase-js@2";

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

// Comparing a secret is not the same as comparing a string. `!==` short-circuits
// at the first differing byte, so how long it takes is a function of how much of
// the supplied header matched — over enough samples that is the secret itself,
// recovered one byte at a time. Network jitter buries the signal well past the
// point of practicality here, so this is defence in depth rather than a
// demonstrated hole; same reasoning as mailSubject() above.
//
// Compares SHA-256 DIGESTS rather than the raw strings. Digests are always 32
// bytes, so the loop runs a fixed number of iterations and there is never a
// length check to short-circuit on — a plain byte-wise compare would still have
// to bail early when the lengths differ, which leaks the secret's length.
//
// Returns false on an unset secret, keeping the original fail-closed behaviour:
// a function deployed without DB_WEBHOOK_SECRET rejects everything rather than
// accepting an empty header.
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

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });

  // Verify this came from Supabase DB webhook, not an arbitrary caller
  const webhookSecret = Deno.env.get("DB_WEBHOOK_SECRET") ?? "";
  if (!(await secretMatches(req.headers.get("x-webhook-secret"), webhookSecret))) {
    console.error("[notify-bid-placed] Unauthorized request");
    return new Response("Unauthorized", { status: 401 });
  }

  const RESEND_KEY = Deno.env.get("RESEND_API_KEY");
  const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
  const SUPABASE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

  if (!RESEND_KEY) {
    console.error("[notify-bid-placed] RESEND_API_KEY not set");
    return new Response("RESEND_API_KEY not set", { status: 500 });
  }

  // Supabase DB webhook sends: { type, table, record, schema, old_record }
  const { record } = await req.json();
  const bid = record;
  if (!bid?.job_id) return new Response("No bid record", { status: 400 });

  const supa = createClient(SUPABASE_URL, SUPABASE_KEY);

  const { data: job } = await supa
    .from("jobs")
    .select("title, owner_id")
    .eq("id", bid.job_id)
    .single();

  if (!job?.owner_id) {
    console.error("[notify-bid-placed] Job or owner not found:", bid.job_id);
    return new Response("Job or owner not found", { status: 404 });
  }

  const { data: { user } } = await supa.auth.admin.getUserById(job.owner_id);
  const ownerEmail = user?.email;
  if (!ownerEmail) {
    console.error("[notify-bid-placed] Owner email not found:", job.owner_id);
    return new Response("Owner email not found", { status: 404 });
  }

  // price and days_estimate are the only two values in this template that do
  // not go through esc(), and they used to be interpolated raw on the reasoning
  // that bids.price is numeric(10,2) and bids.days_estimate is integer — a
  // string cannot be stored in either. But that reasoning belongs to a value
  // read from the table, and this function never reads the bids row: `bid` is
  // the POST body verbatim (`bid = record`, above). The column type is not in
  // the code path at all, so anyone who can reach this endpoint with the
  // webhook secret could put arbitrary HTML — a phishing link dressed as a
  // payout confirmation — into a mail sent from our own DKIM-signed domain to
  // any job owner. The secret is sound and this is not exploitable without it;
  // the point is that one leaked env var should not be worth that much.
  //
  // Coerced rather than escaped, because these are numbers. Number() on
  // anything non-numeric yields NaN, which fails Number.isFinite and falls back
  // to the same placeholder an absent value already used — so a hostile value
  // cannot reach the template at all, escaped or otherwise. toFixed(2) also
  // fixes the display: the webhook payload delivers numeric as a string, and a
  // hand-built one may deliver "45" where the dashboard shows "45.00".
  //
  // The `> 0` tests preserve the previous truthiness behaviour for 0/null
  // (bids_price_positive already requires price >= 1, so a real bid never
  // reaches the fallback).
  const price = Number(bid.price);
  const priceText = Number.isFinite(price) && price > 0 ? `$${price.toFixed(2)}` : "a price";
  const days = Number(bid.days_estimate);
  const daysText = Number.isFinite(days) && days > 0 ? `${Math.round(days)} days` : "TBD";
  const makerName = esc(bid.bidder_name || "A maker");
  const html = `
    <div style="font-family: sans-serif; max-width: 520px; margin: 0 auto;">
      <h2 style="color: #059669;">New bid on your commission</h2>
      <p><strong>${makerName}</strong> placed a bid of <strong>${priceText}</strong> on your job:</p>
      <p style="padding: 0.75rem 1rem; background: #f0fdf4; border-left: 3px solid #059669; border-radius: 4px;">
        <strong>${esc(job.title)}</strong>
      </p>
      ${bid.note ? `<p style="color: #6b7280; font-style: italic;">"${esc(bid.note)}"</p>` : ""}
      <p>Timeline: ${daysText}</p>
      <a href="https://www.fotoscraft.com/dashboard.html" style="display:inline-block;margin-top:1rem;padding:0.6rem 1.25rem;background:#059669;color:white;border-radius:6px;text-decoration:none;font-weight:700;">
        Review bids →
      </a>
      <p style="margin-top: 2rem; font-size: 0.8rem; color: #9ca3af;">FotosCraft — 3D print commissioning marketplace</p>
    </div>
  `;

  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${RESEND_KEY}` },
    body: JSON.stringify({
      from: "FotosCraft <commissions@fotoscraft.com>",
      to: ownerEmail,
      subject: mailSubject(`New bid on "${job.title}"`),
      html,
    }),
  });

  if (!res.ok) {
    console.error("[notify-bid-placed] Resend failed:", await res.text());
    return new Response("Email failed", { status: 500 });
  }

  // Job id identifies the recipient for support; the address only puts PII in
  // a log store with a wider access boundary than auth.users.
  console.log(`[notify-bid-placed] Sent for job=${bid.job_id}`);
  return new Response("ok", { status: 200 });
});
