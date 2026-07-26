// FotosCraft — Supabase Edge Function: create Stripe Checkout session
// Deploy: supabase functions deploy create-checkout-session

import Stripe from "npm:stripe@16";
import { createClient } from "npm:@supabase/supabase-js@2";

const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY") ?? "", {
  // @ts-ignore — Stripe types lag behind Deno fetch
  httpClient: Stripe.createFetchHttpClient(),
});

const CORS = {
  "Access-Control-Allow-Origin": "https://www.fotoscraft.com",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

// Hardcoded — never trust the Origin header for redirect URLs
const SUCCESS_URL = "https://www.fotoscraft.com/dashboard.html";

// Each call creates a real Stripe session; cap it per user per minute.
// deno-lint-ignore no-explicit-any
async function underRateLimit(supa: any, userId: string): Promise<boolean> {
  const minute = new Date(Math.floor(Date.now() / 60000) * 60000).toISOString();
  const { error } = await supa
    .from("request_log")
    .insert({ user_id: userId, action: "create-checkout-session", minute });
  if (!error) return true;
  if (error.code === "23505") return false;
  console.error("[create-checkout-session] rate limit check failed:", error.message);
  return true; // fail open — never block a real purchase on a logging outage
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405, headers: CORS });

  // 1. Require an auth token — no anonymous checkout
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

  // 2. Validate the token belongs to a real user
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

  // 3. Parse body — accept only jobId and bidId from the client
  let body: { jobId?: string; bidId?: string };
  try {
    body = await req.json();
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON" }), {
      status: 400, headers: { ...CORS, "Content-Type": "application/json" },
    });
  }

  const { jobId, bidId } = body;
  if (!jobId || !bidId) {
    return new Response(JSON.stringify({ error: "Missing jobId or bidId" }), {
      status: 400, headers: { ...CORS, "Content-Type": "application/json" },
    });
  }

  // 4. Fetch job from DB and verify the caller is the owner
  const { data: job, error: jobErr } = await supa
    .from("jobs")
    .select("id, title, owner_id, paid_at")
    .eq("id", jobId)
    .single();

  if (jobErr || !job) {
    return new Response(JSON.stringify({ error: "Job not found" }), {
      status: 404, headers: { ...CORS, "Content-Type": "application/json" },
    });
  }

  if (job.owner_id !== user.id) {
    return new Response(JSON.stringify({ error: "Forbidden" }), {
      status: 403, headers: { ...CORS, "Content-Type": "application/json" },
    });
  }

  // A second checkout on a paid job charges the card again and then does
  // nothing: the webhook's `.is("paid_at", null)` filter matches no rows, which
  // is not an error, so it returns 200 and the money is simply kept.
  if (job.paid_at) {
    return new Response(JSON.stringify({ error: "This commission is already paid" }), {
      status: 409, headers: { ...CORS, "Content-Type": "application/json" },
    });
  }

  // 5. Fetch bid price from DB — never use a client-supplied price
  const { data: bid, error: bidErr } = await supa
    .from("bids")
    .select("id, price, bidder_name")
    .eq("id", bidId)
    .eq("job_id", jobId)
    .single();

  if (bidErr || !bid) {
    return new Response(JSON.stringify({ error: "Bid not found" }), {
      status: 404, headers: { ...CORS, "Content-Type": "application/json" },
    });
  }

  try {
    const session = await stripe.checkout.sessions.create({
      payment_method_types: ["card"],
      line_items: [{
        price_data: {
          currency: "usd",
          product_data: {
            name: job.title,
            description: bid.bidder_name ? `Commission by ${bid.bidder_name}` : "3D printing commission",
          },
          unit_amount: Math.round(bid.price * 100),
        },
        quantity: 1,
      }],
      mode: "payment",
      success_url: `${SUCCESS_URL}?payment=success&job=${encodeURIComponent(jobId)}`,
      cancel_url: SUCCESS_URL,
      metadata: { jobId, bidId },
    });

    console.log(`[create-checkout-session] Created session for job=${jobId} bid=${bidId} user=${user.id}`);
    return new Response(JSON.stringify({ url: session.url }), {
      headers: { ...CORS, "Content-Type": "application/json" },
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return new Response(JSON.stringify({ error: msg }), {
      status: 500, headers: { ...CORS, "Content-Type": "application/json" },
    });
  }
});
