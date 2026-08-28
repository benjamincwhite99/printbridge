// FotosCraft — Supabase Edge Function: open the Stripe billing portal
// Deploy: supabase functions deploy create-billing-portal
//
// This is the entire subscription-management feature. Cancel, resume, switch
// plan, update card, download invoices, fix a past_due payment method — all of
// it is Stripe's hosted portal, and none of it is built here or on the site.
//
// That is a deliberate scope decision, not a shortcut. Every one of those
// actions is a mutation of billing state, and building our own UI for them
// means our own endpoints that mutate billing state, each of which has to get
// authorisation exactly right and each of which becomes a second writer of
// maker_subscriptions — a table migration 029 documents as a MIRROR with no
// insert/update/delete policy at all, written only by webhook handlers. The
// portal keeps Stripe the single source of truth: the maker changes something
// there, Stripe emits customer.subscription.updated, and the webhook mirrors
// it. One write path.
//
// A portal session URL is a BEARER CREDENTIAL for that customer's billing
// account — anyone holding the link can cancel the subscription and read the
// invoice history until it expires. So the customer id is resolved from the
// caller's verified token and never accepted from the request body, and the
// URL is returned to that caller and nowhere else (never logged, never mailed).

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
//
// Stripe sends the customer back here when they are done in the portal.
const returnUrl = (req: Request) => `${originFor(req)}/makers.html`;

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });
}

// Each call creates a real Stripe object; cap it per user per minute. Same
// posture as the two checkout functions even though a portal session takes no
// money — it is an unauthenticated-once-issued credential, so minting them in
// a loop is not something to leave uncapped.
// deno-lint-ignore no-explicit-any
async function underRateLimit(supa: any, userId: string): Promise<boolean> {
  const minute = new Date(Math.floor(Date.now() / 60000) * 60000).toISOString();
  const { error } = await supa
    .from("request_log")
    .insert({ user_id: userId, action: "create-billing-portal", minute });
  if (!error) return true;
  if (error.code === "23505") return false;
  console.error("[create-billing-portal] rate limit check failed:", error.message);
  return true; // fail open — never block on a logging outage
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

  const { data: { user }, error: authErr } = await supa.auth.getUser(token);
  if (authErr || !user) return json(401, { error: "Unauthorized" });

  if (!(await underRateLimit(supa, user.id))) {
    return json(429, { error: "Too many requests" });
  }

  // The body is not read at all. There is deliberately no customer id, no
  // subscription id and no user id parameter: the only customer this endpoint
  // can ever open is the one belonging to the token that called it. An
  // accepted-from-the-client customer id here would be a full account takeover
  // of anyone's billing with a single guessed `cus_…`.
  const { data: sub, error: subErr } = await supa
    .from("maker_subscriptions")
    .select("stripe_customer_id, plan")
    .eq("user_id", user.id)
    .maybeSingle();

  if (subErr) {
    console.error("[create-billing-portal] subscription lookup failed:", subErr.message);
    return json(500, { error: "Could not open billing" });
  }

  // Grandfathered makers. Migration 030 backfilled a row for every maker who
  // existed before subscriptions so they keep bidding for free: plan =
  // 'legacy', and — because stripe_customer_id is NOT NULL and these accounts
  // have never touched Stripe — a sentinel string in place of a customer id.
  //
  // Branch on plan, NEVER on the sentinel's text. The sentinel is an
  // implementation detail of a NOT NULL constraint and can be changed by a
  // migration without anyone thinking about this file; `plan = 'legacy'` is the
  // actual meaning and is CHECK-constrained. A string comparison here would
  // start passing the sentinel to Stripe the day it is renamed, and the failure
  // would be a `resource_missing` from Stripe rather than anything pointing
  // here.
  //
  // Checked BEFORE the empty-customer test below so the log and the response
  // distinguish "grandfathered, nothing to manage" from "never subscribed".
  if (sub?.plan === "legacy") {
    console.log(`[create-billing-portal] legacy maker user=${user.id} — no Stripe customer to manage`);
    return json(404, {
      error: "You're on a legacy free plan — there's no billing to manage.",
      reason: "legacy_plan",
    });
  }

  // No customer id means this account has never been through subscription
  // checkout. There is nothing to manage, and creating a customer here just to
  // have something to show would put an empty billing account on file for
  // someone who never bought anything. 404 so the site can show the subscribe
  // button instead of the manage button.
  if (!sub?.stripe_customer_id) {
    return json(404, { error: "No billing account for this user", reason: "no_customer" });
  }

  try {
    const portal = await stripe.billingPortal.sessions.create({
      customer: sub.stripe_customer_id as string,
      return_url: returnUrl(req),
    });
    // Log the customer, never the URL — see the header. The URL is the
    // credential; a log line containing it is the credential in a log.
    console.log(
      `[create-billing-portal] session for user=${user.id} customer=${sub.stripe_customer_id}`
    );
    return json(200, { url: portal.url });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    // The most likely failure here is not a bug: Stripe refuses to create a
    // portal session until a portal CONFIGURATION exists for the account
    // (Dashboard → Settings → Billing → Customer portal, saved once per mode).
    // That surfaces as an ordinary Stripe error, so the message goes to the log
    // where it can be read, and the caller gets a generic string — Stripe's
    // exception text carries request ids and a partially-redacted key.
    console.error(`[create-billing-portal] stripe failed user=${user.id}: ${msg}`);
    return json(500, { error: "Could not open billing" });
  }
};

// Every response leaves through withCors so the allow-origin matches the
// caller instead of one hardcoded hostname. Wrapping here rather than at each
// `return` keeps it impossible to add a new early-return that forgets it.
Deno.serve((req: Request) => handler(req).then((res) => withCors(res, req)));
