// FotosCraft — Supabase Edge Function: maker subscription checkout
// Deploy: supabase functions deploy create-subscription-checkout
//
// Phase 3 of the monetization change. Bidding used to be free; makers now pay
// monthly for the right to bid, and each renewal drops a credit allowance into
// the SAME generation-credit balance the packs top up (migration 029 §4). This
// function opens the Stripe Checkout session that starts that subscription; the
// webhook does every write that follows.
//
// Deliberately a near-copy of create-credit-checkout: same auth, same rate
// limiter, same membership test before indexing a plan map, same hardcoded
// redirect URLs. The differences are `mode: "subscription"`, the customer-reuse
// lookup, and the metadata being written TWICE (see the session call). Anything
// else that differs between the two files is a bug in one of them.
//
// The plan a client sends is a NAME, never a price id and never an amount —
// same rule as create-checkout-session, where the bid price is read from the
// database rather than accepted from the browser. A client that could name a
// Stripe price could name the $0 one.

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

// Hardcoded — never derive a redirect from the Origin header.
const RETURN_URL = "https://www.fotoscraft.com/makers.html";

// The plan ladder. Three things live here and only here:
//
//   priceEnv        the NAME of the env var holding the Stripe Price id. The
//                   Price objects do not exist yet, so hardcoding `price_…`
//                   would ship a file that is wrong the moment the owner
//                   creates them with different ids. Reading the id from the
//                   environment also keeps test-mode and live-mode price ids
//                   out of the repository entirely.
//   monthlyCredits  the generation-credit allowance per renewal. The webhook
//                   needs this to grant, and migration 029 stores a copy on
//                   maker_subscriptions.monthly_credits so a support question
//                   about a wrong grant is answerable from the row.
//   cents/label     DOCUMENTATION ONLY — deliberately never sent to Stripe and
//                   never shown to a caller. Unlike the credit packs, which are
//                   ad-hoc price_data built here, a subscription is charged at
//                   whatever the Price object in the dashboard says. These two
//                   fields record what that is meant to be so the ladder is
//                   readable in one place; if they drift, the dashboard wins
//                   and this is a stale comment, not a mispriced charge.
//
// The ladder is priced so the allowance alone is worth roughly the
// subscription at the pack rate ($8/model single, $6/model at ten), with the
// bidding right on top: hobby 10 ≈ $19, shop 28 ≈ $49, studio 85 ≈ $149.
// Overage is bought through create-credit-checkout and lands in the same
// balance — there is exactly one balance, on purpose (migration 029 header).
const PLANS = {
  hobby:  { priceEnv: "STRIPE_PRICE_HOBBY",  monthlyCredits: 10, cents: 1900,  label: "Hobby" },
  shop:   { priceEnv: "STRIPE_PRICE_SHOP",   monthlyCredits: 28, cents: 4900,  label: "Shop" },
  studio: { priceEnv: "STRIPE_PRICE_STUDIO", monthlyCredits: 85, cents: 14900, label: "Studio" },
} as const;

type PlanName = keyof typeof PLANS;

// Statuses that mean a live Stripe subscription object already exists for this
// maker. Starting a second one would bill the same card twice a month while
// maker_subscriptions (keyed on user_id, one row per maker) could only mirror
// the newer of the two — the older would keep charging with nothing in our
// database pointing at it, and no event that could ever clean it up.
//
// This is the same class of bug as the duplicate commission payment
// create-checkout-session's 409 exists to prevent, and it is answered the same
// way: refuse, and point at the thing that handles the case properly. Plan
// changes and cancellation are the billing portal's job, which is the whole of
// create-billing-portal.
//
// 'past_due' is in the list because Stripe has NOT ended that subscription —
// it is retrying the card. The fix is a new card in the portal, not a second
// subscription. 'incomplete' and 'canceled' are deliberately NOT here:
// incomplete means the first payment never succeeded and Stripe will expire it
// within a day, and a maker who abandoned checkout must not be locked out of
// retrying until then; canceled is the ordinary resubscribe path, which reuses
// the row (migration 029 §1).
const LIVE_SUB_STATUSES = new Set(["active", "trialing", "past_due"]);

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });
}

