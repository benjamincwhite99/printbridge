// FotosCraft — Stripe webhook handler
//
// Deploy:   supabase functions deploy stripe-webhook --no-verify-jwt
//
// THE FLAG IS NOT OPTIONAL. Stripe cannot send a Supabase JWT, so deploying
// without it makes the platform reject every delivery at the edge with
// UNAUTHORIZED_NO_AUTH_HEADER before this file runs — payments silently stop
// being recorded, and the Stripe dashboard shows 401s rather than anything
// pointing here. This comment used to omit it, and following it broke exactly
// that on 2026-08-03.
//
// It is safe because the signature check below IS the authentication: an
// unsigned or wrongly-signed request gets 400 and never touches the database.
// Verify after any deploy — a bad signature must come back 400 "Invalid
// signature", not 401:
//   curl -si -X POST .../functions/v1/stripe-webhook \
//     -H 'stripe-signature: t=1,v1=deadbeef' -d '{}' | head -1
// Register: Stripe Dashboard → Developers → Webhooks → Add endpoint
//           URL: https://upzezsbapkcdpaezrmox.supabase.co/functions/v1/stripe-webhook
//           Events: checkout.session.completed
//                   checkout.session.async_payment_succeeded
//                   charge.refunded
//                   charge.dispute.created
//                   invoice.paid
//                   customer.subscription.updated
//                   customer.subscription.deleted
//                   account.updated            (Connect, migration 034)
//
// account.updated goes on a SECOND endpoint created with connect=true (same
// URL, that one event), with its whsec_ in STRIPE_CONNECT_WEBHOOK_SECRET. On the
// platform endpoint it only ever reports the platform's own account. Test mode:
// created 2026-10-25. Live mode needs its own pair of endpoints.
//
// All eight, not just the first. Each of the other six is the sole trigger for
// a branch below, so an unsubscribed event does not fail — it makes that branch
// dead code that logs nothing and never errors. That is how the clawback path
// sat inert for four days after being deployed. The test-mode endpoint
// (we_1Tz3QPJyxvg6iKfnuW8EbFCr) was corrected on 2026-08-12; the LIVE endpoint
// is a separate object and must be created with the same seven.
//
// The last three arrived with maker subscriptions (migration 029) and each has
// a specific, silent failure if it is left unsubscribed:
//   * invoice.paid — the ONLY path that grants a monthly credit allowance.
//     Without it makers are billed every month and receive nothing, and the
//     symptom is a support ticket rather than an error anywhere.
//   * customer.subscription.updated — the only thing that notices a plan
//     change, a scheduled cancellation, or a card that started failing.
//     Without it maker_subscriptions.status sits at 'active' forever and the
//     only thing eventually revoking a cancelled maker's right to bid is
//     current_period_end lapsing (migration 029 §2, which exists precisely
//     because this event can be missed).
//   * customer.subscription.deleted — same, one billing period sooner.
// Secret:   supabase secrets set STRIPE_WEBHOOK_SECRET=whsec_...
//
// Subscription plans are priced in Stripe, not here. The three Price ids are
// read from the environment by create-subscription-checkout; this file maps
// them back to a plan name so a portal-side plan switch grants the right
// allowance (see PLAN_CREDITS / planFromPriceId below):
//   supabase secrets set STRIPE_PRICE_HOBBY=price_... \
//                        STRIPE_PRICE_SHOP=price_... \
//                        STRIPE_PRICE_STUDIO=price_...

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

const DOWNLOAD_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days for the maker to grab it

// jobs.file_url holds a storage path now; older rows hold a full public URL
// from when the bucket was public. Accept either.
function toStoragePath(pathOrUrl: string): string {
  const marker = "/storage/v1/object/public/job-files/";
  const i = pathOrUrl.indexOf(marker);
  return i === -1 ? pathOrUrl : decodeURIComponent(pathOrUrl.slice(i + marker.length));
}

// deno-lint-ignore no-explicit-any
async function signedUrl(supa: any, pathOrUrl: string | null): Promise<string | null> {
  if (!pathOrUrl) return null;
  const { data, error } = await supa.storage
    .from("job-files")
    .createSignedUrl(toStoragePath(pathOrUrl), DOWNLOAD_TTL_SECONDS);
  if (error) {
    console.error("[stripe-webhook] createSignedUrl failed:", error.message);
    return null;
  }
  return data?.signedUrl ?? null;
}

// ── Maker subscriptions ──────────────────────────────────────────────────────
//
// The allowance each plan grants per renewal. Duplicated from PLANS in
// create-subscription-checkout, deliberately and with the same reasoning as
// PLATFORM_FEE_RATE: edge functions share no build step, and a copied number
// that is documented beats a runtime fetch on the money path. Grep
// monthlyCredits before changing either.
//
// 'legacy' is a grandfathered maker (migration 029 §1): no Stripe subscription,
// no invoice, no allowance. It appears here only so a lookup on it returns 0
// rather than undefined.
const PLAN_CREDITS: Record<string, number> = {
  hobby: 10,
  shop: 28,
  studio: 85,
  legacy: 0,
};

// Price id → plan name, built from the same env vars create-subscription-checkout
// reads.
//
// This exists because subscription METADATA can be stale and the price cannot.
// The plan name is written into subscription_data.metadata at checkout and then
// never updated: if a maker switches hobby → studio in the billing portal,
// Stripe swaps the price on the subscription and leaves the metadata saying
// "hobby" forever. Granting from metadata alone would under-grant that maker
// every month for the life of the account, and the log would look correct.
//
// So: the price is consulted first and metadata is the fallback for when the
// env vars are unset or the price is one we do not recognise (a coupon-bearing
// custom price, a legacy price kept alive for early subscribers).
function planFromPriceId(priceId: string | null | undefined): string | null {
  if (!priceId) return null;
  const map: Record<string, string> = {
    [Deno.env.get("STRIPE_PRICE_HOBBY")?.trim() ?? ""]: "hobby",
    [Deno.env.get("STRIPE_PRICE_SHOP")?.trim() ?? ""]: "shop",
    [Deno.env.get("STRIPE_PRICE_STUDIO")?.trim() ?? ""]: "studio",
  };
  delete map[""]; // an unset secret must not become a plan every price matches
  return map[priceId] ?? null;
}

// Stripe moved these fields, and which shape arrives is decided by the
// ACCOUNT's API version, not by the pinned SDK — the same reason the shipping
// address is read from two places further down. Read both rather than assume.
//
//   invoice.subscription            → invoice.parent.subscription_details.subscription
//   subscription.current_period_end → subscription.items.data[].current_period_end
// deno-lint-ignore no-explicit-any
function invoiceSubscriptionId(inv: any): string | null {
  const direct = inv?.subscription;
  if (typeof direct === "string") return direct;
  if (direct?.id) return direct.id as string;
  const nested = inv?.parent?.subscription_details?.subscription;
  if (typeof nested === "string") return nested;
  if (nested?.id) return nested.id as string;
  return null;
}

// deno-lint-ignore no-explicit-any
function periodEndISO(sub: any): string | null {
  const secs = sub?.current_period_end ?? sub?.items?.data?.[0]?.current_period_end ?? null;
  return typeof secs === "number" ? new Date(secs * 1000).toISOString() : null;
}

// deno-lint-ignore no-explicit-any
function subPriceId(sub: any): string | null {
  const p = sub?.items?.data?.[0]?.price;
  return typeof p === "string" ? p : (p?.id ?? null);
}

