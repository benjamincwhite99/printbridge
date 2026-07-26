-- FotosCraft — Migration 010: bids are an email amplifier, cap them
--
-- Every INSERT into bids fires a DB webhook (HANDOFF.md:168) that sends one
-- Resend email to the job owner. Nothing rate-limited that insert: bids go
-- straight to PostgREST, so the 1/min request_log limits added to
-- create-checkout-session and notify-bid-accepted never covered this path —
-- it never passes through an edge function.
--
-- One throwaway account (signup auto-confirms) + one maker_profiles row +
-- a loop against any job id from public_jobs = unbounded mail from
-- commissions@fotoscraft.com to a stranger, plus an arbitrary jobs.bids_count.
-- Burning the sender's reputation also silently kills the "you got the job"
-- email in the paid path, which is the one that actually matters.

-- ── 1. One bid per maker per job ────────────────────────────────────────────
-- This is the bound that actually holds. A per-minute cap alone still allows
-- 1440 emails/day/account, which is far past the Resend quota; capping per
-- (job, bidder) makes the mail volume a function of how many jobs exist.
--
-- Not a regression: bids has no UPDATE policy, so revising a bid was never
-- supported anyway — makers placed a second row, which displayed as two bids.

DELETE FROM bids b
 WHERE EXISTS (
   SELECT 1 FROM bids older
    WHERE older.job_id    = b.job_id
      AND older.bidder_id = b.bidder_id
      AND older.created_at < b.created_at
 );

DROP INDEX IF EXISTS bids_one_per_maker_per_job;
CREATE UNIQUE INDEX bids_one_per_maker_per_job ON bids (job_id, bidder_id);


-- ── 2. Per-minute cap across jobs ───────────────────────────────────────────
-- Closes the other axis: without this, one account still mails every open job
-- as fast as it can POST. Reuses request_log and its existing pruning cron
-- rather than inventing a second limiter.
--
-- SECURITY DEFINER because request_log has RLS on with no policies — an
-- authenticated caller cannot insert into it directly, which is the point.
-- ponytail: per-minute granularity, no burst allowance, same as every other
-- limiter here. Swap all of them for Upstash together if that ever matters.

CREATE OR REPLACE FUNCTION bids_rate_limit()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  INSERT INTO request_log (user_id, action, minute)
  VALUES (NEW.bidder_id, 'bid', date_trunc('minute', now()));
  RETURN NEW;
EXCEPTION WHEN unique_violation THEN
  RAISE EXCEPTION 'one bid per minute — try again shortly';
END;
$$;

-- NAME MATTERS. Postgres fires BEFORE ROW triggers in alphabetical order, and
-- `on_bid_throttle` has to sort after 008's `on_bid_set_bidder_name`. The other
-- way round, an account with no maker profile burns its rate-limit slot before
-- the profile check runs, so the second attempt returns "one bid per minute"
-- instead of the "set up a maker profile" message the gate depends on.
DROP TRIGGER IF EXISTS on_bid_rate_limit ON bids;
DROP TRIGGER IF EXISTS on_bid_throttle ON bids;
CREATE TRIGGER on_bid_throttle
  BEFORE INSERT ON bids
  FOR EACH ROW EXECUTE FUNCTION bids_rate_limit();


-- ── 3. Bound the free text that rides the email ─────────────────────────────
-- 007 capped bidder_name and stopped. `note` goes into the buyer's inbox and
-- every dashboard render with no server-side limit at all.

UPDATE bids SET note = left(note, 500) WHERE length(note) > 500;

ALTER TABLE bids DROP CONSTRAINT IF EXISTS bids_note_len;
ALTER TABLE bids ADD CONSTRAINT bids_note_len CHECK (note IS NULL OR length(note) <= 500);

-- A bid at or below Stripe's $0.50 minimum cannot be checked out at all
-- (create-checkout-session builds unit_amount from this), so it is only ever
-- a broken row that renders as a real offer in the buyer's inbox.
ALTER TABLE bids DROP CONSTRAINT IF EXISTS bids_price_positive;
ALTER TABLE bids ADD CONSTRAINT bids_price_positive CHECK (price >= 1);
