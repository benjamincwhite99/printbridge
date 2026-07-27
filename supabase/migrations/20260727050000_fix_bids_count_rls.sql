-- FotosCraft — Migration 012: jobs.bids_count has never once incremented
--
-- Found while verifying 010: a real bid existed on a job whose bids_count read
-- 0. Both counter triggers do
--
--     UPDATE jobs SET bids_count = ... WHERE id = NEW.job_id;
--
-- and neither function is SECURITY DEFINER, so that UPDATE runs as the calling
-- role — the BIDDER — and is filtered by the "Owner update" RLS policy on jobs.
-- The bidder is never the owner (009 blocks self-bids), so the UPDATE matches
-- zero rows. **A zero-row UPDATE is not an error**, so it returns cleanly and
-- the count silently stays where it was. Same failure shape as the double-
-- charge bug the second audit found in stripe-webhook's `.is("paid_at", null)`.
--
-- It never looked broken because supabase-setup.sql's seed jobs carry
-- hardcoded counts (3, 1, 4, …) that nothing ever recomputed.
--
-- This also voids half of migration 009's stated rationale. Shill bids could
-- not "inflate jobs.bids_count so a commission looks in demand" — the count
-- does not move for anyone. The price-anchor half of that argument stands, so
-- 009 stays.

-- ── 1. Let the counter triggers past RLS ────────────────────────────────────
--
-- SECURITY DEFINER is the whole fix. The functions do no dynamic SQL and touch
-- only bids_count/updated_at on the single job the triggering bid names, and a
-- caller can only fire them by inserting a bid that RLS already allowed — so
-- running as owner grants no reach the caller did not already have.
--
-- SET search_path is mandatory on any SECURITY DEFINER function: without it a
-- caller can point `jobs` at their own object and have it run as the owner.
--
-- Note both still pass 007's jobs_guard_maker_update trigger. SECURITY DEFINER
-- changes the ROLE, not the JWT, so auth.uid() is still the bidder there — but
-- bids_count is absent from every column tuple that guard compares, so the
-- update is invisible to it.

CREATE OR REPLACE FUNCTION increment_bids_count()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE jobs SET bids_count = bids_count + 1, updated_at = now() WHERE id = NEW.job_id;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION decrement_bids_count()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE jobs
  SET bids_count = GREATEST(0, bids_count - 1), updated_at = now()
  WHERE id = OLD.job_id;
  RETURN OLD;
END;
$$;

-- Triggers themselves are unchanged (supabase-setup.sql and 003 section 5);
-- CREATE OR REPLACE FUNCTION rebinds them in place.


-- ── 2. Backfill the drift ───────────────────────────────────────────────────
-- No-op as applied: production's jobs table is empty. Correct anyway for any
-- environment where it is not, and it is the only way to clear counts that
-- drifted while the triggers were inert.

UPDATE jobs
   SET bids_count = (SELECT count(*) FROM bids b WHERE b.job_id = jobs.id)
 WHERE bids_count IS DISTINCT FROM (SELECT count(*) FROM bids b WHERE b.job_id = jobs.id);

-- ponytail: kept the denormalised counter because the fix is two words and the
-- clients already read the column. It has now drifted once, for its whole life.
-- If it drifts again, delete it rather than repair it — public_jobs is a view,
-- so `(SELECT count(*) FROM bids b WHERE b.job_id = jobs.id) AS bids_count`
-- there is always correct, needs no triggers and no backfill, and idx_bids_job_id
-- already covers it.
