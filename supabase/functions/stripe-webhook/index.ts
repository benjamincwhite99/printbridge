// FotosCraft — Stripe webhook handler
// Deploy:   supabase functions deploy stripe-webhook
// Register: Stripe Dashboard → Developers → Webhooks → Add endpoint
//           URL: https://upzezsbapkcdpaezrmox.supabase.co/functions/v1/stripe-webhook
//           Event to listen for: checkout.session.completed
// Secret:   supabase secrets set STRIPE_WEBHOOK_SECRET=whsec_...

import Stripe from "npm:stripe@16";
import { createClient } from "npm:@supabase/supabase-js@2";

const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY") ?? "", {
  // @ts-ignore
  httpClient: Stripe.createFetchHttpClient(),
});

function esc(str: string): string {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });

  // 1. Verify Stripe signature — this is the only auth needed
  const sig = req.headers.get("stripe-signature") ?? "";
  const webhookSecret = Deno.env.get("STRIPE_WEBHOOK_SECRET") ?? "";
  const body = await req.text();

  let event: Stripe.Event;
  try {
    event = await stripe.webhooks.constructEventAsync(body, sig, webhookSecret);
  } catch (err) {
    console.error("[stripe-webhook] Signature verification failed:", err);
    return new Response("Invalid signature", { status: 400 });
  }

  // Only process completed payments
  if (event.type !== "checkout.session.completed") {
    return new Response("ok", { status: 200 });
  }

  const session = event.data.object as Stripe.Checkout.Session;
  const { jobId, bidId } = (session.metadata ?? {}) as { jobId?: string; bidId?: string };

  if (!jobId || !bidId) {
    console.error("[stripe-webhook] Missing metadata in session:", session.id);
    return new Response("Missing metadata", { status: 400 });
  }

  const supa = createClient(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? ""
  );

  // 2. Fetch bid + job from DB
  const [{ data: bid }, { data: job }] = await Promise.all([
    supa.from("bids").select("bidder_id, bidder_name, price, days_estimate").eq("id", bidId).single(),
    supa.from("jobs").select("title, file_url").eq("id", jobId).single(),
  ]);

  if (!bid?.bidder_id || !job?.title) {
    console.error("[stripe-webhook] Bid or job not found:", { jobId, bidId });
    return new Response("Data not found", { status: 404 });
  }

  // 3. Fetch maker email
  const { data: { user: maker } } = await supa.auth.admin.getUserById(bid.bidder_id);
  const makerEmail = maker?.email;
  if (!makerEmail) {
    console.error("[stripe-webhook] Maker email not found for bidder:", bid.bidder_id);
    return new Response("Maker not found", { status: 404 });
  }

  const RESEND_KEY = Deno.env.get("RESEND_API_KEY") ?? "";
  if (!RESEND_KEY) {
    console.error("[stripe-webhook] RESEND_API_KEY not set");
    return new Response("Email config missing", { status: 500 });
  }

  // 4. Send maker notification — file_url comes from DB, not from the caller
  const fileUrl = job.file_url as string | null;
  const html = `
    <div style="font-family: sans-serif; max-width: 520px; margin: 0 auto;">
      <h2 style="color: #059669;">You got the job!</h2>
      <p>Your bid was accepted for:</p>
      <p style="padding: 0.75rem 1rem; background: #f0fdf4; border-left: 3px solid #059669; border-radius: 4px;">
        <strong>${esc(job.title)}</strong>
      </p>
      <p>Price agreed: <strong>$${bid.price}</strong> &nbsp;·&nbsp; Timeline: <strong>${bid.days_estimate} days</strong></p>
      <p>Payment has been confirmed. Download the print file below, complete the work, and mark the job as delivered in your dashboard.</p>
      ${fileUrl
        ? `<a href="${esc(fileUrl)}" style="display:inline-block;margin-top:0.5rem;padding:0.6rem 1.25rem;background:#0f172a;color:white;border-radius:6px;text-decoration:none;font-weight:700;">Download print files →</a>`
        : `<p style="background:#fef9c3;padding:0.75rem 1rem;border-radius:4px;border-left:3px solid #eab308;">The buyer will send you the print files directly — check your dashboard for their contact details.</p>`
      }
      <a href="https://www.fotoscraft.com/dashboard.html" style="display:inline-block;margin-top:1rem;padding:0.6rem 1.25rem;background:#059669;color:white;border-radius:6px;text-decoration:none;font-weight:700;">View my dashboard →</a>
      <p style="margin-top: 2rem; font-size: 0.8rem; color: #9ca3af;">FotosCraft — 3D print commissioning marketplace</p>
    </div>
  `;

  const emailRes = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${RESEND_KEY}`,
    },
    body: JSON.stringify({
      from: "FotosCraft <commissions@fotoscraft.com>",
      to: makerEmail,
      subject: `You got the job — ${job.title}`,
      html,
    }),
  });

  if (!emailRes.ok) {
    // Log but don't return 5xx — we don't want Stripe to retry the payment processing
    console.error("[stripe-webhook] Resend failed:", await emailRes.text());
  }

  console.log(`[stripe-webhook] Processed: job=${jobId} bid=${bidId} maker=${makerEmail}`);
  return new Response("ok", { status: 200 });
});
