// FotosCraft — Supabase Edge Function: create Stripe Checkout session
// Deploy: supabase functions deploy create-checkout-session

import Stripe from "npm:stripe@16";
import { createClient } from "npm:@supabase/supabase-js@2";
import { DEFAULT_ORIGIN, originFor, withCors } from "../_shared/cors.ts";

const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY") ?? "", {
  // @ts-ignore — Stripe types lag behind Deno fetch
  httpClient: Stripe.createFetchHttpClient(),
});

const CORS = {
  // Fallback only — withCors() stamps the caller's own allowed origin
  // on the way out. See ../_shared/cors.ts.
  "Access-Control-Allow-Origin": DEFAULT_ORIGIN,
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

// Derived from the request origin — but ONLY through originFor(), whose
// allowlist is a closed set of two hostnames we own. It can return nothing else.
//
// The note that stood here said "never derive a redirect from the Origin
// header". That guarded against an open redirect, back when the alternative
// was echoing the raw header. Choosing between two of our own hostnames is not
// that risk. Hardcoding one of them is its own bug: Supabase sessions live in
// localStorage, localStorage is per-origin, so returning a user who checked out
// on www to the apex shows them a signed-out page the moment they finish paying.
// Send them back to the host they started on.
const successUrl = (req: Request) => `${originFor(req)}/dashboard.html`;

// The buyer-side platform fee, added to the maker's bid as its own line item.
//
// Cut from 12% to 8% with the maker subscription (migration 029): makers now
// pay monthly, so the take rate no longer has to carry the whole business on
// its own, and a lower buyer-side fee is the thing that makes the marketplace
// competitive to buy through.
//
// Must stay in step with PLATFORM_FEE_RATE in site/pricing.js, site/app.js and
// site/dashboard.js (all 0.08), which is what the pricing calculator and the
// accept-bid modal quote a buyer before they ever reach checkout. Deliberately
// not imported: edge functions and the static site share no build step, and a
// copied number that is documented is safer than a fetch at checkout time. If
// the rate changes, change it in all four places — grep PLATFORM_FEE_RATE.
//
// THIS COPY IS THE ONE THAT TAKES MONEY. The three in site/ are quotes; if they
// ever disagree with this line, this line is what the buyer is charged and the
// quotes are what lied to them.
const PLATFORM_FEE_RATE = 0.08;

// Where a physical print may be shipped. Stripe requires an explicit list —
// there is no "anywhere" — so this is the destination side of the four
// maker_profiles.region buckets ('North America', 'Europe', 'Australia',
// 'Rest of world'), which is what makers filter and quote on.
//
// Widening this list is the whole of the work to open a new market, so keep it
// here as one named const rather than inline in the session call.
const SHIPPING_COUNTRIES = [
  // North America
  "US", "CA", "MX",
  // Europe
  "GB", "IE", "FR", "DE", "NL", "BE", "LU", "ES", "PT", "IT", "AT", "CH",
  "DK", "SE", "NO", "FI", "IS", "PL", "CZ", "SK", "HU", "SI", "HR", "RO",
  "BG", "GR", "EE", "LV", "LT",
  // Australia / NZ
  "AU", "NZ",
  // Rest of world — the larger markets we can actually reach
  "JP", "KR", "SG", "HK", "AE", "IL", "ZA", "BR", "CL", "IN",
] as const;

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

const handler = async (req: Request): Promise<Response> => {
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
    .select("id, title, owner_id, paid_at, stripe_session_id")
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

  // The paid_at guard above cannot fire during the window that actually
  // matters. paid_at is null until a webhook lands, so the ordinary
  // abandoned-checkout retry — open the accept modal, leave the tab, come back
  // a minute later (the rate limiter is 1/user/minute, so a minute is all it
  // costs) — used to mint a SECOND live session on the same unpaid job. If the
  // buyer then completed both, the first webhook wrote paid_at and the second
  // matched zero rows on `.is("paid_at", null)`, took the DUPLICATE PAYMENT
  // branch and returned 200: the money stayed in the Stripe balance and the
  // only trace was a `REFUND REQUIRED` log line waiting for a human to read it.
  // In practice that ends as a dispute — the full bid price back, plus the $15
  // dispute fee, plus the hit to the dispute rate.
  //
  // So claim the checkout on the job row instead. A session that is still
  // `open` for THIS bid is the same intent as the request being made, so hand
  // back its URL rather than minting a rival to it.
  //
  // Two deliberate narrowings:
  //   * `prior.status === "open"` only. An expired or already-complete session
  //     has no usable URL, and reusing it would strand the buyer on a dead
  //     Stripe page with no way to pay at all.
  //   * the prior session's metadata.bidId must equal this bidId. Without that
  //     test, a buyer who reserved bid A and then clicked through on bid B
  //     would be redirected to A's checkout and charged A's price for A's
  //     maker — a wrong-payment bug traded for a double-payment one. Mismatch
  //     falls through to a fresh session, which is exactly today's behaviour.
  //
  // The service role bypasses jobs_guard_maker_update (`auth.uid() IS NULL`
  // → RETURN NEW, migration 20260727100000), so writing stripe_session_id from
  // here is permitted where an owner PATCH of the same column would raise.
  if (job.stripe_session_id) {
    try {
      const prior = await stripe.checkout.sessions.retrieve(job.stripe_session_id as string);
      if (prior.status === "open" && prior.url && prior.metadata?.bidId === bidId) {
        console.log(
          `[create-checkout-session] Reusing open session ${prior.id} for job=${jobId} bid=${bidId}`
        );
        return new Response(JSON.stringify({ url: prior.url }), {
          headers: { ...CORS, "Content-Type": "application/json" },
        });
      }
    } catch (err: unknown) {
      // A stale/unretrievable id must not block a real purchase — fall through
      // and create a new session. Worst case is the pre-existing behaviour.
      const msg = err instanceof Error ? err.message : String(err);
      console.error(
        `[create-checkout-session] could not retrieve prior session ` +
        `job=${jobId} session=${job.stripe_session_id}: ${msg}`
      );
    }
  }

  // 5. Fetch bid price from DB — never use a client-supplied price.
  // `specialty` rides along on the same read for the same reason price does:
  // it decides whether the buyer is asked for a home address, so it must come
  // from the row the maker wrote at bid time, not from this request's body.
  const { data: bid, error: bidErr } = await supa
    .from("bids")
    .select("id, price, bidder_name, specialty")
    .eq("id", bidId)
    .eq("job_id", jobId)
    .single();

  if (bidErr || !bid) {
    return new Response(JSON.stringify({ error: "Bid not found" }), {
      status: 404, headers: { ...CORS, "Content-Type": "application/json" },
    });
  }

  // A modeler ('model') delivers a file through Storage and never posts
  // anything, so asking for a street address would collect PII with no purpose
  // and add a checkout step for nothing. Print shops and studios ship.
  //
  // Defaulting to physical on an unrecognised/NULL specialty is the safe way
  // round: the failure is one unnecessary address field, whereas defaulting to
  // digital would take payment for a print nobody can post.
  const physical = bid.specialty !== "model";

  try {
    const session = await stripe.checkout.sessions.create({
      payment_method_types: ["card"],
      ...(physical
        ? {
            shipping_address_collection: { allowed_countries: [...SHIPPING_COUNTRIES] },
            phone_number_collection: { enabled: true },
          }
        : {}),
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
      }, {
        // The platform fee terms.html has promised all along and nothing ever
        // charged. Until now this session carried exactly one line item — the
        // maker's raw bid — so the take rate on every commission was 0% before
        // Stripe's own 2.9% + $0.30, i.e. the platform lost ~$3.20 on a $100
        // job while the published terms told the buyer they were being charged
        // for it.
        //
        // The model is not a judgement call: terms.html:73 says "the maker's
        // price plus a platform fee, shown as a line item before you confirm",
        // and faq.html:98 and pricing.html:257 agree. Buyer-side, additive, its
        // own line — so the maker is paid their full bid and the receipt shows
        // the buyer what pricing.js already quoted them.
        //
        // Computed here from the DB-fetched bid.price, never from the client,
        // for the same reason the price itself is (see #5 above). The rate is
        // duplicated from PLATFORM_FEE_RATE in site/pricing.js — that copy is a
        // marketing estimate and this one is the charge; if they ever diverge,
        // this is the one that takes money and the quote is the one that lied.
        // See the const for why it is 8% and no longer 12%.
        price_data: {
          currency: "usd",
          product_data: {
            name: "FotosCraft platform fee",
            description: "Payment processing, file hosting, and buyer protection",
          },
          unit_amount: Math.round(bid.price * 100 * PLATFORM_FEE_RATE),
        },
        quantity: 1,
      }],
      mode: "payment",
      success_url: `${successUrl(req)}?payment=success&job=${encodeURIComponent(jobId)}`,
      cancel_url: successUrl(req),
      metadata: { jobId, bidId },
    });

    // Claim the checkout on the job. This is what the reuse check above reads
    // on the next attempt, so it is the whole of the double-charge fix — the
    // session is worthless as a guard until it is written down. Failure here is
    // logged and swallowed rather than 500'd: the session already exists and
    // the buyer is one redirect from paying, so aborting would be strictly
    // worse than degrading to the old (retry-can-duplicate) behaviour.
    //
    // stripe-webhook overwrites this column with the session that actually
    // paid, so nothing downstream reads a stale value.
    const { error: claimErr } = await supa
      .from("jobs")
      .update({ stripe_session_id: session.id })
      .eq("id", jobId);
    if (claimErr) {
      console.error(
        `[create-checkout-session] could not record session ${session.id} ` +
        `on job=${jobId}: ${claimErr.message}`
      );
    }

    console.log(
      `[create-checkout-session] Created session for job=${jobId} bid=${bidId} ` +
      `user=${user.id} specialty=${bid.specialty ?? "null"} shipping=${physical}`
    );
    return new Response(JSON.stringify({ url: session.url }), {
      headers: { ...CORS, "Content-Type": "application/json" },
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    // Stripe's own exception text goes to the log, never to the buyer. It
    // carries request ids, account-level constraint wording, and on an auth
    // failure the partially-redacted key ("Invalid API Key provided:
    // sk_test_51****") — which discloses the key's mode and last four to
    // anyone who can provoke a Stripe error. That is cheap to provoke:
    // bids.price has a floor of 1 and no ceiling, so a bid large enough to
    // exceed Stripe's unit_amount limit throws right here.
    //
    // This branch also used to log nothing at all, which was backwards — a
    // Stripe misconfiguration was maximally verbose to the client and
    // invisible to us. create-credit-checkout already logs before returning;
    // the two now match.
    console.error(
      `[create-checkout-session] stripe failed job=${jobId} bid=${bidId}: ${msg}`
    );
    return new Response(JSON.stringify({ error: "Could not start checkout" }), {
      status: 500, headers: { ...CORS, "Content-Type": "application/json" },
    });
  }
};

// Every response leaves through withCors so the allow-origin matches the
// caller instead of one hardcoded hostname. Wrapping here rather than at each
// `return` keeps it impossible to add a new early-return that forgets it.
Deno.serve((req: Request) => handler(req).then((res) => withCors(res, req)));
