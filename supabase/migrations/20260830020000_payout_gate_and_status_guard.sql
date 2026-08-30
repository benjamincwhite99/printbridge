-- FotosCraft — Migration 035: gate bidding on payouts, and take `complete`
-- away from the browser
--
-- Two changes, both consequences of migration 034's escrow model.

begin;

-- ── 1. `complete` is a money event now, so a client may not write it ─────
--
-- THE BUG THIS CLOSES IS ALREADY LIVE, independent of payouts. `jobs_guard_
-- maker_update()` guards the buyer's `paid_at`, `stripe_session_id`,
-- `accepted_maker_id`, `owner_id`, `created_at` and `bids_count` — but NOT
-- `status`, and the "Owner update" policy has no WITH CHECK. A buyer could
-- therefore PATCH a `shipped` job back to `in_progress` straight from the
-- browser (site/db.js updateJobStatus posts directly to PostgREST), which
-- re-opened `mark-shipped`'s precondition and let the only tracking number in
-- the system be overwritten, plus a second "on its way" email. mark-shipped
-- got a defensive `.is("shipped_at", null)` filter on 2026-08-30; this is the
-- same hole fixed at the root instead of one caller down.
--
-- UNDER ESCROW IT BECOMES A MONEY BUG. `complete` is what releases the
-- transfer to the maker. A status a browser can write is not an authorisation
-- to move funds, so `complete` is now reachable only by a connection with no
-- `auth.uid()` — i.e. service_role, i.e. the `release-payout` edge function,
-- which re-derives ownership and the payment state from the database before it
-- creates the transfer.
--
-- Everything else about this function is unchanged and is restated verbatim so
-- the whole posture reads in one place. Note `SET search_path TO 'public'` is
-- preserved exactly as migration 018 left it — do not "improve" it here.
create or replace function jobs_guard_maker_update()
returns trigger
language plpgsql
set search_path to 'public'
as $function$
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN NEW;  -- service role: stripe-webhook / video-job-poller / release-payout
  END IF;

  -- ── Status rules that apply to EVERY authenticated role (035) ──────────
  -- Placed above the per-role branches because they are not about who you
  -- are: neither the buyer nor the hired maker may perform these transitions,
  -- and stating them once is what stops the next role-specific branch from
  -- quietly reintroducing the hole one role over (which is exactly how
  -- created_at/bids_count had to be patched twice, in 006b and again in 007).
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    -- `complete` releases money. Only release-payout may write it.
    IF NEW.status = 'complete' THEN
      RAISE EXCEPTION 'a commission is closed by the payout release, not by a direct status write';
    END IF;

    -- No walking back out of a post-fulfilment state. Without this the buyer
    -- can reopen a shipped job (see this section's header) and, once escrow is
    -- live, could reopen a job whose funds have already been released.
    IF OLD.status IN ('shipped', 'delivered', 'complete')
       AND NEW.status NOT IN ('shipped', 'delivered', 'complete')
    THEN
      RAISE EXCEPTION 'a fulfilled commission cannot be reopened';
    END IF;
  END IF;

  -- The buyer may edit their own job, but not declare it paid or hired.
  IF auth.uid() = OLD.owner_id THEN
    IF (NEW.paid_at, NEW.stripe_session_id, NEW.accepted_maker_id, NEW.owner_id)
       IS DISTINCT FROM
       (OLD.paid_at, OLD.stripe_session_id, OLD.accepted_maker_id, OLD.owner_id)
    THEN
      RAISE EXCEPTION 'payment state is set by the payment webhook only';
    END IF;

    IF (NEW.created_at, NEW.bids_count)
       IS DISTINCT FROM (OLD.created_at, OLD.bids_count)
    THEN
      RAISE EXCEPTION 'created_at and bids_count are derived, not client-writable';
    END IF;

    -- Payout columns are written by release-payout and stripe-webhook only.
    IF (NEW.payout_status, NEW.payout_id, NEW.payout_released_at, NEW.auto_release_at)
       IS DISTINCT FROM
       (OLD.payout_status, OLD.payout_id, OLD.payout_released_at, OLD.auto_release_at)
    THEN
      RAISE EXCEPTION 'payout state is set by the payout release only';
    END IF;
  END IF;

  -- The hired maker may only move status (006b/007 — created_at and bids_count
  -- added to the guarded tuple, which is the same hole one role over).
  -- 035 adds the four payout columns for the same reason: the maker is the
  -- party who benefits from marking their own payout released.
  IF auth.uid() = OLD.accepted_maker_id
     AND auth.uid() IS DISTINCT FROM OLD.owner_id
  THEN
    IF (NEW.title, NEW.description, NEW.file_url, NEW.price_min, NEW.price_max,
        NEW.owner_id, NEW.accepted_bid_id, NEW.accepted_maker_id, NEW.paid_at,
        NEW.created_at, NEW.bids_count,
        NEW.payout_status, NEW.payout_id, NEW.payout_released_at, NEW.auto_release_at)
       IS DISTINCT FROM
       (OLD.title, OLD.description, OLD.file_url, OLD.price_min, OLD.price_max,
        OLD.owner_id, OLD.accepted_bid_id, OLD.accepted_maker_id, OLD.paid_at,
        OLD.created_at, OLD.bids_count,
        OLD.payout_status, OLD.payout_id, OLD.payout_released_at, OLD.auto_release_at)
    THEN
      RAISE EXCEPTION 'makers may only change job status';
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;

-- ── 2. The escrow clock starts in the database, not in a caller ──────────
--
-- Escrow needs a deadline or an unresponsive buyer strands the maker's money
-- forever — and "the buyer never clicks confirm" is the DEFAULT outcome of a
-- finished job, not the rare one. The clock starts when the maker says the work
-- is out the door.
--
-- It has to be a trigger rather than a write in mark-shipped, because there are
-- two ways a job reaches that point and only one of them is server-side:
-- `shipped` comes from the mark-shipped edge function, but `delivered` is a
-- direct browser PATCH by the maker (site/db.js updateJobStatus). §1 above
-- rightly forbids the maker from writing payout columns, so the maker's own
-- request cannot set this — and a trigger, running as the table owner after
-- that guard has already passed, can.
--
-- THE TRIGGER NAME IS LOAD-BEARING, in the same way migration 030 documents for
-- `on_bid_subscription_gate`. Postgres fires same-timing triggers in
-- ALPHABETICAL order, and this must run AFTER `on_jobs_maker_update` (so the
-- guard has already rejected any attempt by a client to set these columns
-- itself) and before nothing in particular. `on_jobs_start_release_clock` sorts
-- between `on_jobs_maker_update` and `on_jobs_update_throttle`. Renaming it to
-- anything sorting before `on_jobs_maker_update` would let this trigger's own
-- write be examined by the guard as though a client had made it.
--
-- 14 DAYS IS DUPLICATED in release-payout's header prose. This is the copy that
-- decides; that one only explains. If it changes, change both.
create or replace function jobs_start_release_clock()
returns trigger
language plpgsql
set search_path to 'public'
as $$
begin
  if new.payout_status = 'held'
     and new.auto_release_at is null
     and new.status is distinct from old.status
     and new.status in ('shipped', 'delivered')
  then
    new.auto_release_at := now() + interval '14 days';
  end if;
  return new;
end;
$$;

drop trigger if exists on_jobs_start_release_clock on jobs;
create trigger on_jobs_start_release_clock
  before update on jobs
  for each row execute function jobs_start_release_clock();

comment on function jobs_start_release_clock() is
  'Starts the 14-day escrow auto-release window the first time a paid job reaches shipped or delivered. Runs as the table owner so it can write auto_release_at, which migration 035 forbids both the buyer and the maker from writing. Trigger name is load-bearing: it must sort AFTER on_jobs_maker_update.';

-- ── 3. Bidding requires a payout account ─────────────────────────────────
--
-- A maker who cannot be paid must not be able to take a job, or the platform
-- ends up holding funds it has no way to hand over, and the buyer's commission
-- is stuck behind someone else's unfinished KYC. The gate goes at BID time —
-- the same moment the subscription gate already fires — rather than at accept
-- time, so a buyer never picks a bid and then discovers the maker is unpayable.
--
-- THE FUNCTION NAME STAYS `bids_require_subscription()` even though it now
-- checks two things. Renaming it would mean DROP TRIGGER / CREATE TRIGGER, and
-- migration 030's "THE TRIGGER NAME IS LOAD-BEARING" section establishes that
-- `on_bid_subscription_gate`'s alphabetical firing position (between
-- `on_bid_set_bidder_name` and `on_bid_throttle`) is what makes the gate see a
-- fully-populated row and still abort before the throttle records an attempt.
-- `CREATE OR REPLACE FUNCTION` cannot disturb that; a rename would.
--
-- EVERY INVARIANT FROM MIGRATION 032 IS PRESERVED, and the new branch depends
-- on all of them:
--   * the own-bid guard runs FIRST and uses `IS DISTINCT FROM`, so an
--     anonymous caller (auth.uid() NULL) and an impersonation attempt both take
--     the early return. Without that, the new "set up payouts" message would be
--     a fresh oracle — "does this user id have a Stripe account" — for any id a
--     caller cares to name. It is safe ONLY because it is structurally
--     unreachable for anyone but the bidder themselves. Do not reorder it.
--   * SECURITY DEFINER is still required: has_payout_account(), like
--     has_active_maker_sub(), has no EXECUTE grant for the API roles.
--   * `coalesce(..., true)` fail-closed on a missing flag row, per 030.
--   * service_role has no auth.uid() and therefore still takes the early
--     return. A server-side bid path MUST call has_active_maker_sub() AND
--     has_payout_account() itself; this trigger protects nothing there.
create or replace function bids_require_subscription()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_sub_required    boolean;
  v_payout_required boolean;
