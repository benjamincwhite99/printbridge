// FotosCraft — Supabase Edge Function: onboard a maker onto Stripe Connect
// Deploy: supabase functions deploy create-connect-onboarding
//
// PREREQUISITE, and it is a Dashboard action nothing here can do: Connect must
// be enabled on the platform account (Stripe → Connect → Get started) and the
// platform profile completed. Without it `accounts.create` fails with a plain
// Stripe error and the only symptom is a 500 from this file.
//
// WHY EXPRESS AND NOT STANDARD OR CUSTOM. Express gives Stripe the whole KYC
// surface — identity, bank details, tax forms, the payouts dashboard — none of
// which we then have to build, store, or be liable for. We never see a bank
// account number. Custom would mean owning all of that; Standard would give the
// maker a full Stripe account whose dashboard we cannot scope.
//
// THE ACCOUNT ID IS RESOLVED FROM THE TOKEN, NEVER FROM THE BODY. An
// `acct_…` accepted from a client here would let anyone open onboarding — and
// then a login link — for someone else's connected account. Same rule, and the
// same reason, as create-billing-portal's customer id.
//
// The URL this returns is a BEARER CREDENTIAL for that maker's onboarding
// session. It goes to the caller and nowhere else: never logged, never mailed.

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

// Both sides of the onboarding round trip come back to the host the maker
// started on — Supabase sessions live in localStorage and localStorage is
// per-origin, so returning them to the other hostname shows a signed-out page
// the moment they finish KYC. Same reasoning as create-billing-portal.
const payoutsUrl = (req: Request) => `${originFor(req)}/dashboard.html#payouts`;

// Countries where Stripe can pay out to an Express account AND that overlap the
// four maker_profiles.region buckets the marketplace actually serves. A country
// IS accepted from the client — unlike an account id it is not a credential,
// it is the maker declaring their own jurisdiction, and Stripe's KYC verifies
// it downstream. But it is validated against this closed list rather than
// passed through, because an unrecognised value is a Stripe error at account
// creation and a confusing one.
//
// Express accounts take `country` at CREATION and it cannot be changed
// afterwards — a maker who picks wrong needs the account deleting and redoing.
// Say so in the UI.
const PAYOUT_COUNTRIES = new Set([
  "US", "CA", "MX",
  "GB", "IE", "FR", "DE", "NL", "BE", "LU", "ES", "PT", "IT", "AT", "CH",
  "DK", "SE", "NO", "FI", "PL", "CZ", "SK", "HU", "SI", "HR", "RO",
  "BG", "GR", "EE", "LV", "LT",
  "AU", "NZ",
  "JP", "SG", "HK", "AE", "IL", "BR",
]);

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });
}

// Each call can create a real Stripe account object; cap it per user per
// minute. Same posture as the checkout functions.
// deno-lint-ignore no-explicit-any
async function underRateLimit(supa: any, userId: string): Promise<boolean> {
  const minute = new Date(Math.floor(Date.now() / 60000) * 60000).toISOString();
  const { error } = await supa
    .from("request_log")
    .insert({ user_id: userId, action: "create-connect-onboarding", minute });
  if (!error) return true;
  if (error.code === "23505") return false;
  console.error("[create-connect-onboarding] rate limit check failed:", error.message);
  return true; // fail open — never block on a logging outage
}

