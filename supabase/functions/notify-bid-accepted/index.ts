// FotosCraft — Supabase Edge Function: email maker when their bid is accepted
// INTERNAL USE ONLY — not browser-callable (no CORS headers)
// Requires x-internal-key header matching INTERNAL_API_KEY secret
// Deploy:  supabase functions deploy notify-bid-accepted
// Secret:  supabase secrets set INTERNAL_API_KEY=<random-secret>

import { createClient } from "npm:@supabase/supabase-js@2";

function esc(str: string): string {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });

  // Internal-only: require INTERNAL_API_KEY header — browsers cannot call this
  const internalKey = Deno.env.get("INTERNAL_API_KEY") ?? "";
  if (!internalKey || req.headers.get("x-internal-key") !== internalKey) {
    return new Response("Unauthorized", { status: 401 });
  }

  const RESEND_KEY = Deno.env.get("RESEND_API_KEY");
  const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
  const SUPABASE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

  if (!RESEND_KEY) return new Response("RESEND_API_KEY not set", { status: 500 });

  let jobId: string, bidId: string;
  try {
    ({ jobId, bidId } = await req.json());
  } catch {
    return new Response("Invalid JSON", { status: 400 });
  }
  if (!jobId || !bidId) return new Response("Missing jobId or bidId", { status: 400 });

  const supa = createClient(SUPABASE_URL, SUPABASE_KEY);

  const { data: bid } = await supa
    .from("bids")
    .select("bidder_id, bidder_name, price, days_estimate")
    .eq("id", bidId)
    .single();

  // file_url fetched from DB — never from the caller
  const { data: job } = await supa
    .from("jobs")
    .select("title, file_url")
    .eq("id", jobId)
    .single();

  if (!bid?.bidder_id || !job?.title) return new Response("Bid or job not found", { status: 404 });

  const { data: { user } } = await supa.auth.admin.getUserById(bid.bidder_id);
  const makerEmail = user?.email;
  if (!makerEmail) return new Response("Maker email not found", { status: 404 });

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

  const res = await fetch("https://api.resend.com/emails", {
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

  return new Response(await res.text(), { status: res.ok ? 200 : 500 });
});
