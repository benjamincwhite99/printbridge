-- FotosCraft — cleanup for the first full end-to-end verification run (2026-07-30)
--
-- Tenth cleanup migration, same reason as the previous nine: `jobs` and `bids`
-- have no DELETE policy and `auth.users` needs the service role, so the accounts
-- that wrote these rows cannot remove them.
--
-- This run is the one the launch checklist has been waiting on since June
-- (HANDOFF.md "End-to-end test", STRATEGY.md task #12). It drove the real site
-- in a browser with two accounts and walked the whole loop:
--
--   commission -> bid -> accept -> Stripe checkout (sandbox, 4242) -> webhook
--   -> in_progress -> maker downloads the signed file -> delivered -> complete
--
-- Everything on the money path held. The webhook is registered and working
-- (we_1Tz3QPJyxvg6iKfnuW8EbFCr): it set paid_at, stripe_session_id,
-- accepted_maker_id and status=in_progress, and mailed the hired maker a signed
-- 7-day download link. All three transactional emails were delivered and
-- rendered. verify-security.sh reported 36/36 with both accounts and
-- FC_ALLOW_WRITE_PROBES=1.
--
-- Note for the record: the commit message on d173fd5 saying the Stripe webhook
-- destination "has never been registered" is stale. It is registered, the
-- signing secret is set, and a bogus signature is refused with 400.
--
-- Two rows to remove.
--
--   pb-u-ms86ah6k        the E2E commission (status=complete, paid). Its bid
--                        from "E2E Test Print Shop" rides the ON DELETE CASCADE
--                        on bids.job_id.
--   sec-probe-1785456338 left by this run's verify-security.sh, named by #25's
--                        and #19's "clean up with:" hints. Its "probe bidder"
--                        bid cascades the same way.

DELETE FROM jobs WHERE id = 'pb-u-ms86ah6k';
DELETE FROM jobs WHERE id = 'sec-probe-1785456338';

-- maker_profiles cascades from auth.users, so this clears the "E2E Test Print
-- Shop" profile along with the two throwaway accounts.
--
-- These two are real addresses (Gmail + aliases), unlike the usual
-- @fotoscraft-test.invalid probes — they had to be deliverable so the
-- notify-bid-placed / notify-bid-accepted / webhook emails could be confirmed
-- as actually arriving rather than merely returning 200.
DELETE FROM auth.users
 WHERE email IN (
   'benjamincwhite99+fcbuyer@gmail.com',
   'benjamincwhite99+fcmaker@gmail.com'
 );

-- The uploaded print file at
--   job-files/ee19c12e-37fb-44a4-b05b-0098d54c4e4c/pb-u-ms86ah6k/model.glb
-- is a Storage object, not a table row, so it is NOT removed by this migration.
-- Delete it from the Storage browser, or with the service-role key:
--   supabase storage rm ss:///job-files/ee19c12e-37fb-44a4-b05b-0098d54c4e4c --recursive
--
-- request_log slots the probes spent age out via the existing prune-request-log
-- cron (006a). Nothing to do.