// The plan a subscription is CURRENTLY on, price first and metadata second —
// see planFromPriceId for why that order. Returns null when neither answers,
// which callers must treat as "do not write", because plan is CHECK-constrained
// and a guess would either raise 23514 or record a lie about what was sold.
// deno-lint-ignore no-explicit-any
function planForSubscription(sub: any): string | null {
  const fromPrice = planFromPriceId(subPriceId(sub));
  if (fromPrice) return fromPrice;
  const fromMeta = (sub?.metadata ?? {}).plan as string | undefined;
  if (fromMeta && Object.prototype.hasOwnProperty.call(PLAN_CREDITS, fromMeta)) {
    // Not indexed straight into PLAN_CREDITS: metadata is a string bag and
    // `plan: "constructor"` would otherwise resolve to a truthy non-number,
    // exactly as it would in the checkout functions' plan maps.
    return fromMeta;
  }
  return null;
}

// Write the mirror. Every column the table has is written every time, which is
// what makes a supabase-js upsert (a whole-row replace, not a merge) safe here
// — unlike job_shipments below, where a replace would blank out fields another
// writer owns. maker_subscriptions has exactly one writer: this file.
//
// Returns an error string on failure so the caller decides the HTTP status;
// the two call sites want different answers.
// deno-lint-ignore no-explicit-any
async function mirrorSubscription(supa: any, row: {
  user_id: string; stripe_customer_id: string; stripe_subscription_id: string;
  plan: string; status: string; current_period_end: string | null;
  cancel_at_period_end: boolean; monthly_credits: number;
}): Promise<string | null> {
  // Status goes in VERBATIM, with no translation layer and no fallback. The
  // CHECK on maker_subscriptions.status accepts Stripe's full enum — all eight
  // of incomplete/incomplete_expired/trialing/active/past_due/canceled/unpaid/
  // paused (migration 029 §1) — so a 23514 here does not mean "a status we
  // forgot", it means Stripe has introduced a value the schema has never seen.
  //
  // An earlier draft caught 23514 and substituted a "safe" status. Do not
  // reintroduce that. It mapped `unpaid` → `past_due` on the reasoning that
  // both denied access, which was true when written and stopped being true in
  // the same revision that let past_due bid: the fallback would have taken a
  // subscription Stripe had GIVEN UP COLLECTING ON and rewritten it to one that
  // grants bidding rights. A rescue path whose correctness depends on a
  // predicate in another file, with nothing linking the two, is a silent
  // privilege grant waiting for that predicate to move.
  //
  // So: let it fail. The caller 500s, Stripe retries, the retries fail too, and
  // the event sits visibly undelivered in the dashboard until someone widens
  // the CHECK in a migration. That is the correct amount of noise for a schema
  // that no longer matches the payment processor.
  const { error } = await supa
    .from("maker_subscriptions")
    .upsert({ ...row, updated_at: new Date().toISOString() }, { onConflict: "user_id" });
  if (!error) return null;

  if (error.code === "23514") {
    console.error(
      `[stripe-webhook] maker_subscriptions CHECK rejected Stripe status "${row.status}" ` +
      `for user=${row.user_id}. Stripe is sending a status the schema does not know. ` +
      `WIDEN THE CHECK CONSTRAINT in a migration — this event will keep failing until you do.`
    );
  }
  return error.message;
}

