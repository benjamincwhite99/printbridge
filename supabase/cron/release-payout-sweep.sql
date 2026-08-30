-- FotosCraft — schedule the escrow auto-release sweep
--
-- ⚠ THIS FILE IS DELIBERATELY NOT A MIGRATION. Run it BY HAND in the Supabase
-- SQL editor, substituting the real secret below.
--
-- Migration 019 (prune-video-inputs) put its cron schedule in migrations/ with
-- a `<POLLER_SECRET_VALUE>` placeholder. That works only because a human
-- remembered to run it by hand instead; a plain `supabase db push` would have
-- scheduled a job that posts the literal placeholder, gets 401 from the
-- function's own secret check, and fails silently forever — the job exists, the
-- cron history shows it running, and nothing it was supposed to do happens.
-- For a sweep that PAYS PEOPLE, that failure mode is not acceptable, so this
-- one cannot be applied by accident.
--
-- WHAT IT DOES. release-payout?action=sweep pays out every commission whose
-- 14-day auto-release window has passed (jobs.auto_release_at, set by
-- jobs_start_release_clock in migration 035 when the maker marks the job
-- delivered or shipped). Without it, escrow is a one-way door: a buyer who
-- simply never clicks "confirm delivery" strands the maker's money forever, and
-- an unresponsive buyer is the DEFAULT end state of a finished job, not a rare
-- one.
--
-- BEFORE RUNNING THIS
--   1. supabase functions deploy release-payout --no-verify-jwt
--      (the flag is required — pg_cron sends no JWT; see the function header)
--   2. Prove the endpoint answers and is secret-gated:
--        curl -si -X POST -H 'x-release-secret: wrong' \
--          '<PROJECT_URL>/functions/v1/release-payout?action=sweep' | head -1
--      Expect 401. Then with the real secret, expect 200 and {"due":0,...} on a
--      system with nothing overdue — which is the correct first result, and is
--      also the ONLY way to tell "wired up" from "wired up wrong", because a
--      sweep with nothing to do and a sweep that cannot authenticate both look
--      like silence in the logs.

create extension if not exists pg_cron;
create extension if not exists pg_net;

select cron.unschedule('release-payout-sweep')
  where exists (select 1 from cron.job where jobname = 'release-payout-sweep');

-- 02:23 daily. Off the hour, and clear of 03:41 (prune-video-inputs) and 04:17
-- (prune-request-log) so a slow sweep never contends with them.
--
-- Daily rather than hourly on purpose: the window it enforces is fourteen days,
-- so the difference between paying a maker at 02:23 and paying them 23 hours
-- later is noise, and each extra run is another chance to hit Stripe during an
-- incident. The function caps itself at 50 jobs per run.
select cron.schedule(
  'release-payout-sweep',
  '23 2 * * *',
  $$
  select net.http_post(
    url := 'https://upzezsbapkcdpaezrmox.supabase.co/functions/v1/release-payout?action=sweep',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      -- SECURITY: never save the real secret back into this file. A secret
      -- committed on this line in 894cd72 had to be burned and rotated.
      'x-release-secret', '<POLLER_SECRET_VALUE>'
    ),
    body := '{}'::jsonb
  );
  $$
);

-- Verify:
--   select jobname, schedule, active from cron.job where jobname = 'release-payout-sweep';
--   select status, return_message, start_time
--     from cron.job_run_details
--    where jobid = (select jobid from cron.job where jobname = 'release-payout-sweep')
--    order by start_time desc limit 5;
--
-- cron.job_run_details only proves the HTTP request went OUT. To see what the
-- function actually did — and specifically to catch a 401 from a bad secret,
-- which cron reports as a successful POST:
--   select status_code, content from net._http_response order by created desc limit 1;
