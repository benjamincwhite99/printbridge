-- FotosCraft — Migration 005: server-side video reconstruction job tracking
-- Run in the Supabase SQL Editor after migration-004.sql

-- ── 1. video_jobs table ───────────────────────────────────────────────────────
-- Tracks a video/COLMAP reconstruction job on the personal GPU worker, from
-- kickoff (video-worker-proxy) through completion (video-job-poller), so the
-- browser never has to stay open polling — a scheduled poller does that
-- instead and emails the user when done.

CREATE TABLE IF NOT EXISTS video_jobs (
  id            TEXT PRIMARY KEY,         -- matches the worker's job id, e.g. job-20260706-202802
  user_id       UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  tier          TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'running'
                  CHECK (status IN ('running', 'complete', 'complete_with_warnings', 'failed', 'stalled')),
  pct           NUMERIC DEFAULT 0,
  stage         TEXT,
  stage_label   TEXT,
  score         INT,
  badge         TEXT,
  error_message TEXT,
  glb_path      TEXT,                     -- public job-files Storage URL once uploaded
  stl_path      TEXT,
  turntable_path TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_video_jobs_user_id ON video_jobs(user_id);
CREATE INDEX IF NOT EXISTS idx_video_jobs_status  ON video_jobs(status);

-- ── 2. RLS: users can only read their own jobs ────────────────────────────────
-- No insert/update/delete policy for authenticated users — only the
-- service-role callers (video-worker-proxy, video-job-poller) write rows.

ALTER TABLE video_jobs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "video_jobs_select_own" ON video_jobs;
CREATE POLICY "video_jobs_select_own" ON video_jobs
  FOR SELECT USING (auth.uid() = user_id);

-- ── 3. Scheduled poller: check running jobs every minute ─────────────────────
-- Requires pg_cron + pg_net (enable once via Database → Extensions if not
-- already on). Replace <PROJECT_URL> and <POLLER_SECRET_VALUE> with the real
-- values before running (the secret must match the video-job-poller
-- function's POLLER_SECRET env var).

CREATE EXTENSION IF NOT EXISTS pg_cron;
CREATE EXTENSION IF NOT EXISTS pg_net;

SELECT cron.unschedule('video-job-poller')
  WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'video-job-poller');

SELECT cron.schedule(
  'video-job-poller',
  '* * * * *',
  $$
  SELECT net.http_post(
    url := 'https://upzezsbapkcdpaezrmox.supabase.co/functions/v1/video-job-poller',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      -- SECURITY: never paste the real secret here. The value that used to
      -- live on this line was committed in 894cd72 and is burned — it must be
      -- rotated, not reused. Substitute the new secret when running this
      -- statement in the SQL editor and do not save it back into the file.
      'x-poller-secret', '<POLLER_SECRET_VALUE>'
    ),
    body := '{}'::jsonb
  );
  $$
);
