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
// redirect URLs. The differences are `mode: "subscription"`, the three-step
// customer resolution and duplicate guard before the session call, and the
// metadata being written TWICE (see the session call). Anything else that
// differs between the two files is a bug in one of them.
//
// The duplicate guard deliberately borrows create-checkout-session's shape
// rather than create-credit-checkout's: a credit pack is a one-off charge where
// buying twice is a thing a customer may legitimately want, whereas a second
// subscription is never intended and bills every month until someone notices.
//
// The plan a client sends is a NAME, never a price id and never an amount —
// same rule as create-checkout-session, where the bid price is read from the
// database rather than accepted from the browser. A client that could name a
// Stripe price could name the $0 one.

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
const returnUrl = (req: Request) => `${originFor(req)}/makers.html`;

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

// The customer search below interpolates a value into a Stripe search query, so
// the value is proved to be UUID-shaped first. user.id comes from a verified
// token and is always a uuid, so this never fires today — it is here so that a
// later edit which feeds this pattern a string from somewhere else cannot turn
// it into query syntax. Cheap, and the alternative is a search grammar
// injection sitting one refactor away from a `'` in the wrong place.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

const handler = async (req: Request): Promise<Response> => {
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
  // Result for a legacy maker upgrading: this stays null, so the resolution
  // below mints them a REAL Stripe customer — the sentinel never reaches Stripe
  // — and the webhook's whole-row upsert replaces the sentinel with it on
  // completion. A legacy row also has no Stripe subscription behind it, so the
  // subscriptions.list check below finds nothing live and lets them through,
  // which is the upgrade path working exactly as it did before this change.
  const reusableCustomerId = existing && existing.plan !== "legacy"
    ? (existing.stripe_customer_id as string | null)
    : null;

  // ── 1. Resolve a customer BEFORE the session, and always pass one ──────────
  //
  // THIS IS THE HINGE OF THE DUPLICATE-SUBSCRIPTION BUG, so it gets the long
  // comment. A first-time subscriber used to get NO `customer` on the session
  // and let Checkout mint one, and nothing about the attempt was written
  // anywhere — not to Stripe, not to the mirror. So:
  //
  //   click 1 → mirror empty → session A minted, Checkout will mint customer 1
  //   click 2 → sixty seconds later (the rate limiter's entire cost, and the
  //             exact length of a "did that go through?" hesitation) the mirror
  //             is STILL empty, because nothing has been paid → session B,
  //             customer 2
  //
  // Checkout sessions stay payable for 24 hours, so A never went away. Complete
  // both and the maker has two customers, two subscriptions, two charges every
  // month and two allowances every month — while maker_subscriptions, keyed on
  // user_id, can mirror exactly one of them. The other bills the card forever
  // with nothing in the database pointing at it and no webhook path that could
  // ever find it, because the only lookup key we index is the subscription id
  // we never stored (migration 029 §1).
  //
  // The old guard could not catch this: it fired on
  // existing.stripe_subscription_id, a column written EXCLUSIVELY by the
  // webhook, i.e. only after a checkout has already been PAID. It guarded the
  // window after the danger had passed.
  //
  // Fix: resolve a customer here, always, so that every later question has a
  // stable subject to be asked about.
  //
  // Why the claim is kept in Stripe and not in maker_subscriptions: that table
  // has no column that can be written before payment. `plan` and `status` are
  // NOT NULL under CHECK constraints, and the row is keyed on user_id — so
  // writing a placeholder from here would REPLACE a grandfathered
  // plan = 'legacy' row and revoke that maker's bidding right on the spot
  // (has_active_maker_sub, migration 029 §2). Stripe is therefore the store of
  // record for the claim, which is what the idempotency key below is for.
  let customerId: string | null = reusableCustomerId;
  let customerSource = "mirror";

  // (1a) Long-range lookup. A customer we minted on an earlier visit that never
  // reached the webhook — checkout opened and abandoned — is in no mirror row
  // at all, and the idempotency key in (1b) only covers 24 hours because Stripe
  // expires keys after that. Search is what covers day three.
  //
  // DELIBERATELY NOT THE PRIMARY MECHANISM: the search index lags writes by up
  // to a minute, which is precisely the double-click window this whole change
  // exists to close. Search is the long-range half of the pair and the
  // idempotent create is the short-range half; neither alone is sufficient.
  //
  // It only ever finds customers WE created, since Checkout-minted ones carry
  // no metadata. That is fine: those are the ones the mirror knows about.
  //
  // A search failure is logged and swallowed rather than 500'd — unlike every
  // other Stripe call here. Search has its own low rate limit, and the worst
  // case of missing a hit is a SPLIT BILLING HISTORY, not a double charge: the
  // create below is idempotent, and the authoritative live-subscription check
  // in step 2 runs against whichever customer we end up with either way.
  if (!customerId && UUID_RE.test(user.id)) {
    try {
      const found = await stripe.customers.search({
        query: `metadata['userId']:'${user.id}'`,
        limit: 10,
      });
      if (found.data.length > 0) {
        // Oldest wins, deterministically. If a maker somehow has two customers
        // (anyone who hit the bug before this fix shipped), the older one is
        // the one with the billing history and the one the portal should show.
        const oldest = found.data.reduce((a, b) => (a.created <= b.created ? a : b));
        customerId = oldest.id;
        customerSource = "search";
        if (found.data.length > 1) {
          console.warn(
            `[create-subscription-checkout] user=${user.id} has ${found.data.length} Stripe ` +
            `customers (${found.data.map((c) => c.id).join(",")}) — using the oldest, ${oldest.id}. ` +
            `Duplicates predate the always-pass-a-customer fix and need merging by hand.`
          );
        }
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[create-subscription-checkout] customer search failed user=${user.id}: ${msg}`);
    }
  }

  // (1b) Mint one, idempotently. The key is derived from the user id and
  // nothing else, so the two clicks in the story above resolve to the SAME
  // Stripe customer instead of two: Stripe replays the first response for the
  // second call rather than creating anything. The parameters must stay
  // constant per user for that to hold — reusing a key with different
  // parameters is an error — which is why the only field here is the metadata
  // that the search above reads back.
  //
  // Failure is fatal. Falling through to a session with no customer is the
  // exact behaviour that caused the bug; a maker clicking again costs them a
  // second and costs us nothing.
  if (!customerId) {
    try {
      const created = await stripe.customers.create(
        { metadata: { userId: user.id } },
        { idempotencyKey: `sub-customer:${user.id}` },
      );
      customerId = created.id;
      customerSource = "created";
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(
        `[create-subscription-checkout] customer create failed user=${user.id} plan=${name}: ${msg}`
      );
      return json(500, { error: "Could not start checkout" });
    }
  }

  // Unreachable: (1b) either assigns or returns. Present so the session call
  // below takes a `string` rather than a `string | null`, and so that a future
  // edit which adds a fourth branch cannot silently reintroduce a
  // customer-less session.
  if (!customerId) {
    console.error(`[create-subscription-checkout] no customer resolved for user=${user.id}`);
    return json(500, { error: "Could not start checkout" });
  }

  // ── 2. Already paying? Ask Stripe. Do not guess from the mirror. ───────────
  //
  // This replaces the old two-part guess, and both parts were wrong:
  //
  //   * it keyed on stripe_subscription_id, which only exists after a payment
  //     (see step 1), so it could not see a checkout that was merely open;
  //   * when the status was live but current_period_end was in the past it
  //     ASSUMED the subscription was dead and waved a new checkout through.
  //     That field is only as fresh as the last webhook we processed, so one
  //     missed renewal event was enough to hand the same customer a second
  //     live subscription — the mirror's staleness turned into a real charge.
  //
  // The mirror is a mirror (migration 029's own table comment: "treat a
  // disagreement as Stripe is right and a webhook was missed"). Now that a
  // customer is always in hand, the question can go to the source of truth, and
  // the answer replaces the guess. Same move create-checkout-session makes when
  // it retrieves the prior session rather than trusting paid_at.
  //
  // LIVE_SUB_STATUSES is reused verbatim, not re-expressed: a second, divergent
  // notion of "live" in this file is how past_due ends up allowed in one place
  // and refused in the other. See that const for why each status is in or out.
  //
  // A read failure here is fatal — refusing costs a retry, whereas falling
  // through mints exactly the duplicate subscription this check exists to
  // prevent. The one non-obvious way to reach it: a mirrored customer id from
  // the OTHER Stripe mode (test ids in the mirror after the live-mode switch)
  // raises `resource_missing` here forever. That is a loud, correct failure —
  // the alternative, quietly minting a second customer, is a double charge —
  // and the fix is repairing the row, not this branch.
  try {
    const subs = await stripe.subscriptions.list({
      customer: customerId,
      status: "all",
      limit: 10,
    });
    const live = subs.data.find((s) => LIVE_SUB_STATUSES.has(s.status));
    if (live) {
      console.log(
        `[create-subscription-checkout] refusing second subscription for user=${user.id} ` +
        `customer=${customerId} live=${live.id} status=${live.status} ` +
        `mirror=${existing?.stripe_subscription_id ?? "none"}/${existing?.plan ?? "none"}/` +
        `${existing?.status ?? "none"} period_end=${existing?.current_period_end ?? "none"}`
      );
      return json(409, {
        error: "You already have an active subscription. Use Manage billing to change or cancel it.",
      });
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(
      `[create-subscription-checkout] subscription list failed user=${user.id} ` +
      `customer=${customerId}: ${msg}`
    );
    return json(500, { error: "Could not start checkout" });
  }

  // ── 3. Sweep open sessions on this customer ────────────────────────────────
  //
  // Steps 1 and 2 remove the duplicate CUSTOMER and catch a duplicate that has
  // already been PAID. This step closes what is left between them: two sessions
  // that are both still open on the one customer. Nothing in step 2 can see
  // those — no subscription object exists until the first payment — and both
  // stay payable for 24 hours, so completing both still bills the card twice.
  // Without this, the fix would be half a fix.
  //
  // Same shape as create-checkout-session's reuse of an open session on a job
  // (lines ~178-198), for the same reason: an open session for THIS plan is the
  // same intent as the request being made, so hand back its URL rather than
  // minting a rival to it.
  //
  // Where it goes further: a session for a DIFFERENT plan cannot simply be
  // reused (the maker would be charged for the tier they just navigated away
  // from) and must not be left alone either (both remain payable, which is the
  // double charge again wearing a hat). So expire it. That is available here
  // and was not available there — a job's rival session was for the same buyer
  // and same money, whereas these differ in price.
  //
  // Filtering in code rather than passing a `status` filter to the list call
  // keeps this to one API surface I can be sure of, and the volume is trivial:
  // a customer has a handful of sessions and the newest come back first, while
  // anything older than 24 hours is expired by Stripe anyway.
  //
  // Fatal on failure, including a failed expire: if a rival session cannot be
  // taken out of play then minting another one is knowingly creating the
  // double-charge condition. The maker's retry either expires it or finds it
  // already gone.
  let reuseUrl: string | null = null;
  let reuseId = "";
  try {
    const prior = await stripe.checkout.sessions.list({ customer: customerId, limit: 20 });
    const openSubSessions = prior.data.filter(
      (s) => s.status === "open" && s.mode === "subscription",
    );
    const match = openSubSessions.find((s) => s.metadata?.plan === name && !!s.url);
    for (const rival of openSubSessions) {
      if (match && rival.id === match.id) continue;
      await stripe.checkout.sessions.expire(rival.id);
      console.warn(
        `[create-subscription-checkout] expired rival open session ${rival.id} ` +
        `(plan=${rival.metadata?.plan ?? "none"}) for user=${user.id} customer=${customerId} ` +
        `before starting plan=${name}`
      );
    }
    if (match?.url) {
      reuseUrl = match.url;
      reuseId = match.id;
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(
      `[create-subscription-checkout] open-session sweep failed user=${user.id} ` +
      `customer=${customerId}: ${msg}`
    );
    return json(500, { error: "Could not start checkout" });
  }

  if (reuseUrl) {
    console.log(
      `[create-subscription-checkout] reusing open session=${reuseId} user=${user.id} ` +
      `customer=${customerId} plan=${name}`
    );
    return json(200, { url: reuseUrl });
  }

  try {
    const session = await stripe.checkout.sessions.create({
      payment_method_types: ["card"],
      // Nothing is posted and no file changes hands — a subscription is a
      // billing relationship, so no shipping or phone collection.
      line_items: [{ price: priceId, quantity: 1 }],
      mode: "subscription",
      // ALWAYS a customer, never a conditional spread. Letting Checkout mint
      // one per session is what produced two customers for one maker; step 1
      // resolved exactly one and this is where it is used. If this line ever
      // becomes optional again, the whole fix above is decoration.
      //
      // AND THEREFORE NEVER `customer_email` HERE. Passing `customer` and
      // `customer_email` together is a Stripe error, so with `customer`
      // unconditional there is no longer any shape of this call in which
      // customer_email is legal — adding one to prefill the email field would
      // fail 100% of checkouts, not some of them. Checkout reads the email off
      // the customer object anyway.
      customer: customerId,
      success_url: `${returnUrl(req)}?sub=success`,
      cancel_url: returnUrl(req),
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
      `customer=${customerId} via=${customerSource} was=${existing?.plan ?? "none"}`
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
};

// Every response leaves through withCors so the allow-origin matches the
// caller instead of one hardcoded hostname. Wrapping here rather than at each
// `return` keeps it impossible to add a new early-return that forgets it.
Deno.serve((req: Request) => handler(req).then((res) => withCors(res, req)));