begin
  -- Own-bid guard (migration 032). Must stay first and must stay
  -- IS DISTINCT FROM — see this file's header and 032's for why `<>` reopens
  -- the anonymous oracle.
  if (select auth.uid()) is distinct from new.bidder_id then
    return new;
  end if;

  select bid_requires_subscription, bid_requires_payout_account
    into v_sub_required, v_payout_required
    from platform_flags where id = 1;

  -- Subscription first, unchanged from 030/032. Ordered before payouts so a
  -- maker is told to subscribe before being sent through Stripe's KYC — the
  -- cheaper step first, and the one that gates the other in the UI.
  if coalesce(v_sub_required, true) is true
     and not has_active_maker_sub(new.bidder_id) then
    raise exception 'a maker subscription is required to bid'
      using hint = 'https://fotoscraft.com/makers#plans';
  end if;

  -- Payouts (035). Reached only when auth.uid() = new.bidder_id, so this can
  -- only ever tell a maker about their own account.
  if coalesce(v_payout_required, true) is true
     and not has_payout_account(new.bidder_id) then
    raise exception 'set up payouts before bidding'
      using hint = 'https://fotoscraft.com/dashboard#payouts';
  end if;

  return new;
end;
$$;

comment on function bids_require_subscription() is
  'BEFORE INSERT gate on bids. Rejects bidders without an active maker subscription (platform_flags.bid_requires_subscription) and, since migration 035, without a payouts-enabled Stripe connected account (platform_flags.bid_requires_payout_account). Adjudicates ONLY a candidate row whose bidder_id equals (select auth.uid()) (migration 032) — for any other row, including every anonymous request, it returns NEW unchanged so neither message can be used as an oracle. Name kept despite now checking two things: the trigger name on_bid_subscription_gate is load-bearing for firing order (030) and a rename would require DROP/CREATE TRIGGER. SECURITY DEFINER is REQUIRED. service_role has no auth.uid() and always takes the early return.';

commit;
