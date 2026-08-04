-- FotosCraft — Migration 019: delete customer video uploads after 24 hours.
--
-- WHAT THIS FIXES
-- Nothing has ever removed a raw customer video. The browser uploads it to
-- `job-files/{userId}/video-input/{stamp}`, hands the worker a signed URL, and
-- the bytes stay there forever. At ~100 MB a phone video that fills the 1 GB
-- free tier in about ten uploads — and a full bucket does not degrade, it fails
-- every upload after it.
--
-- It also leaks on a path nobody was watching: the upload happens BEFORE the
-- credit is debited (app.js uploads, then `action: start` answers 402 when the
-- balance is empty), so every paywalled attempt orphans a video that no
-- video_jobs row references. `video_jobs` has no column pointing at the input
-- object either, so deletion keyed off job state is not expressible today.
-- Sweeping by age covers both, with one mechanism.
--
-- WHY IT IS NOT A SQL FUNCTION LIKE prune_request_log
-- Deleting a row from storage.objects does NOT delete the object — the bytes
-- stay in the backing store and only the bookkeeping goes. Removal has to go
-- through the Storage API, so this schedules the prune-video-inputs edge
-- function the same way migration 005 schedules video-job-poller.
--
-- MODELS ARE NOT TOUCHED. The function deletes a key only when it has exactly
-- three segments and the middle one is the literal `video-input`. A deliverable
-- is `{userId}/{jobId}/model.stl`, which fails that test on the middle segment.
--
-- BEFORE RUNNING THIS
--   1. supabase functions deploy prune-video-inputs --no-verify-jwt
--   2. Dry-run it once and read the summary it returns:
--        curl -s -X POST -H "x-poller-secret: <POLLER_SECRET_VALUE>" \
--          'https://upzezsbapkcdpaezrmox.supabase.co/functions/v1/prune-video-inputs?dry=1'
--      `eligible` is what the first real run would delete. If `removed` comes
--      back 0 on a later live run while `eligible` is not, the service role is
--      not actually deleting — remove() answers with no error and an empty
--      array when it is refused, which is a silent success.
--   3. Then run this file.

CREATE EXTENSION IF NOT EXISTS pg_cron;
CREATE EXTENSION IF NOT EXISTS pg_net;

SELECT cron.unschedule('prune-video-inputs')
  WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'prune-video-inputs');

-- 03:41 daily. Off the hour and off 04:17, so it does not contend with
-- prune-request-log, and nowhere near the minute the poller runs.
SELECT cron.schedule(
  'prune-video-inputs',
  '41 3 * * *',
  $$
  SELECT net.http_post(
    url := 'https://upzezsbapkcdpaezrmox.supabase.co/functions/v1/prune-video-inputs',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      -- SECURITY: never paste the real secret here, for the reason recorded in
      -- migration 005 — a secret committed on this line in 894cd72 had to be
      -- burned and rotated. Substitute it when running this statement in the
      -- SQL editor and do not save it back into the file.
      'x-poller-secret', '<POLLER_SECRET_VALUE>'
    ),
    body := '{}'::jsonb
  );
  $$
);

-- Verify:
--   SELECT jobname, schedule, active FROM cron.job WHERE jobname = 'prune-video-inputs';
--   SELECT status, return_message, start_time
--     FROM cron.job_run_details
--    WHERE jobid = (SELECT jobid FROM cron.job WHERE jobname = 'prune-video-inputs')
--    ORDER BY start_time DESC LIMIT 5;
