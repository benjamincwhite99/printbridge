-- FotosCraft — Migration 031: land the bid gate DISARMED until Stripe is live
--
-- Migration 030 creates `platform_flags` with `bid_requires_subscription`
-- defaulting to TRUE, which is the correct end state and the wrong state to
-- deploy today.
--
-- The reason is a mismatch between two things that shipped at the same time.
-- The gate is production-ready; the payments behind it are not. Stripe is still
-- in TEST mode by deliberate pre-launch choice, so `create-subscription-checkout`
-- mints test-mode Checkout sessions that no real card can complete. Arming the
-- gate now would mean:
--
--   * every EXISTING maker keeps bidding — they are grandfathered as
--     plan='legacy' by 030's backfill, so they never notice; but
--   * every NEW maker who registers on the live site is refused at bid time and
--     sent to a subscribe page that cannot take their money.
--
-- That is not a paywall, it is a dead end. A visitor cannot tell the difference
-- between "you must pay" and "this is broken", and the ones who bother to try
-- are exactly the supply the marketplace needs most.
--
-- So the gate ships off. Everything else about it is live and testable: the
-- trigger is installed, the backfill has run, the flag is readable by the
-- trigger, and flipping the switch is the go-live step.
--
-- ── TO ARM AT GO-LIVE ────────────────────────────────────────────────────────
--
--   update platform_flags set bid_requires_subscription = true where id = 1;
--
-- Do that ONLY after all of the following are true, because each one is a way
-- for a paying maker to be locked out of what they just bought:
--
--   1. STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET are live-mode values.
--   2. STRIPE_PRICE_HOBBY / _SHOP / _STUDIO are LIVE price ids. Test price ids
--      under a live key give 503 at checkout and retrying 500s on invoice.paid.
--   3. The live webhook endpoint exists and is subscribed to all seven events.
--      It is a separate object from the test endpoint and inherits nothing.
--   4. The Stripe Customer portal has a saved configuration in live mode, or
--      "Manage billing" errors for every subscriber.
--   5. Billing → "If all retries fail" is set to cancel or mark unpaid.
--      has_active_maker_sub() lets `past_due` bid on the assumption that Stripe
--      eventually moves a delinquent subscription out of it. If that setting is
--      left on "leave past due", nothing ever does, and a maker who stops paying
--      bids forever. See migration 029 §2.
--
-- Reversing is the same statement with `false`. No deploy, no migration.

update platform_flags
   set bid_requires_subscription = false
 where id = 1;

comment on column platform_flags.bid_requires_subscription is
  'Master switch for the bid paywall. Shipped FALSE by migration 031 because Stripe is in test mode and an armed gate would refuse new makers while offering them a checkout that cannot take money. Set true at go-live, after the five checks listed in that migration. Reversible with one UPDATE, no deploy.';