// Write Stripe's own view of the account into our mirror. Called on every
// onboarding hit as well as from the `account.updated` webhook, because a maker
// who finishes KYC and comes straight back should not see a stale "not set up
// yet" card while waiting for a webhook that may be seconds behind.
// deno-lint-ignore no-explicit-any
async function mirrorAccount(supa: any, userId: string, acct: Stripe.Account) {
  const { error } = await supa
    .from("maker_payout_accounts")
    .update({
      charges_enabled: !!acct.charges_enabled,
      payouts_enabled: !!acct.payouts_enabled,
      details_submitted: !!acct.details_submitted,
      disabled_reason: acct.requirements?.disabled_reason?.slice(0, 200) ?? null,
      updated_at: new Date().toISOString(),
    })
    .eq("user_id", userId);
  if (error) {
    // Not fatal: the link still works and the webhook will catch up. But it
    // must be loud, because a mirror that silently stops updating is a maker
    // who is onboarded and still cannot bid.
    console.error(`[create-connect-onboarding] mirror failed user=${userId}: ${error.message}`);
  }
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

  // The ONLY field read from the body, and only when creating a new account.
  let country = "US";
  try {
    const body = await req.json().catch(() => ({}));
    const c = typeof body?.country === "string" ? body.country.toUpperCase() : "";
    if (c && !PAYOUT_COUNTRIES.has(c)) {
      return json(400, { error: "We can't pay out to that country yet" });
    }
    if (c) country = c;
  } catch { /* no body is fine — default US */ }

  const { data: existing, error: lookupErr } = await supa
    .from("maker_payout_accounts")
    .select("stripe_account_id, payouts_enabled, details_submitted")
    .eq("user_id", user.id)
    .maybeSingle();

  if (lookupErr) {
    console.error(`[create-connect-onboarding] lookup failed user=${user.id}: ${lookupErr.message}`);
    return json(500, { error: "Could not start payout setup" });
  }

  let accountId = existing?.stripe_account_id as string | undefined;

  try {
    // ── First time through: create the connected account ─────────────────
    if (!accountId) {
      const acct = await stripe.accounts.create(
        {
          type: "express",
          country,
          email: user.email ?? undefined,
          capabilities: { transfers: { requested: true } },
          business_profile: {
            // Stripe shows this to the maker during onboarding and on their
            // statement descriptor. Keep it recognisable.
            product_description: "3D printing commissions fulfilled through FotosCraft",
          },
          metadata: { fc_user_id: user.id },
        },
        // A retry — a dropped response, a double-click — must not leave a
        // second orphaned connected account on the platform that nothing
        // references and that Stripe will keep asking us to complete.
        { idempotencyKey: `fc-connect-acct-${user.id}` }
      );
      accountId = acct.id;

      // Claim it BEFORE returning any link. If this insert fails we would
      // otherwise hand the maker an onboarding URL for an account we have no
      // record of, and the next call would create a second one.
      const { error: insErr } = await supa
        .from("maker_payout_accounts")
        .insert({
          user_id: user.id,
          stripe_account_id: acct.id,
          charges_enabled: !!acct.charges_enabled,
          payouts_enabled: !!acct.payouts_enabled,
          details_submitted: !!acct.details_submitted,
        });
      if (insErr) {
        console.error(
          `[create-connect-onboarding] ORPHANED ACCOUNT ${acct.id} for user=${user.id}: ` +
          `${insErr.message} — the Stripe account exists but is unreferenced`
        );
        return json(500, { error: "Could not start payout setup" });
      }
    } else {
      // Returning maker: refresh the mirror so the dashboard is right even if
      // the account.updated webhook has not landed yet.
      const acct = await stripe.accounts.retrieve(accountId);
      await mirrorAccount(supa, user.id, acct);

      // Already fully onboarded — send them to their Express dashboard to
      // change a bank account or read payout history, not back through KYC.
      if (acct.payouts_enabled && acct.details_submitted) {
        const login = await stripe.accounts.createLoginLink(accountId);
        console.log(`[create-connect-onboarding] login link for user=${user.id} acct=${accountId}`);
        return json(200, { url: login.url, kind: "dashboard" });
      }
    }

    // ── Onboarding (or resuming an incomplete one) ───────────────────────
    // Account links are single-use and short-lived by design, which is why
    // `refresh_url` exists: Stripe sends the maker back here when the link has
    // expired mid-flow, and the page simply asks for a new one.
    const link = await stripe.accountLinks.create({
      account: accountId,
      refresh_url: `${payoutsUrl(req)}&refresh=1`,
      return_url: payoutsUrl(req),
      type: "account_onboarding",
    });

    // Log the account, never the URL — the URL is the credential.
    console.log(`[create-connect-onboarding] onboarding link for user=${user.id} acct=${accountId}`);
    return json(200, { url: link.url, kind: "onboarding" });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    // Stripe's exception text carries request ids and, on an auth failure, a
    // partially-redacted key. It goes to the log; the caller gets a generic
    // string. The most likely cause is Connect not being enabled on the
    // platform account at all — see this file's header.
    console.error(`[create-connect-onboarding] stripe failed user=${user.id}: ${msg}`);
    return json(500, { error: "Could not start payout setup" });
  }
};

// Every response leaves through withCors so the allow-origin matches the
// caller instead of one hardcoded hostname.
Deno.serve((req: Request) => handler(req).then((res) => withCors(res, req)));