// Each call creates a real Stripe session; cap it per user per minute.
// deno-lint-ignore no-explicit-any
async function underRateLimit(supa: any, userId: string): Promise<boolean> {
  const minute = new Date(Math.floor(Date.now() / 60000) * 60000).toISOString();
  const { error } = await supa
    .from("request_log")
    .insert({ user_id: userId, action: "create-subscription-checkout", minute });
  if (!error) return true;
  if (error.code === "23505") return false;
  console.error("[create-subscription-checkout] rate limit check failed:", error.message);
  return true; // fail open — never block a real purchase on a logging outage
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  if (req.method !== "POST") {
    return new Response("Method not allowed", { status: 405, headers: CORS });
  }

  const token = req.headers.get("authorization")?.replace("Bearer ", "").trim();
  if (!token) return json(401, { error: "Unauthorized" });

  const supa = createClient(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? ""
  );

  // The user comes from the verified token, never from the body. It is the only
  // thing deciding whose subscription this is and whose balance the allowance
  // lands in every month for as long as the account exists.
  const { data: { user }, error: authErr } = await supa.auth.getUser(token);
  if (authErr || !user) return json(401, { error: "Unauthorized" });

  if (!(await underRateLimit(supa, user.id))) {
    return json(429, { error: "Too many requests" });
  }

  let body: { plan?: string };
  try {
    body = await req.json();
  } catch {
    return json(400, { error: "Invalid JSON" });
  }

  // Indexing PLANS with an unvalidated string is how `plan: "constructor"`
  // becomes a truthy object with no `.priceEnv`, so check membership explicitly
  // rather than relying on the lookup being undefined. Identical shape to the
  // pack lookup in create-credit-checkout — the prototype chain does not care
  // which map it is walking.
  const name = body.plan ?? "";
  if (!Object.prototype.hasOwnProperty.call(PLANS, name)) {
    return json(400, { error: "Unknown plan" });
  }
  const plan = PLANS[name as PlanName];

  // Read the price id at request time, not at module load: a secret set after
  // the function was deployed must take effect on the next request rather than
  // on the next cold start, and a missing one must name itself in the log.
  //
  // 503, following the STRIPE_WEBHOOK_SECRET branch in stripe-webhook and the
  // not-configured branch in video-worker-proxy. The alternative — passing an
  // empty string to Stripe — surfaces as "No such price: ''", a 500 that looks
  // like a payment fault rather than an unset secret. A configuration failure
  // must be obviously a configuration failure; this is the "Add a plan, forget
  // to set its price id" case, and it will happen at least once per mode
  // because test and live prices are different objects with different ids.
  const priceId = Deno.env.get(plan.priceEnv)?.trim();
  if (!priceId) {
    console.error(
      `[create-subscription-checkout] ${plan.priceEnv} is not set — the ${name} ` +
      `plan cannot be sold. Create the Stripe Price and run: ` +
      `supabase secrets set ${plan.priceEnv}=price_...`
    );
    return json(503, { error: "This plan is not available yet" });
  }

  // Customer reuse. Two Stripe customers for one maker splits the billing
  // history in half, gives the billing portal only one of the two to show, and
  // makes "why does this account have two invoices for March" unanswerable.
  //
  // The row may exist with no subscription at all — a maker who cancelled, or a
  // grandfathered plan = 'legacy' maker — which is exactly the case this lookup
  // is for: reuse the customer where there is one, mint one where there is not
  // (see reusableCustomerId below for why 'legacy' is the second case).
  //
  // maybeSingle(), not single(): the ordinary case for a first-time subscriber
  // is no row, and single() turns that into an error object that would have to
  // be distinguished from a real database failure by its code.
  const { data: existing, error: subErr } = await supa
    .from("maker_subscriptions")
    .select("stripe_customer_id, stripe_subscription_id, status, current_period_end, plan")
    .eq("user_id", user.id)
    .maybeSingle();

  if (subErr) {
    // Fail the request rather than falling through to a fresh customer. Falling
    // through is how the duplicate customer gets created, and a transient read
    // error is fully recoverable by the maker clicking again.
    console.error("[create-subscription-checkout] subscription lookup failed:", subErr.message);
    return json(500, { error: "Could not start checkout" });
  }

  // A grandfathered maker (migration 030) has a row whose stripe_customer_id is
  // a SENTINEL, not a customer: the column is NOT NULL and these accounts have
  // never touched Stripe. It is deliberately not `cus_`-shaped, so passing it
  // through would fail the whole checkout with `resource_missing` — loudly,
  // which is the point, but this is the upgrade path and it must simply work.
  //
  // Branch on plan, NEVER on the sentinel's text: the sentinel is an
  // implementation detail of a NOT NULL constraint and a later migration may
  // change it without anyone reading this file, whereas `plan = 'legacy'` is
  // CHECK-constrained and means what it says.
  //
  // Result for a legacy maker upgrading: no `customer` on the session, Checkout
  // creates a real one, and the webhook's upsert replaces the sentinel with it.
  const reusableCustomerId = existing && existing.plan !== "legacy"
    ? (existing.stripe_customer_id as string | null)
    : null;

  // Already paying. See LIVE_SUB_STATUSES above for which statuses count and
  // why. The period test mirrors has_active_maker_sub (migration 029 §2) for
  // the same reason it exists there: `status` is only as fresh as the last
  // webhook we successfully processed, and a missed
  // customer.subscription.deleted would otherwise lock a maker out of ever
  // resubscribing. A lapsed period means Stripe has almost certainly ended it
  // and we missed the event, so let them through.
  //
  // A grandfathered plan = 'legacy' row carries status 'active' with a NULL
  // stripe_subscription_id (migration 030), so the first clause is what lets
  // those makers upgrade to a paid plan rather than being told they already
  // have a subscription. That is not incidental — it is the reason the test
  // leads with the subscription id rather than the status.
  if (existing?.stripe_subscription_id && LIVE_SUB_STATUSES.has(existing.status)) {
    const lapsed = existing.current_period_end
      ? new Date(existing.current_period_end as string).getTime() <= Date.now()
      : false;
    if (!lapsed) {
      console.log(
        `[create-subscription-checkout] refusing second subscription for user=${user.id} ` +
        `existing=${existing.stripe_subscription_id} plan=${existing.plan} status=${existing.status}`
      );
      return json(409, {
        error: "You already have an active subscription. Use Manage billing to change or cancel it.",
      });
    }
    console.warn(
      `[create-subscription-checkout] user=${user.id} has status=${existing.status} but a lapsed ` +
      `period (${existing.current_period_end}) — allowing a new checkout; a subscription webhook ` +
      `was probably missed for ${existing.stripe_subscription_id}`
    );
  }

  try {
    const session = await stripe.checkout.sessions.create({
      payment_method_types: ["card"],
      // Nothing is posted and no file changes hands — a subscription is a
      // billing relationship, so no shipping or phone collection.
      line_items: [{ price: priceId, quantity: 1 }],
      mode: "subscription",
      // Reuse the customer when we know it; otherwise let Checkout create one
      // and learn its id from the webhook. Passing `customer` and
      // `customer_email` together is an error in Stripe, which is why only one
      // of the two appears here.
      ...(reusableCustomerId ? { customer: reusableCustomerId } : {}),
      success_url: `${RETURN_URL}?sub=success`,
      cancel_url: RETURN_URL,
      // WRITTEN TWICE, AND BOTH COPIES ARE LOAD-BEARING.
      //
      // The session's own metadata is what checkout.session.completed carries,
      // and that is the event that creates the maker_subscriptions row.
      //
      // subscription_data.metadata is copied onto the SUBSCRIPTION object, and
      // that is the only place the later events can read it from: neither
      // invoice.paid nor customer.subscription.updated/deleted carries the
      // checkout session's metadata, and by the time a renewal invoice is paid
      // in a month's time the session is long gone. Without this copy the
      // renewal webhook has an invoice, a customer, and no idea whose balance
      // to credit — it would have to reverse-map the customer id back to a
      // user, which migration 029 deliberately did not index for.
      //
      // `plan` rides along in both so the webhook can look the allowance up
      // without a price-id-to-quantity map; `kind` is what selects the branch,
      // matching the "credits" convention already in stripe-webhook.
      metadata: { kind: "subscription", userId: user.id, plan: name },
      subscription_data: {
        metadata: { kind: "subscription", userId: user.id, plan: name },
      },
    });

    console.log(
      `[create-subscription-checkout] session=${session.id} user=${user.id} ` +
      `plan=${name} price=${priceId} credits=${plan.monthlyCredits} ` +
      `customer=${reusableCustomerId ?? "new"} was=${existing?.plan ?? "none"}`
    );
    return json(200, { url: session.url });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    // Stripe's exception text goes to the log, never to the caller — it carries
    // request ids and, on an auth failure, the partially-redacted key. Same
    // reasoning as create-checkout-session's catch block.
    console.error(
      `[create-subscription-checkout] stripe failed user=${user.id} plan=${name}: ${msg}`
    );
    return json(500, { error: "Could not start checkout" });
  }
});
