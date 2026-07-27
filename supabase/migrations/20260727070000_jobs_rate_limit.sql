-- FotosCraft — Migration 013: jobs is written straight through PostgREST too
--
-- Fourth audit (2026-07-27). This is migration 010's finding applied to the
-- table 010 did not cover. The rule 010 wrote down was:
--
--     abuse controls living in edge functions cannot see any table the
--     client writes directly
--
-- `bids` got the treatment. `jobs` never did. Every INSERT into jobs comes from
-- app.js's checkout button via PostgREST — no edge function is in that path, so
-- none of the 1/min request_log limits on create-checkout-session /
-- notify-bid-accepted / video-worker-proxy have ever applied to it.
--
-- Read every migration 001..012 before writing this: the only trigger on jobs
-- is `on_jobs_maker_update`, which is BEFORE **UPDATE**. There has never been
-- anything on INSERT, and no CHECK on title, description, id, or materials.
--
-- What that allows: signup auto-confirms, so one POST to /auth/v1/signup plus a
-- loop puts unlimited rows into `public_jobs` — the view GRANTed to `anon`, which
-- IS the marketplace grid every visitor sees. Text is escaped by safeText() so
-- this is not XSS; it is unbounded attacker-authored content on the storefront,
-- plus unbounded row size, plus (via uploadJobFile, which has no per-user quota)
-- unbounded storage.
--
-- Preventive rather than remedial: production's jobs table is empty as applied.

-- ── 1. Truncate before constraining ─────────────────────────────────────────
-- Same order 007 and 010 used. A row too long is a cosmetic problem; a
-- migration that will not apply because of one legacy row is a real one.

UPDATE jobs SET title       = left(title, 120)        WHERE length(title) > 120;
UPDATE jobs SET description = left(description, 2000) WHERE length(description) > 2000;

ALTER TABLE jobs DROP CONSTRAINT IF EXISTS jobs_title_len;
ALTER TABLE jobs ADD CONSTRAINT jobs_title_len
  CHECK (length(title) BETWEEN 1 AND 120);

-- 120 not 60: app.js briefTitle() already caps what the product sends at 60, so
-- this is headroom for a hand-written title rather than a second limit the UI
-- has to know about.
ALTER TABLE jobs DROP CONSTRAINT IF EXISTS jobs_description_len;
ALTER TABLE jobs ADD CONSTRAINT jobs_description_len
  CHECK (description IS NULL OR length(description) <= 2000);

-- The client picks this primary key, and it becomes a Storage folder segment in
-- `${owner_id}/${job_id}/model.stl`. Nothing checked its shape.
ALTER TABLE jobs DROP CONSTRAINT IF EXISTS jobs_id_len;
ALTER TABLE jobs ADD CONSTRAINT jobs_id_len
  CHECK (length(id) BETWEEN 1 AND 64);

-- Renders as one chip per element on the public marketplace card.
ALTER TABLE jobs DROP CONSTRAINT IF EXISTS jobs_materials_len;
ALTER TABLE jobs ADD CONSTRAINT jobs_materials_len
  CHECK (materials IS NULL OR array_length(materials, 1) IS NULL
         OR array_length(materials, 1) <= 8);


-- ── 2. One commission per user per minute ───────────────────────────────────
--
-- Reuses request_log (006a) and its existing daily prune cron, exactly as 010's
-- bid throttle does, rather than inventing a second limiter.
--
-- SECURITY DEFINER because request_log has RLS enabled with no policies — an
-- authenticated caller cannot insert into it directly, which is the whole point
-- of the limiter. SET search_path is mandatory on any SECURITY DEFINER function.

CREATE OR REPLACE FUNCTION jobs_rate_limit()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  -- Service role (SQL editor seeds, and any future server-side writer) has no
  -- JWT, so auth.uid() is NULL. Same convention as 007's jobs_guard_maker_update.
  -- Also the only thing keeping supabase-setup.sql's owner_id-NULL seed rows
  -- insertable, since request_log.user_id is NOT NULL.
  IF auth.uid() IS NULL THEN
    RETURN NEW;
  END IF;

  INSERT INTO request_log (user_id, action, minute)
  VALUES (NEW.owner_id, 'job', date_trunc('minute', now()));
  RETURN NEW;
EXCEPTION WHEN unique_violation THEN
  RAISE EXCEPTION 'one commission per minute — try again shortly';
END;
$$;

-- Keyed on NEW.owner_id rather than auth.uid() so the throttle and the row agree
-- on who owns it. Not a hole: the "Auth insert" policy (007) already requires
-- auth.uid() = owner_id, so the two are the same value or the INSERT never runs.
--
-- Trigger name has no ordering constraint here the way 010's did — this is the
-- only BEFORE INSERT trigger on jobs. Named to match `on_bid_throttle` anyway.
DROP TRIGGER IF EXISTS on_job_throttle ON jobs;
CREATE TRIGGER on_job_throttle
  BEFORE INSERT ON jobs
  FOR EACH ROW EXECUTE FUNCTION jobs_rate_limit();

-- As with every other limiter in this schema: per-account, and accounts are free
-- because signup auto-confirms. Bounded by (accounts x minutes), not by nothing.
-- Same accepted trade-off recorded in 011.
--
-- A rejected INSERT rolls the statement back including this trigger's
-- request_log row, so a job that fails a CHECK above costs no rate-limit slot.
