-- FotosCraft — Migration 006a: security audit remediation (additive, safe to run anytime)
-- Run in the Supabase SQL Editor after migration-005.sql
--
-- SPLIT INTO TWO PARTS ON PURPOSE. Applying the restrictive half before the
-- new site JS is live would empty the marketplace grid (old code reads the
-- `jobs` table directly) and break every download link (old code uses public
-- storage URLs). Deploy order:
--
--   1. Run 006a  (additive only — nothing existing breaks)
--   2. Deploy site/ + `supabase functions deploy` for all edge functions
--   3. Run 006b  (revokes the public access)
--   4. ./verify-security.sh
--
-- Closes audit findings #1 #4 #6 #7 #9 #10.
-- NOT changed: bids stay publicly readable (finding #5) — open bidding is the
-- product's pricing edge, an accepted trade-off rather than an oversight.

-- ── 1. public_jobs: the anonymous marketplace feed (#4) ──────────────────────
-- The marketplace grid must stay browsable logged-out. It gets a view with
-- only the browse-safe columns — no file_url, no owner_id, no accepted_*.
-- security_invoker = off so the view bypasses the jobs RLS added in 006b;
-- the column
-- list IS the security boundary here, so do not add columns casually.

DROP VIEW IF EXISTS public_jobs;
CREATE VIEW public_jobs
  WITH (security_invoker = off) AS
  SELECT id, title, description, status,
         price_min, price_max, timeline_days,
         materials, complexity, region,
         mesh_stats, printability, large,
         bids_count, accepted_bid_id, created_at
  FROM jobs;

GRANT SELECT ON public_jobs TO anon, authenticated;

-- NOTE (#5, deliberately unfixed): bids keeps `FOR SELECT USING (true)`.
-- Open bids are the pricing mechanic. Be aware this means bidder_id,
-- price, and note are readable by anyone with the anon key.


-- ── 2. Payment state + webhook idempotency (#9) ──────────────────────────────
-- The webhook previously only sent an email: nothing in the DB distinguished
-- a paid job from an abandoned checkout, and a Stripe retry re-sent the mail.

ALTER TABLE jobs ADD COLUMN IF NOT EXISTS paid_at           timestamptz;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS stripe_session_id text;

CREATE TABLE IF NOT EXISTS processed_stripe_events (
  id           text PRIMARY KEY,          -- Stripe event id (evt_...)
  processed_at timestamptz NOT NULL DEFAULT now()
);

-- Service-role only: no policies means authenticated/anon get nothing.
ALTER TABLE processed_stripe_events ENABLE ROW LEVEL SECURITY;


-- ── 3. Rate limiting (#10) ───────────────────────────────────────────────────
-- One row per (user, action, minute). The edge function inserts before doing
-- work; a unique violation means "already called this minute" and it bails.
-- ponytail: per-minute granularity, no sliding window. Swap for Upstash/Redis
-- if a burst limit ever needs to be finer than 1/min.

CREATE TABLE IF NOT EXISTS request_log (
  user_id    uuid        NOT NULL,
  action     text        NOT NULL,
  minute     timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, action, minute)
);

ALTER TABLE request_log ENABLE ROW LEVEL SECURITY;

CREATE INDEX IF NOT EXISTS idx_request_log_minute ON request_log(minute);

-- Keep the table from growing forever.
CREATE OR REPLACE FUNCTION prune_request_log()
RETURNS void LANGUAGE sql AS $$
  DELETE FROM request_log WHERE minute < now() - interval '1 day';
$$;

SELECT cron.unschedule('prune-request-log')
  WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'prune-request-log');

SELECT cron.schedule('prune-request-log', '17 4 * * *', $$SELECT prune_request_log()$$);


