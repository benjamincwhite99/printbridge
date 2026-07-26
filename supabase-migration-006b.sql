-- FotosCraft — Migration 006b: security audit remediation (restrictive, run only after deploying code)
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

-- ── 1. Storage: private bucket + upload limits (#1, #7) ──────────────────────

-- The bucket was created public in migration-002 with the note "URL obscurity
-- is sufficient for V1". It never was: the anon key grants storage LIST, so
-- the whole tree was walkable without authenticating at all.
UPDATE storage.buckets
SET public             = false,
    file_size_limit    = 524288000,  -- 500 MB
    allowed_mime_types = ARRAY[
      'video/mp4','video/quicktime','video/x-m4v',
      'model/gltf-binary','model/stl','application/sla','application/octet-stream',
      'image/png','image/jpeg'
    ]
WHERE id = 'job-files';

-- Reads are now the enforcement point for file access. Because of this, the
-- storage *path* stored in jobs.file_url / video_jobs.*_path is no longer a
-- secret — holding the path gets you nothing without a policy match below.
DROP POLICY IF EXISTS "Public read job files" ON storage.objects;

DROP POLICY IF EXISTS "Owner read job files" ON storage.objects;
CREATE POLICY "Owner read job files"
  ON storage.objects FOR SELECT TO authenticated
  USING (
    bucket_id = 'job-files'
    AND (storage.foldername(name))[1] = auth.uid()::text
  );

-- The hired maker reads only the job they were actually hired for, and only
-- once the job has really been handed over.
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
    )
  );

-- Uploads stay owner-scoped (unchanged from migration-002), restated here so
-- the whole storage posture is visible in one place.
DROP POLICY IF EXISTS "Owners can upload job files" ON storage.objects;
CREATE POLICY "Owners can upload job files"
  ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (
    bucket_id = 'job-files'
    AND (storage.foldername(name))[1] = auth.uid()::text
  );

DROP POLICY IF EXISTS "Owners can update own job files" ON storage.objects;
CREATE POLICY "Owners can update own job files"
  ON storage.objects FOR UPDATE TO authenticated
  USING (
    bucket_id = 'job-files'
    AND (storage.foldername(name))[1] = auth.uid()::text
  );


-- ── 2. jobs: stop world-readable rows (#4) ───────────────────────────────────

DROP POLICY IF EXISTS "Public read" ON jobs;

-- Owner sees their own jobs.
DROP POLICY IF EXISTS "Owner reads own jobs" ON jobs;
CREATE POLICY "Owner reads own jobs" ON jobs FOR SELECT
  USING (auth.uid() = owner_id);

-- The hired maker sees the job they were hired for.
DROP POLICY IF EXISTS "Accepted maker reads job" ON jobs;
CREATE POLICY "Accepted maker reads job" ON jobs FOR SELECT
  USING (auth.uid() = accepted_maker_id);

-- Anyone who bid sees the job they bid on — the dashboard "My bids" tab
-- embeds jobs off bids and breaks without this. Safe now that file access is
-- gated by storage policy rather than by knowing the path.
DROP POLICY IF EXISTS "Bidder reads job bid on" ON jobs;
CREATE POLICY "Bidder reads job bid on" ON jobs FOR SELECT
  USING (EXISTS (
    SELECT 1 FROM bids b WHERE b.job_id = jobs.id AND b.bidder_id = auth.uid()
  ));


-- ── 3. jobs UPDATE: kill the ORed stale policy (#6) ──────────────────────────

-- migration-004 dropped "Maker mark delivered" but never dropped this one
-- from migration-003, so both were live and permissive policies OR together.
-- Its WITH CHECK constrained only `status`, leaving title/file_url/price free.
DROP POLICY IF EXISTS "Accepted maker update" ON jobs;

DROP POLICY IF EXISTS "Maker mark delivered" ON jobs;
CREATE POLICY "Maker mark delivered" ON jobs FOR UPDATE
  USING      (auth.uid() = accepted_maker_id AND status = 'in_progress')
  WITH CHECK (auth.uid() = accepted_maker_id AND status = 'delivered');

-- RLS can gate the row but not "only this column changed" — that needs a
-- trigger. Without it, a maker satisfying the policy above could still ship
-- other column edits in the same UPDATE.
CREATE OR REPLACE FUNCTION jobs_guard_maker_update()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF auth.uid() IS NOT NULL
     AND auth.uid() = OLD.accepted_maker_id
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

DROP TRIGGER IF EXISTS on_jobs_maker_update ON jobs;
CREATE TRIGGER on_jobs_maker_update
  BEFORE UPDATE ON jobs
  FOR EACH ROW EXECUTE FUNCTION jobs_guard_maker_update();


-- ── 4. Verification ─────────────────────────────────────────────────────────
-- Expect: bucket public=false; no "Public read" on jobs; exactly one maker
-- UPDATE policy; bids "Public read" still present (intentional).

-- SELECT id, public, file_size_limit FROM storage.buckets WHERE id='job-files';
-- SELECT tablename, policyname, cmd FROM pg_policies
--   WHERE schemaname='public' AND tablename IN ('jobs','bids') ORDER BY tablename, cmd;
