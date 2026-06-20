-- FotosCraft — Migration 003: security hardening + performance indexes
-- Run in the Supabase SQL Editor after migration-002.sql

-- ── 1. Bid validation constraints ─────────────────────────────────────────────

-- Clean up legacy test bids that would violate the new constraints.
-- Safe: these are zero-price or zero-day rows that were never valid orders.
DELETE FROM bids WHERE price IS NULL OR price <= 0;
DELETE FROM bids WHERE days_estimate IS NULL OR days_estimate <= 0;

-- Remove duplicate bids (keep the earliest per job+bidder pair)
DELETE FROM bids
WHERE id IN (
  SELECT id FROM (
    SELECT id,
           ROW_NUMBER() OVER (PARTITION BY job_id, bidder_id ORDER BY created_at ASC) AS rn
    FROM bids
  ) sub
  WHERE rn > 1
);

ALTER TABLE bids DROP CONSTRAINT IF EXISTS bids_price_positive;
ALTER TABLE bids ADD CONSTRAINT bids_price_positive CHECK (price > 0);

ALTER TABLE bids DROP CONSTRAINT IF EXISTS bids_days_positive;
ALTER TABLE bids ADD CONSTRAINT bids_days_positive CHECK (days_estimate > 0);

-- One bid per maker per job — prevents bid-flooding
ALTER TABLE bids DROP CONSTRAINT IF EXISTS bids_job_id_bidder_id_key;
ALTER TABLE bids ADD UNIQUE (job_id, bidder_id);

-- ── 2. Self-bid prevention: job owner cannot bid on their own job ─────────────

DROP POLICY IF EXISTS "Auth insert" ON bids;
CREATE POLICY "Auth insert" ON bids
  FOR INSERT WITH CHECK (
    auth.uid() IS NOT NULL
    AND auth.uid() = bidder_id
    AND NOT EXISTS (
      SELECT 1 FROM jobs j WHERE j.id = job_id AND j.owner_id = auth.uid()
    )
  );

-- ── 3. Restrict accepted maker updates: only allowed to set status=delivered ──

DROP POLICY IF EXISTS "Accepted maker update" ON jobs;
CREATE POLICY "Accepted maker update" ON jobs
  FOR UPDATE
  USING (auth.uid() = accepted_maker_id)
  WITH CHECK (
    auth.uid() = accepted_maker_id
    AND status = 'delivered'
  );

-- ── 4. Performance indexes (unindexed on every query prior to this) ───────────

CREATE INDEX IF NOT EXISTS idx_bids_job_id     ON bids(job_id);
CREATE INDEX IF NOT EXISTS idx_bids_bidder_id  ON bids(bidder_id);
CREATE INDEX IF NOT EXISTS idx_jobs_owner_id   ON jobs(owner_id);
CREATE INDEX IF NOT EXISTS idx_jobs_status     ON jobs(status);
CREATE INDEX IF NOT EXISTS idx_jobs_created_at ON jobs(created_at DESC);

-- ── 5. Fix bids_count drift: add decrement trigger for deletions ──────────────

CREATE OR REPLACE FUNCTION decrement_bids_count()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  UPDATE jobs
  SET bids_count = GREATEST(0, bids_count - 1), updated_at = now()
  WHERE id = OLD.job_id;
  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS on_bid_delete ON bids;
CREATE TRIGGER on_bid_delete
  AFTER DELETE ON bids
  FOR EACH ROW EXECUTE FUNCTION decrement_bids_count();
