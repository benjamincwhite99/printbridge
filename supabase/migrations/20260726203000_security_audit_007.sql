-- FotosCraft — Migration 007: security audit remediation (2026-07-26, second pass)
-- Run in the Supabase SQL Editor after migration-006b.sql
--
-- Safe to run before or after deploying the site/functions: every change here
-- only removes permission that nothing legitimate was using. No 006a/006b-style
-- two-phase dance needed.
--
-- Closes findings #1 #3 #6 from the second audit.

-- ── 1. Storage: bind the accepted-maker read to the JOB OWNER's folder (#1) ──
--
-- 006b matched folder[2] against jobs.id but never checked folder[1] against
-- jobs.owner_id, and the jobs INSERT policy lets the client pick the primary
-- key. Reconstruction output lives at <uid>/job-YYYYMMDD-HHMMSS/model.glb and
-- those ids exist only in video_jobs — nothing occupied them in `jobs`. So any
-- account could insert a jobs row with a guessed video-job id, name itself
-- accepted_maker_id, and read every user's folder carrying that id (and see
-- those objects in the storage list endpoint, which leaks the victim's uid).
--
-- The added owner_id predicate ends it structurally: a forged job is owned by
-- the attacker, so it can only ever match the attacker's own folder.

DROP POLICY IF EXISTS "Accepted maker read job files" ON storage.objects;
CREATE POLICY "Accepted maker read job files"
  ON storage.objects FOR SELECT TO authenticated
  USING (
    bucket_id = 'job-files'
    AND EXISTS (
      SELECT 1 FROM jobs j
      WHERE j.accepted_maker_id = auth.uid()
        AND j.status IN ('in_progress','delivered','complete')
        AND j.id = (storage.foldername(name))[2]
        AND j.owner_id::text = (storage.foldername(name))[1]
    )
  );


-- ── 2. jobs INSERT: the client does not get to open a job mid-flight (#3) ────
--
-- migration-004's version checked owner_id and nothing else, so a new row
-- could arrive already "hired" and already "paid".

DROP POLICY IF EXISTS "Auth insert" ON jobs;
CREATE POLICY "Auth insert" ON jobs FOR INSERT
  WITH CHECK (
    auth.uid() = owner_id
    AND accepted_maker_id IS NULL
    AND accepted_bid_id   IS NULL
    AND paid_at           IS NULL
    AND status IN ('needs_quote','needs_cleanup','ready_to_print','routing')
  );


-- ── 3. jobs UPDATE: payment state belongs to the webhook (#3) ────────────────
--
-- "Owner update" (supabase-setup.sql) is USING-only and constrains no columns,
-- and 006b's trigger deliberately skipped the owner. A buyer could therefore
-- set accepted_maker_id + status='in_progress' straight through PostgREST: the
-- maker's dashboard then shows "your bid accepted", the download button and
-- "mark as delivered", and they do the print for free. Forging paid_at also
-- permanently disarms the real webhook's `.is("paid_at", null)` guard.
--
-- RLS gates rows, not columns — this has to be a trigger. Both callers that
-- legitimately write these columns (stripe-webhook, video-job-poller) use the
-- service role, where auth.uid() is NULL, so both branches skip for them.

CREATE OR REPLACE FUNCTION jobs_guard_maker_update()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN NEW;  -- service role: stripe-webhook / video-job-poller
  END IF;

  -- The buyer may edit their own job, but not declare it paid or hired.
  IF auth.uid() = OLD.owner_id THEN
    IF (NEW.paid_at, NEW.stripe_session_id, NEW.accepted_maker_id, NEW.owner_id)
       IS DISTINCT FROM
       (OLD.paid_at, OLD.stripe_session_id, OLD.accepted_maker_id, OLD.owner_id)
    THEN
      RAISE EXCEPTION 'payment state is set by the payment webhook only';
    END IF;
  END IF;

  -- The hired maker may only move status (006b — unchanged).
  IF auth.uid() = OLD.accepted_maker_id
     AND auth.uid() IS DISTINCT FROM OLD.owner_id
  THEN
    IF (NEW.title, NEW.description, NEW.file_url, NEW.price_min, NEW.price_max,
        NEW.owner_id, NEW.accepted_bid_id, NEW.accepted_maker_id, NEW.paid_at)
       IS DISTINCT FROM
       (OLD.title, OLD.description, OLD.file_url, OLD.price_min, OLD.price_max,
        OLD.owner_id, OLD.accepted_bid_id, OLD.accepted_maker_id, OLD.paid_at)
    THEN
      RAISE EXCEPTION 'makers may only change job status';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

-- Trigger itself is unchanged from 006b; restated so the posture reads in one
-- place and so this file is idempotent on a fresh database.
DROP TRIGGER IF EXISTS on_jobs_maker_update ON jobs;
CREATE TRIGGER on_jobs_maker_update
  BEFORE UPDATE ON jobs
  FOR EACH ROW EXECUTE FUNCTION jobs_guard_maker_update();


-- ── 4. bids.bidder_name: cap the length (#6) ─────────────────────────────────
-- Free text with no server-side source, and it lands in the buyer's inbox as
-- the sender identity. A cap is not an impersonation fix (that needs the name
-- to come from maker_profiles); it just stops the unbounded case.

-- Truncate rather than delete: a long name is a cosmetic problem, losing a
-- real bid (and silently decrementing jobs.bids_count via the 003 trigger) is
-- not.
UPDATE bids SET bidder_name = left(bidder_name, 60) WHERE length(bidder_name) > 60;

ALTER TABLE bids DROP CONSTRAINT IF EXISTS bids_bidder_name_len;
ALTER TABLE bids ADD CONSTRAINT bids_bidder_name_len
  CHECK (length(bidder_name) BETWEEN 1 AND 60);


-- ── 5. Verification ─────────────────────────────────────────────────────────
-- ./verify-security.sh   (checks #11 #12 #13 need FC_TEST_EMAIL/FC_TEST_PASSWORD)