// Accounts permitted to receive value from a TEST-MODE Stripe payment.
// Comma-separated emails, matched case-insensitively against the Supabase auth
// account. Empty/unset — the correct production state — denies every test-mode
// grant. This exists so pre-launch E2E does not require opening the door for
// everyone; see the gate in the handler for why it is not a global boolean.
const TEST_MODE_ALLOW_EMAILS = new Set(
  (Deno.env.get("TEST_MODE_ALLOW_EMAILS") ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
);

// The allowlist decision itself, once the owning account is known. Fails CLOSED
// on every uncertainty — an unresolvable owner, a missing email, a lookup error
// — because the only thing on the other side of a `true` here is real GPU spend
// against a payment that moved no money.
//
// Split out from testModeAllowedFor() so the subscription paths can reach it.
// `invoice.paid` carries NEITHER a userId nor a jobId in its own metadata: the
// account lives on the SUBSCRIPTION's metadata, which the invoice branch has
// already had to fetch in order to know whose credits to grant and how many.
// Passing that userId in here reuses the fetch instead of doing it twice, and
// keeps one definition of "is this account allowed to be paid in test mode".
//
// Before this split the subscription flow could not be tested at all: the gate
// resolved nothing from an invoice, returned false, and every test-mode renewal
// was refused — failing closed, correctly, but with no way to open the door for
// the owner's own account.
async function testModeAllowedForUser(userId: string | undefined): Promise<boolean> {
  if (TEST_MODE_ALLOW_EMAILS.size === 0) return false;
  if (!userId) return false;

  const supa = createClient(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
  );
  const { data, error } = await supa.auth.admin.getUserById(userId);
  if (error) {
    console.error(`[stripe-webhook] test-mode allowlist lookup failed for ${userId}:`, error.message);
    return false;
  }
  const email = data?.user?.email?.toLowerCase();
  return !!email && TEST_MODE_ALLOW_EMAILS.has(email);
}

// Resolve the session's owning Supabase account and decide whether it may be
// paid in test mode.
async function testModeAllowedFor(session: Stripe.Checkout.Session): Promise<boolean> {
  if (TEST_MODE_ALLOW_EMAILS.size === 0) return false;

  const md = (session.metadata ?? {}) as { userId?: string; jobId?: string };
  const supa = createClient(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
  );

  // Credit purchases and subscription checkouts carry the buyer directly.
  // Commission payments carry only the job, so the account is its owner — the
  // buyer, which is who is being handed value (a maker hired, a signed
  // print-file link mailed out).
  let userId = md.userId;
  if (!userId && md.jobId) {
    const { data: job } = await supa
      .from("jobs").select("owner_id").eq("id", md.jobId).single();
    userId = (job?.owner_id as string | undefined) ?? undefined;
  }
  if (!userId) return false;

  return await testModeAllowedForUser(userId);
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });

  // 1. Verify Stripe signature — this is the only auth needed
  const sig = req.headers.get("stripe-signature") ?? "";
  const webhookSecret = Deno.env.get("STRIPE_WEBHOOK_SECRET") ?? "";
  const body = await req.text();

  // An unset secret used to be indistinguishable from an attack: `?? ""` made
  // constructEventAsync reject every delivery as unsigned, so a total outage —
  // no secret, no payments ever recorded — presented as the same 400 "Invalid
  // signature" that a forged request gets. Nothing in the product looks wrong
  // and the endpoint even appears to be defending itself correctly.
  //
  // 503 rather than 400 so Stripe treats it as retryable and the deliveries
  // queue up visibly instead of being discarded, and so verify-security.sh #31
  // can tell "configured and gating" apart from "gating because it has nothing
  // to gate with". Same shape as video-worker-proxy's not-configured branch.
  if (!webhookSecret) {
    console.error("[stripe-webhook] STRIPE_WEBHOOK_SECRET is not set — every delivery is being rejected as unsigned and no payment can be recorded");
    return new Response("Webhook secret not configured", { status: 503 });
  }

  // account.updated for a maker's Express account is a CONNECTED-account event,
  // and Stripe delivers those only to an endpoint created with connect=true —
  // subscribing it on the platform endpoint above is accepted and never fires.
  // That Connect endpoint is a separate object with its own whsec_, so both
  // secrets are tried. Optional: unset just means no Connect endpoint yet.
  const connectSecret = Deno.env.get("STRIPE_CONNECT_WEBHOOK_SECRET") ?? "";
  let event: Stripe.Event;
  try {
    event = await stripe.webhooks.constructEventAsync(body, sig, webhookSecret);
  } catch (err) {
    try {
      if (!connectSecret) throw err;
      event = await stripe.webhooks.constructEventAsync(body, sig, connectSecret);
    } catch (err2) {
      console.error("[stripe-webhook] Signature verification failed:", err2);
      return new Response("Invalid signature", { status: 400 });
    }
  }

  // Money going backwards. Handled before the `completed` gate below, which
  // previously 200'd every other event type — so a refund or a chargeback was
  // silently a no-op and the credits it paid for stayed spendable.
  //
  // Both event types are handled because they are not the same thing: a
  // `charge.refunded` is us (or Stripe) returning the money, a
  // `charge.dispute.created` is the cardholder taking it. Either way the credits
  // were not paid for. The RPC is idempotent per session, so a charge that
  // fires both only claws back once.
  //
  // NOTE: these must also be subscribed on the endpoint (see the header), or
  // they are never delivered and this branch is unreachable — silently, since
  // an event that does not arrive cannot log. Subscribed on the test-mode
  // endpoint as of 2026-08-12; still to do on the live endpoint when it exists.
  // ── Connected account state (migration 034) ───────────────────────────
  //
  // Stripe is the source of truth for whether a maker can be paid; this table
  // is only a MIRROR, exactly like maker_subscriptions. Onboarding writes it
  // once optimistically so the maker is not staring at a stale card, and this
  // is what keeps it right afterwards — KYC review finishing hours later, a
  // bank account failing verification, a document expiring and payouts being
  // switched back off. Without this branch a maker who was verified last month
  // and restricted yesterday would still pass the bid gate.
  //
  // Matched on the Stripe account id, never on anything client-supplied. The
  // account object arrives from a signature-verified Stripe event.
  if (event.type === "account.updated") {
    const acct = event.data.object as Stripe.Account;
    const supaAcct = createClient(
      Deno.env.get("SUPABASE_URL") ?? "",
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? ""
    );
    const { data: rows, error } = await supaAcct
      .from("maker_payout_accounts")
      .update({
        charges_enabled: !!acct.charges_enabled,
        payouts_enabled: !!acct.payouts_enabled,
        details_submitted: !!acct.details_submitted,
        disabled_reason: acct.requirements?.disabled_reason?.slice(0, 200) ?? null,
        updated_at: new Date().toISOString(),
      })
      .eq("stripe_account_id", acct.id)
      .select("user_id");

    if (error) {
      console.error(`[stripe-webhook] account.updated mirror failed acct=${acct.id}: ${error.message}`);
      return new Response("DB error", { status: 500 }); // 5xx -> Stripe retries
    }
    // Zero rows is not an error and must not 500 into a retry loop: the
    // platform's own account, or a connected account created outside this
    // system, will emit these too and we simply do not track them.
    if (!rows?.length) {
      console.log(`[stripe-webhook] account.updated for untracked acct=${acct.id} — ignored`);
      return new Response("ok", { status: 200 });
    }
    console.log(
      `[stripe-webhook] account.updated acct=${acct.id} payouts=${!!acct.payouts_enabled} ` +
      `charges=${!!acct.charges_enabled} submitted=${!!acct.details_submitted}`
    );
    return new Response("ok", { status: 200 });
  }

  if (event.type === "charge.refunded" || event.type === "charge.dispute.created") {
    const charge = event.data.object as Stripe.Charge;
    const pi = typeof charge.payment_intent === "string" ? charge.payment_intent : null;
    // A subscription renewal charge belongs to an INVOICE and may carry no
    // PaymentIntent we can walk (older API versions omit it on some flows), so
    // this can no longer bail on `!pi` alone — see the invoice fallback below.
    const chargeInvoice = typeof charge.invoice === "string"
      ? charge.invoice
      // deno-lint-ignore no-explicit-any
      : ((charge.invoice as any)?.id as string | undefined) ?? null;

    const supaRev = createClient(
      Deno.env.get("SUPABASE_URL") ?? "",
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
    );
    // The ledger keys on the checkout session, but a dispute arrives keyed on
    // the charge — walk back through the PaymentIntent to find it.
    //
    // Keep the SESSION, not just its id: for a subscription the session is the
    // only object in this walk that still names the invoice. See below.
    let sid: string | null = null;
    let sessionInvoice: string | null = null;
    if (pi) {
      const sessions = await stripe.checkout.sessions.list({ payment_intent: pi, limit: 1 });
      const session = sessions.data[0];
      sid = session?.id ?? null;
      sessionInvoice = typeof session?.invoice === "string"
        ? session.invoice
        // deno-lint-ignore no-explicit-any
        : ((session?.invoice as any)?.id as string | undefined) ?? null;
    }

    // ── Commission escrow: a refunded/disputed commission must not pay out ──
    //
    // This is separate from the credit clawback below and resolves first,
    // because a commission checkout session is never also a credit purchase —
    // if a job matches this session, the rest of this branch has nothing to do.
    //
    // Three cases, and only one of them involves Stripe:
    //   held / failed  — the money never left the platform. Marking it reversed
    //                    is the whole of the work, and it also takes the row out
    //                    of the auto-release sweep, which would otherwise pay
    //                    the maker for a job the buyer just got refunded for.
    //                    THAT is the bug this branch exists to prevent.
    //   released       — the maker already has it. Reverse the transfer.
    //   releasing      — a release is in flight right now. Do NOT guess: a
    //                    reversal racing a transfer can double-reverse or
    //                    reverse nothing. Leave it for a human, loudly.
    if (sid) {
      const { data: escrowJob } = await supaRev
        .from("jobs")
        .select("id, payout_status, payout_id")
        .eq("stripe_session_id", sid)
        .maybeSingle();

      if (escrowJob) {
        const st = escrowJob.payout_status as string | null;

        if (st === "releasing") {
          console.error(
            `[stripe-webhook] REFUND DURING RELEASE job=${escrowJob.id} session=${sid} — ` +
            `a transfer is in flight; reverse it by hand and set payout_status. NOT auto-reversed.`
          );
          return new Response("ok", { status: 200 });
        }

        if (st === "released" && escrowJob.payout_id) {
          try {
            // Idempotent on the job: a redelivered refund event returns the
            // same reversal rather than clawing back twice.
            await stripe.transfers.createReversal(
              escrowJob.payout_id as string,
              { metadata: { fc_job_id: escrowJob.id, fc_reason: event.type } },
              { idempotencyKey: `fc-payout-reverse-${escrowJob.id}` },
            );
          } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            console.error(
              `[stripe-webhook] TRANSFER REVERSAL FAILED job=${escrowJob.id} ` +
              `transfer=${escrowJob.payout_id}: ${msg} — the maker keeps funds for a refunded job`
            );
            return new Response("Reversal failed", { status: 500 }); // 5xx -> Stripe retries
          }
        }

        const { error: revErr } = await supaRev
          .from("jobs")
          .update({ payout_status: "reversed", updated_at: new Date().toISOString() })
          .eq("id", escrowJob.id);
        if (revErr) {
          console.error(`[stripe-webhook] could not mark job=${escrowJob.id} reversed: ${revErr.message}`);
          return new Response("DB error", { status: 500 });
        }
        console.log(
          `[stripe-webhook] escrow reversed job=${escrowJob.id} from=${st ?? "null"} event=${event.type}`
        );
        return new Response("ok", { status: 200 });
      }
    }

    // ── The 2026-08-18 hole ───────────────────────────────────────────────────
    //
    // The paragraph below used to reason: "a one-off Checkout charge has an
    // invoice of null and a subscription charge has no session, so exactly one
    // of the two resolves." On api_version 2026-05-27.dahlia BOTH halves of
    // that are false for a subscription's first charge:
    //
    //   charge.invoice            = null      (no longer set on this flow)
    //   sessions.list({ payment_intent }) → the subscription's OWN session
    //
    // So the one id that resolved was the SESSION id, and the allowance row is
    // keyed on the INVOICE id. revoke_generation_credits was handed `cs_…`,
    // matched nothing, returned NULL, and logged a line that reads like a
    // success. Confirmed live: a refunded $19 hobby charge left all 10 granted
    // credits spendable. Migration 029 §5 was dead code after all.
    //
    // Two links are added, because they cover different charges:
    //   * session.invoice — the first charge of a subscription. Free; the
    //     session is already fetched above.
    //   * /v1/invoice_payments — a RENEWAL has no Checkout Session at all, so
    //     nothing above resolves and `refs` came out empty. This is the only
    //     charge → invoice link left for that case on this API version.
    //
    // Renewals are the worse half: month two onward is pure renewal, so the
    // clawback would have been permanently dead there while looking healthy.
    if (pi && !chargeInvoice && !sessionInvoice) {
      const viaPayments = await invoiceIdForPaymentIntent(pi);
      if (viaPayments) sessionInvoice = viaPayments;
    }

    // Subscription allowances are keyed on the INVOICE id, not a checkout
    // session: a renewal has no session at all, only an invoice, so the
    // charge → payment_intent → session walk above finds nothing and this
    // branch used to log "no checkout session" and return 200 with the granted
    // credits left spendable. That reopened the exact loop the clawback closed,
    // one month at a time — subscribe, take the allowance, burn it on GPU time,
    // dispute the renewal.
    //
    // Migration 029 §4 puts the invoice id in the same credit_ledger column the
    // session id uses, precisely so ONE lookup serves both, and §5 widened
    // revoke_generation_credits to `reason in ('purchase','grant')` to match.
    // Passing the invoice id here is the half of that change that lives in the
    // webhook; without it §5 is dead code. The two id namespaces are disjoint
    // (`cs_…` vs `in_…`), so there is no ambiguity about what the RPC is being
    // handed.
    //
    // BOTH ids are tried, not the first one that exists. In practice a
    // one-off Checkout charge has an invoice of null and a subscription charge
    // has no session, so exactly one of the two resolves — but "in practice"
    // is doing a lot of work in that sentence (turning on invoice_creation for
    // receipts would give a pack purchase both), and guessing wrong means a
    // disputed charge whose credits are never taken back, silently.
    //
    // Trying both is free of consequence: revoke_generation_credits returns
    // NULL and writes nothing when an id matches no credit movement, and it is
    // idempotent per id, so the extra call on a commission refund is a no-op.
    // Deduped: chargeInvoice and sessionInvoice are the same id whenever both
    // resolve, and handing the RPC the same id twice would be a wasted call.
    const refs = [...new Set(
      [sid, chargeInvoice, sessionInvoice].filter(Boolean) as string[],
    )];
    if (refs.length === 0) {
      console.warn(`[stripe-webhook] ${event.type}: no checkout session or invoice for charge ${charge.id}`);
      return new Response("ok", { status: 200 });
    }

    for (const ref of refs) {
      const { data: balance, error: revErr } = await supaRev.rpc(
        "revoke_generation_credits", { p_stripe_session_id: ref });
      if (revErr) {
        // 5xx so Stripe retries: leaving credits granted against reversed money
        // is the failure worth being loud about. Retrying re-runs both lookups,
        // which is safe for the same reason trying both is.
        console.error(`[stripe-webhook] CLAWBACK FAILED ref=${ref} (${event.type}):`, revErr.message);
        return new Response("DB error", { status: 500 });
      }
      // NULL is the RPC's "no credit movement was ever recorded for this id" —
      // a commission refund (which grants no credits), or the id that was not
      // the one this charge's credits were keyed on. Not an error, and still
      // logged: this line is the record that a reversal was seen and understood.
      console.warn(`[stripe-webhook] ${event.type} ref=${ref} — credits revoked, balance=${balance}`);
    }
    return new Response("ok", { status: 200 });
  }

  // ── Subscription renewals: the monthly credit allowance ────────────────────
  //
  // THE ONLY PATH THAT GRANTS ALLOWANCE CREDITS. The first month's grant comes
  // from here too, not from checkout.session.completed — Stripe fires
  // invoice.paid for the initial subscription invoice as well as every renewal,
  // so routing both through one branch means one grant path, one idempotency
  // key, and no possibility of the first month being granted twice by two
  // handlers that each think they own it.
  //
  // Idempotency is the database's, not this function's: grant_subscription_credits
  // claims a credit_ledger row keyed on the INVOICE id (uq_credit_ledger_grant,
  // migration 029 §3) before moving the balance, so a redelivery — and Stripe
  // redelivers on any non-2xx, any timeout, and any manual replay — returns the
  // unchanged balance and mints nothing.
  if (event.type === "invoice.paid") {
    // deno-lint-ignore no-explicit-any
    const invoice = event.data.object as any;

    // Only creation and renewal carry a new period's allowance.
    //
    // 'subscription_update' is the proration invoice Stripe raises when a
    // maker switches plan in the billing portal, and granting on it is a credit
    // mint: hobby → studio → hobby costs a few dollars of proration and would
    // hand out two full allowances on the way. 'manual' is an invoice someone
    // raised by hand in the dashboard and has no plan behind it at all.
    //
    // Written as an allowlist rather than a `!== 'subscription_update'` denial
    // so a billing_reason Stripe adds later defaults to granting nothing.
    const reason = (invoice.billing_reason ?? null) as string | null;
    if (reason !== "subscription_create" && reason !== "subscription_cycle") {
      console.log(`[stripe-webhook] invoice.paid ${invoice.id} billing_reason=${reason} — no allowance`);
      return new Response("ok", { status: 200 });
    }

    const subId = invoiceSubscriptionId(invoice);
    if (!subId) {
      // A one-off invoice with no subscription. Nothing to grant.
      console.log(`[stripe-webhook] invoice.paid ${invoice.id} has no subscription — ignoring`);
      return new Response("ok", { status: 200 });
    }

    // Fetch the subscription rather than trusting what the invoice inlines.
    // Two reasons: the invoice's copy of subscription metadata moved between
    // API versions (invoice.subscription_details vs invoice.parent.…), and the
    // PRICE on the subscription is the only current statement of which plan is
    // being paid for — metadata written at checkout goes stale the moment a
    // maker switches plan in the portal (see planFromPriceId).
    // deno-lint-ignore no-explicit-any
    let sub: any;
    try {
      sub = await stripe.subscriptions.retrieve(subId);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      // 5xx: a transient Stripe read must not cost a paying maker their month.
      console.error(`[stripe-webhook] invoice.paid ${invoice.id}: could not retrieve ${subId}: ${msg}`);
      return new Response("Stripe error", { status: 500 });
    }

    const userId = (sub.metadata ?? {}).userId as string | undefined;
    if (!userId) {
      // Nothing to retry: metadata is fixed at checkout by
      // create-subscription-checkout and will not appear on a later delivery.
      // This means a subscription created outside that function — by hand in
      // the dashboard, or by an import — and it needs a human, exactly like the
      // DUPLICATE PAYMENT line further down. 200 so it is said once loudly
      // rather than every few hours for three days.
      console.error(
        `[stripe-webhook] invoice.paid ${invoice.id} sub=${subId}: no userId in subscription ` +
        `metadata — MANUAL GRANT REQUIRED, nobody was credited.`
      );
      return new Response("ok", { status: 200 });
    }

    // Test mode grants real GPU time against money that never moved. Same gate,
    // same allowlist, same default-deny as the checkout path — reached through
    // testModeAllowedForUser because an invoice has no session metadata to
    // resolve an account from, only the subscription's.
    if (!event.livemode) {
      if (!(await testModeAllowedForUser(userId))) {
        console.warn(
          `[stripe-webhook] REFUSING test-mode invoice ${invoice.id} (sub=${subId}, user=${userId}) — ` +
          `no allowance granted. Add the account to TEST_MODE_ALLOW_EMAILS to allow.`
        );
        return new Response("ok", { status: 200 });
      }
      console.warn(`[stripe-webhook] test-mode invoice ${invoice.id} ALLOWED for an allowlisted test account`);
    }

    const plan = planForSubscription(sub);
    if (!plan) {
      // Neither the price nor the metadata named a plan we know. The likely
      // cause is STRIPE_PRICE_* being unset in this environment, which is
      // fixable — so 5xx and let Stripe's retries carry the grant once the
      // secret is set. The grant is idempotent on the invoice id, so a late
      // success is a correct success.
      console.error(
        `[stripe-webhook] invoice.paid ${invoice.id} sub=${subId}: cannot resolve a plan ` +
        `(price=${subPriceId(sub)}, metadata.plan=${(sub.metadata ?? {}).plan ?? "none"}). ` +
        `Set STRIPE_PRICE_HOBBY/SHOP/STUDIO for this mode. Retrying.`
      );
      return new Response("Plan unresolved", { status: 500 });
    }

    const quantity = PLAN_CREDITS[plan] ?? 0;
    if (quantity < 1) {
      // plan = 'legacy' (allowance 0) should never reach an invoice — legacy
      // makers have no Stripe subscription at all. Log rather than call the RPC,
      // which rejects a quantity below 1 by design.
      console.warn(`[stripe-webhook] invoice.paid ${invoice.id}: plan=${plan} grants no credits — skipping`);
      return new Response("ok", { status: 200 });
    }

    const supaSub = createClient(
      Deno.env.get("SUPABASE_URL") ?? "",
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
    );
    const { data: balance, error: grantErr } = await supaSub.rpc("grant_subscription_credits", {
      p_user_id: userId,
      p_quantity: quantity,
      p_stripe_invoice_id: invoice.id,
    });
    if (grantErr) {
      // 5xx so Stripe retries. A maker who was billed for the month and
      // received no allowance is the worst outcome available here, and it is
      // fully recoverable by replay because the grant is idempotent on the
      // invoice id. Identical reasoning to the credit-purchase branch below.
      console.error(
        `[stripe-webhook] ALLOWANCE GRANT FAILED — maker billed, balance not moved: ` +
        `invoice=${invoice.id} user=${userId} plan=${plan} qty=${quantity}: ${grantErr.message}`
      );
      return new Response("DB error", { status: 500 });
    }
    console.log(
      `[stripe-webhook] granted ${quantity} allowance credit(s) to ${userId} ` +
      `plan=${plan} invoice=${invoice.id} reason=${reason} balance=${balance}`
    );
    return new Response("ok", { status: 200 });
  }

  /**
 * The invoice a PaymentIntent paid, for charges that have no other link to one.
 *
 * stripe@16.12.0 has neither `rawRequest` nor an `invoicePayments` resource, so
 * this is a direct REST call rather than an SDK method — checked, not assumed:
 * both are `undefined` on that version. Bumping the SDK to reach them would
 * change every other Stripe call in this file, which is not a thing to do
 * inside a clawback fix.
 *
 * Returns null on any failure rather than throwing: the caller still has the
 * other ids to try, and a lookup outage must not turn into a 500 that makes
 * Stripe retry a refund we may already have processed.
 */
async function invoiceIdForPaymentIntent(pi: string): Promise<string | null> {
  const key = Deno.env.get("STRIPE_SECRET_KEY") ?? "";
  const qs = new URLSearchParams({
    "payment[type]": "payment_intent",
    "payment[payment_intent]": pi,
    limit: "1",
  });
  try {
    const res = await fetch(`https://api.stripe.com/v1/invoice_payments?${qs}`, {
      headers: { Authorization: `Bearer ${key}` },
    });
    if (!res.ok) {
      console.error(
        `[stripe-webhook] invoice_payments lookup for ${pi} returned HTTP ${res.status} — ` +
        `cannot resolve an invoice for this charge`,
      );
      return null;
    }
    const body = await res.json();
    const inv = body?.data?.[0]?.invoice;
    return typeof inv === "string" ? inv : (inv?.id as string | undefined) ?? null;
  } catch (err) {
    console.error(
      `[stripe-webhook] invoice_payments lookup for ${pi} threw: ` +
      `${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

// ── Subscription state mirror ──────────────────────────────────────────────
  //
  // maker_subscriptions is a MIRROR of Stripe (migration 029 §1) and these two
  // events are how it stays one. Everything the bid gate reads — status, the
  // paid-up period, the plan — is written here and nowhere else, and the maker
  // has no way to write it themselves: the table has no insert/update/delete
  // policy and the privileges are revoked outright.
  //
  // Not subscribing to `customer.subscription.created`: the checkout branch
  // below already writes the row from the session that created it, with the
  // customer id that only the session carries conveniently, and `created` and
  // `completed` race. Anything `created` would have told us arrives again on
  // the first `updated`.
  if (event.type === "customer.subscription.updated" ||
      event.type === "customer.subscription.deleted") {
    // deno-lint-ignore no-explicit-any
    const sub = event.data.object as any;
    const userId = (sub.metadata ?? {}).userId as string | undefined;
    if (!userId) {
      console.warn(`[stripe-webhook] ${event.type} ${sub.id}: no userId in metadata — cannot mirror`);
      return new Response("ok", { status: 200 });
    }

    // Test mode again, for a subtler reason than the credit paths: this row is
    // what grants the RIGHT TO BID. A test-mode subscription started with
    // 4242 4242 4242 4242 against the live site would otherwise write an
    // 'active' row and unlock bidding for free. Failing closed costs nothing
    // here — a refused test-mode account never had a row created either, so
    // there is no state left stale by declining to update it.
    if (!event.livemode && !(await testModeAllowedForUser(userId))) {
      console.warn(`[stripe-webhook] REFUSING test-mode ${event.type} ${sub.id} for user=${userId}`);
      return new Response("ok", { status: 200 });
    }

    const plan = planForSubscription(sub);
    if (!plan) {
      // plan is CHECK-constrained and there is no safe guess: writing the wrong
      // one silently changes next month's allowance. Leave the row alone and
      // say so — the status is stale but current_period_end still expires it.
      console.error(
        `[stripe-webhook] ${event.type} ${sub.id}: cannot resolve a plan ` +
        `(price=${subPriceId(sub)}, metadata.plan=${(sub.metadata ?? {}).plan ?? "none"}) — ` +
        `mirror NOT updated. Set STRIPE_PRICE_HOBBY/SHOP/STUDIO for this mode.`
      );
      return new Response("ok", { status: 200 });
    }

    const customerId = typeof sub.customer === "string" ? sub.customer : (sub.customer?.id ?? null);
    if (!customerId) {
      console.error(`[stripe-webhook] ${event.type} ${sub.id}: no customer id — mirror NOT updated`);
      return new Response("ok", { status: 200 });
    }

    const supaSub = createClient(
      Deno.env.get("SUPABASE_URL") ?? "",
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
    );

    // Guard against a STALE subscription overwriting a live one. The row is
    // keyed on user_id and holds exactly one subscription; if this event is for
    // a different subscription than the one on file, it is either an older
    // object being tidied up (a cancel arriving after the maker resubscribed —
    // which would otherwise write status 'canceled' over an active row and cut
    // off a paying maker) or a second subscription that should not exist.
    //
    // Rule: a different subscription may only take the row if it is itself
    // active or trialing. A dead one announcing its death is logged and
    // dropped.
    const { data: current } = await supaSub
      .from("maker_subscriptions")
      .select("stripe_subscription_id")
      .eq("user_id", userId)
      .maybeSingle();
    const incomingIsLive = sub.status === "active" || sub.status === "trialing";
    if (current?.stripe_subscription_id &&
        current.stripe_subscription_id !== sub.id &&
        !incomingIsLive) {
      console.warn(
        `[stripe-webhook] ${event.type} ${sub.id} (status=${sub.status}) is not the subscription ` +
        `on file for user=${userId} (${current.stripe_subscription_id}) — ignoring, ` +
        `refusing to overwrite the live row with a stale one`
      );
      return new Response("ok", { status: 200 });
    }

    // Status is stored VERBATIM. Translating Stripe's vocabulary into our own
    // would defeat the point of mirroring it, and every consumer already reads
    // it through has_active_maker_sub(), which is the single place that decides
    // what a status MEANS. See mirrorSubscription for why there is no fallback
    // when the CHECK refuses a value.
    // `deleted` always arrives as status 'canceled'; the coalesce is belt and
    // braces so the column can never end up NOT NULL-violating.
    const mirrorErr = await mirrorSubscription(supaSub, {
      user_id: userId,
      stripe_customer_id: customerId,
      stripe_subscription_id: sub.id,
      plan,
      status: (sub.status as string | undefined) ??
        (event.type === "customer.subscription.deleted" ? "canceled" : "incomplete"),
      current_period_end: periodEndISO(sub),
      cancel_at_period_end: !!sub.cancel_at_period_end,
      monthly_credits: PLAN_CREDITS[plan] ?? 0,
    });
    if (mirrorErr) {
      // 5xx so Stripe retries. A mirror that missed a cancellation lets a
      // non-paying maker bid until current_period_end lapses; a mirror that
      // missed a renewal locks a paying one out. Both are worth a retry.
      console.error(`[stripe-webhook] MIRROR FAILED ${event.type} ${sub.id} user=${userId}: ${mirrorErr}`);
      return new Response("DB error", { status: 500 });
    }
    console.log(
      `[stripe-webhook] ${event.type} ${sub.id} user=${userId} plan=${plan} ` +
      `status=${sub.status} period_end=${periodEndISO(sub)} cancel_at_period_end=${!!sub.cancel_at_period_end}`
    );
    return new Response("ok", { status: 200 });
  }

  // Only process completed payments. `async_payment_succeeded` rides along
  // because a session that completes unpaid (delayed capture, some 3DS flows)
  // fires that later instead — without it the customer is charged and never
  // granted. The grant is idempotent on the session id, so a session that emits
  // both events still grants exactly once.
  if (event.type !== "checkout.session.completed" &&
      event.type !== "checkout.session.async_payment_succeeded") {
    return new Response("ok", { status: 200 });
  }

  const session = event.data.object as Stripe.Checkout.Session;

  // `completed` is not `paid` — async payment methods fire this event while
  // the funds are still pending. Only "paid" hands the job over.
  //
  // Note for whoever adds a free trial to a plan: a trialing subscription
  // completes checkout with payment_status "no_payment_required" and stops
  // here, so the mirror row would not be written from the session. It
  // self-heals on the first customer.subscription.updated, which carries the
  // same metadata — but the row will not exist for the few seconds in between,
  // and the bid gate reads it. No plan has a trial today.
  if (session.payment_status !== "paid") {
    console.log(`[stripe-webhook] session ${session.id} completed but unpaid (${session.payment_status})`);
    return new Response("ok", { status: 200 });
  }

  // `paid` in test mode is not paid. A test-mode session reaches this line with
  // payment_status "paid" after a `4242 4242 4242 4242` that moved no money —
  // and everything below hands out real value: a credit is ~$1.20 of Modal GPU
  // time that cannot be clawed back, and a commission marks a job hired and
  // emails a maker a signed link to the print file.
  //
  // Test mode being on is deliberate pre-launch, and that was harmless while a
  // fake payment only marked a fake job paid. It stopped being harmless when
  // credits started buying GPU time: the "Buy model credits" button on
  // create.html is live on www.fotoscraft.com, so until this gate existed any
  // signed-up visitor could mint credits with a test card and spend real money.
  //
  // Default-deny, with a per-ACCOUNT exception rather than a global switch.
  //
  // The first version of this gate was one env var, STRIPE_ALLOW_TEST_MODE=1,
  // flipped on to test and off afterwards. That is the wrong shape: while it is
  // on the hole is open to everyone, and the step that closes it is a thing a
  // human has to remember. A toggle that is dangerous when left on will
  // eventually be left on.
  //
  // So instead: test-mode payments grant value only for accounts named in
  // TEST_MODE_ALLOW_EMAILS (comma-separated). The owner's own account tests
  // forever with nothing to toggle, and every other account — including any
  // visitor who finds the "Buy model credits" button on the live site — gets
  // nothing from a `4242 4242 4242 4242`.
  //
  // Matched on the SUPABASE account email, not `customer_details.email`: the
  // latter is typed into Stripe's form by whoever is paying and is not proof of
  // identity. `metadata.userId` is written server-side from the caller's own
  // verified session, so resolving that id to an email is the authoritative
  // check. Unset (the production default) means no test-mode grant, ever.
  if (!event.livemode) {
    const allowed = await testModeAllowedFor(session);
    if (!allowed) {
      console.warn(`[stripe-webhook] REFUSING test-mode session ${session.id} ` +
                   `(kind=${(session.metadata ?? {}).kind ?? "commission"}) — ` +
                   `no value granted. Add the account to TEST_MODE_ALLOW_EMAILS to allow.`);
      // 200, not 4xx: the event is validly signed and Stripe retrying cannot
      // change the decision.
      return new Response("ok", { status: 200 });
    }
    console.warn(`[stripe-webhook] test-mode session ${session.id} ALLOWED ` +
                 `for an allowlisted test account — granting sandbox value`);
  }

  const metadata = (session.metadata ?? {}) as {
    jobId?: string; bidId?: string;
    kind?: string; userId?: string; quantity?: string;
    plan?: string;
  };

  const supa = createClient(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? ""
  );

  // ── Generation credits ─────────────────────────────────────────────────────
  // A different product from a commission: no job, no bid, no maker, no
  // shipping. Handled here and returned, before any of the commission logic
  // below reads jobId.
  //
  // Idempotency is the database's job, not this function's. Stripe redelivers,
  // and grant_generation_credits claims a ledger row keyed on
  // stripe_session_id *before* moving the balance — a redelivery loses that
  // race with itself and returns the existing balance unchanged. That is
  // deliberately NOT the processed_stripe_events row used below: that one is
  // keyed on the event id, and Stripe can emit two event ids for one session.
  // Money must be keyed on the session.
  if (metadata.kind === "credits") {
    const quantity = Number(metadata.quantity);
    if (!metadata.userId || !Number.isInteger(quantity) || quantity < 1) {
      console.error("[stripe-webhook] bad credit metadata on session:", session.id, metadata);
      return new Response("Missing metadata", { status: 400 });
    }
    const { data: balance, error: creditErr } = await supa.rpc("grant_generation_credits", {
      p_user_id: metadata.userId,
      p_quantity: quantity,
      p_stripe_session_id: session.id,
    });
    if (creditErr) {
      // 5xx so Stripe retries. A customer who paid and did not get the credit
      // is the worst outcome available here, and it is fully recoverable by
      // replay because the grant is idempotent on the session id.
      console.error("[stripe-webhook] CREDIT GRANT FAILED — customer paid, balance not moved:",
                    session.id, metadata.userId, creditErr.message);
      return new Response("DB error", { status: 500 });
    }
    console.log(`[stripe-webhook] granted ${quantity} credit(s) to ${metadata.userId} ` +
                `session=${session.id} balance=${balance}`);
    return new Response("ok", { status: 200 });
  }

  // ── Maker subscription started ─────────────────────────────────────────────
  // Third product on this endpoint, and like the credits branch it is handled
  // and returned here, before any of the commission logic below reads jobId.
  //
  // THIS BRANCH GRANTS NO CREDITS, ON PURPOSE. The initial subscription invoice
  // fires `invoice.paid` moments after this event, and that branch grants the
  // first month exactly as it grants every later one. Granting here as well
  // would be a second path to the same money with a different idempotency key
  // (session id vs invoice id) — two keys means the database cannot tell the
  // two grants apart and the first month is handed out twice. One grant path.
  // What this branch owns is the MIRROR row: the customer id (which only the
  // session carries at this point) and the initial billing state.
  if (metadata.kind === "subscription") {
    // deno-lint-ignore no-explicit-any
    const anySess = session as any;
    const customerId = typeof anySess.customer === "string"
      ? anySess.customer : (anySess.customer?.id ?? null);
    const subscriptionId = typeof anySess.subscription === "string"
      ? anySess.subscription : (anySess.subscription?.id ?? null);

    if (!metadata.userId || !customerId || !subscriptionId) {
      // Same shape as the credit branch's bad-metadata 400: a paid subscription
      // we cannot attribute is a support case, not something a retry fixes.
      // Loud, because the maker is now being billed monthly and nothing in our
      // database knows it.
      console.error(
        `[stripe-webhook] subscription session ${session.id} missing attribution — ` +
        `user=${metadata.userId ?? "none"} customer=${customerId ?? "none"} ` +
        `subscription=${subscriptionId ?? "none"}. MAKER IS BEING BILLED WITH NO MIRROR ROW.`
      );
      return new Response("Missing metadata", { status: 400 });
    }

    // Read the subscription for status/period/price. The session knows the id
    // and nothing else about the billing state, and current_period_end is the
    // self-expiring lease has_active_maker_sub() leans on (migration 029 §2) —
    // a row written without it would either deny a paying maker or, if written
    // as NULL, never expire.
    // deno-lint-ignore no-explicit-any
    let sub: any;
    try {
      sub = await stripe.subscriptions.retrieve(subscriptionId);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[stripe-webhook] could not retrieve ${subscriptionId} for session ${session.id}: ${msg}`);
      return new Response("Stripe error", { status: 500 }); // retry
    }

    // Price first, then the plan the client asked for at checkout. Both should
    // agree at this instant; the price wins because it is what is being
    // charged, and only the price stays correct after a portal plan switch.
    const plan = planFromPriceId(subPriceId(sub))
      ?? (Object.prototype.hasOwnProperty.call(PLAN_CREDITS, metadata.plan ?? "")
        ? (metadata.plan as string) : null);
    if (!plan) {
      console.error(
        `[stripe-webhook] subscription session ${session.id}: cannot resolve a plan ` +
        `(price=${subPriceId(sub)}, metadata.plan=${metadata.plan ?? "none"}). ` +
        `Set STRIPE_PRICE_HOBBY/SHOP/STUDIO for this mode. Retrying.`
      );
      return new Response("Plan unresolved", { status: 500 });
    }

    const mirrorErr = await mirrorSubscription(supa, {
      user_id: metadata.userId,
      stripe_customer_id: customerId,
      stripe_subscription_id: subscriptionId,
      plan,
      status: (sub.status as string | undefined) ?? "incomplete",
      current_period_end: periodEndISO(sub),
      cancel_at_period_end: !!sub.cancel_at_period_end,
      monthly_credits: PLAN_CREDITS[plan] ?? 0,
    });
    if (mirrorErr) {
      // 5xx: the maker has paid and cannot bid until this row exists.
      console.error(
        `[stripe-webhook] MIRROR FAILED for paid subscription session=${session.id} ` +
        `user=${metadata.userId} sub=${subscriptionId}: ${mirrorErr}`
      );
      return new Response("DB error", { status: 500 });
    }

    // The upsert replaces the whole row, which is how a grandfathered
    // plan = 'legacy' maker upgrading is handled: their sentinel customer id
    // and zero allowance are overwritten by the real ones.
    console.log(
      `[stripe-webhook] subscription started user=${metadata.userId} plan=${plan} ` +
      `sub=${subscriptionId} customer=${customerId} status=${sub.status} ` +
      `session=${session.id} — allowance will be granted by invoice.paid`
    );
    return new Response("ok", { status: 200 });
  }

  const { jobId, bidId } = metadata;

  if (!jobId || !bidId) {
    console.error("[stripe-webhook] Missing metadata in session:", session.id);
    return new Response("Missing metadata", { status: 400 });
  }

  // 2. Fetch bid + job from DB. The bid is scoped to the job the same way
  // create-checkout-session does it — unreachable today (metadata is written
  // server-side and the signature is verified), but this is the one place a
  // mismatched bid would set accepted_maker_id to a stranger.
  const [{ data: bid }, { data: job }] = await Promise.all([
    supa.from("bids").select("bidder_id, bidder_name, price, days_estimate").eq("id", bidId).eq("job_id", jobId).single(),
    supa.from("jobs").select("title, file_url, owner_id").eq("id", jobId).single(),
  ]);

  if (!bid?.bidder_id || !job?.title) {
    console.error("[stripe-webhook] Bid or job not found:", { jobId, bidId });
    return new Response("Data not found", { status: 404 });
  }

  // 3. Persist the shipping destination — BEFORE the payment write, which is
  // not an ordering preference but a correctness requirement.
  //
  // The payment write below filters `.is("paid_at", null)` and treats zero rows
  // as the DUPLICATE PAYMENT case, returning 200 early. So if this ran *after*
  // it and failed, the 500 would buy nothing: Stripe's retry would find paid_at
  // already set, take that early return, and never reach here again. The job
  // would be paid, hired, and permanently unshippable. Running first means a
  // failure here 500s while paid_at is still null, and the retry replays both
  // steps cleanly — the payment write was already built to tolerate that.
  //
  // ON CONFLICT DO NOTHING (ignoreDuplicates) rather than a real upsert, for
  // two reasons. A retry must not overwrite carrier/tracking_number/shipped_at
  // that mark-shipped may have written in between — supabase-js upsert replaces
  // the whole row and would reset them to NULL. And in the genuine
  // double-charge case the second session must not rewrite the address the
  // maker is already shipping to.
  //
  // Stripe moved this field: newer API versions expose it as
  // collected_information.shipping_details, older ones as shipping_details.
  // The pinned SDK is stripe@16 but the *account's* API version decides the
  // payload shape, so read both rather than assume. Absent means a digital
  // (specialty = 'model') commission where create-checkout-session never asked
  // — write nothing rather than an empty row.
  // deno-lint-ignore no-explicit-any
  const anySession = session as any;
  const ship = anySession.collected_information?.shipping_details
            ?? anySession.shipping_details;
  const addr = ship?.address;

  if (addr) {
    const { error: shipErr } = await supa
      .from("job_shipments")
      .upsert({
        job_id: jobId,
        recipient_name: ship.name ?? session.customer_details?.name ?? null,
        line1: addr.line1 ?? null,
        line2: addr.line2 ?? null,
        city: addr.city ?? null,
        state: addr.state ?? null,
        postal_code: addr.postal_code ?? null,
        country: addr.country ?? null,
        phone: ship.phone ?? session.customer_details?.phone ?? null,
      }, { onConflict: "job_id", ignoreDuplicates: true });

    if (shipErr) {
      console.error("[stripe-webhook] Failed to record shipping address:", shipErr.message);
      return new Response("DB error", { status: 500 }); // 5xx → Stripe retries
    }
  } else {
    console.log(`[stripe-webhook] no shipping details on session ${session.id} — digital commission`);
  }

  // 4. Record the payment. Until this migration nothing in the DB
  // distinguished a paid job from an abandoned checkout — the webhook only
  // sent mail. This is also what moves the job to in_progress; the client
  // used to do that optimistically before payment.
  //
  // Deliberately NOT guarded by the idempotency row below: writing the same
  // values twice is harmless, whereas claiming idempotency first would mean a
  // transient failure here is never retried and the payment is lost. The
  // `is("paid_at", null)` keeps the original timestamp on a retry.
  //
  // `.select()` is load-bearing — see the zero-row branch below.
  const { data: paidRows, error: payErr } = await supa
    .from("jobs")
    .update({
      paid_at: new Date().toISOString(),
      stripe_session_id: session.id,
      status: "in_progress",
      accepted_bid_id: bidId,
      accepted_maker_id: bid.bidder_id,
      // Escrow (migration 034). The buyer has paid the PLATFORM; the money is
      // not the maker's yet and does not become theirs until the buyer confirms
      // delivery or the 14-day auto-release window expires. Set in the same
      // statement as paid_at so there is no window in which a job is paid but
      // carries no payout state — a job in that window is invisible to both the
      // release path and the operator's 'needs attention' index.
      payout_status: "held",
      updated_at: new Date().toISOString(),
    })
    .eq("id", jobId)
    .is("paid_at", null)
    .select("id");
  if (payErr) {
    console.error("[stripe-webhook] Failed to record payment:", payErr.message);
    return new Response("DB error", { status: 500 }); // 5xx → Stripe retries
  }

  // A ZERO-ROW UPDATE IS NOT AN ERROR. Without this branch the filter above
  // silently no-ops and the function carries on to email.
  //
  // The 409 in create-checkout-session only refuses a second checkout once
  // paid_at is already set, so two sessions opened before either completes both
  // charge. The first webhook records the payment and hires its maker; the
  // second wrote nothing here, then claimed a fresh idempotency row (its own
  // event id) and emailed the LOSING maker "You got the job — payment has been
  // confirmed" with a 7-day service-role-signed link to the print file, while
  // accepted_maker_id still pointed at the first one. Buyer charged twice, the
  // second charge kept silently, wrong maker holding the file and starting work.
  //
  // 200 rather than 5xx on purpose: Stripe retrying cannot fix a duplicate
  // payment, it just repeats this every few hours. The log line is the signal
  // that a refund is owed — there is no automated refund path yet.
  if (!paidRows?.length) {
    console.error(
      `[stripe-webhook] DUPLICATE PAYMENT — job=${jobId} was already paid. ` +
      `session=${session.id} bid=${bidId} maker=${bid.bidder_id} REFUND REQUIRED. ` +
      `Not emailing: this maker was not hired.`
    );
    return new Response("ok", { status: 200 });
  }

  // 5. Claim the event. This guards only the non-idempotent part — the email.
  // A duplicate here means a retry after the payment was already recorded.
  const { error: seenErr } = await supa
    .from("processed_stripe_events")
    .insert({ id: event.id });
  if (seenErr) {
    if (seenErr.code === "23505") {
      console.log(`[stripe-webhook] event ${event.id} already emailed, skipping`);
      return new Response("ok", { status: 200 });
    }
    console.error("[stripe-webhook] idempotency insert failed:", seenErr.message);
    return new Response("DB error", { status: 500 });
  }

  // 6. Fetch maker email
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

  // 7. Send maker notification — file_url comes from DB, not from the caller.
  // The bucket is private now, so mint a time-limited signed URL instead of
  // emailing a permanent public link that anyone could forward or scrape.
  //
  // "From the DB" is not the same as "trustworthy": file_url is a plain column
  // the job owner writes, and we sign it with the SERVICE ROLE, which bypasses
  // Storage RLS entirely. Pointing it at <victim_uid>/... and paying the Stripe
  // minimum would have emailed a 7-day link to someone else's file. Signing is
  // only safe for paths inside the owner's own folder.
  // startsWith alone is a prefix test, not a containment test: <owner>/../<victim>/x
  // satisfies it. Whether that actually escapes depends on whether Storage treats
  // ".." as a literal key segment (harmless) or normalises the path (not
  // harmless) — unverified either way, and the consequence if it normalises is
  // exactly what this check exists to prevent. One segment test removes the
  // question. Split on "/" rather than matching the substring so a legitimate
  // "..." or "a..b" in a filename is not rejected.
  const rawPath = job.file_url ? toStoragePath(job.file_url as string) : null;
  const confined = !!rawPath
    && rawPath.startsWith(`${job.owner_id}/`)
    && !rawPath.split("/").includes("..");
  if (rawPath && !confined) {
    console.error(`[stripe-webhook] refusing to sign out-of-folder path for job=${jobId}: ${rawPath}`);
  }
  const fileUrl = confined ? await signedUrl(supa, rawPath as string) : null;
  const html = `
    <div style="font-family: sans-serif; max-width: 520px; margin: 0 auto;">
      <h2 style="color: #059669;">You got the job!</h2>
      <p>Your bid was accepted for:</p>
      <p style="padding: 0.75rem 1rem; background: #f0fdf4; border-left: 3px solid #059669; border-radius: 4px;">
        <strong>${esc(job.title)}</strong>
      </p>
      <p>Price agreed: <strong>$${bid.price}</strong> &nbsp;·&nbsp; Timeline: <strong>${bid.days_estimate} days</strong></p>
      <p>Payment has been confirmed. Download the print file below and complete the work.</p>
      ${fileUrl
        ? `<a href="${esc(fileUrl)}" style="display:inline-block;margin-top:0.5rem;padding:0.6rem 1.25rem;background:#0f172a;color:white;border-radius:6px;text-decoration:none;font-weight:700;">Download print files →</a>
           <p style="font-size:0.8rem;color:#6b7280;">This download link expires in 7 days — your dashboard always has a fresh one.</p>`
        : `<p style="background:#fef9c3;padding:0.75rem 1rem;border-radius:4px;border-left:3px solid #eab308;">The print files aren't attached to this commission yet — open your dashboard and the buyer's job page will have them once uploaded.</p>`
      }
      ${addr
        // Deliberately not inlined into the email. The address is on the
        // dashboard behind the maker's own login, which is one authenticated
        // surface rather than a copy sitting in a mailbox forever.
        ? `<p style="margin-top:1rem;">When it's printed, open your dashboard for the buyer's shipping address, then post it and enter the carrier and tracking number to close the job out.</p>`
        : `<p style="margin-top:1rem;">This is a digital commission — deliver the file, then mark the job as delivered in your dashboard.</p>`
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
      subject: mailSubject(`You got the job — ${job.title}`),
      html,
    }),
  });

  if (!emailRes.ok) {
    // Log but don't return 5xx — we don't want Stripe to retry the payment processing
    console.error("[stripe-webhook] Resend failed:", await emailRes.text());
  }

  // The address adds nothing the ids do not already give, and function logs
  // have a wider access boundary than auth.users (service-role only).
  console.log(`[stripe-webhook] Processed: job=${jobId} bid=${bidId}`);
  return new Response("ok", { status: 200 });
});
