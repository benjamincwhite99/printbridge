-- FotosCraft — cleanup for the migration 014 verification run (2026-07-27)
--
-- Eighth cleanup migration. Same reason as the previous seven: `jobs` and
-- `bids` have no DELETE policy and `auth.users` needs the service role, so the
-- accounts that wrote these rows cannot remove them.
--
-- This is the run that confirmed 014 is ENFORCING rather than merely applied:
-- verify-security.sh 29/29 with two throwaway accounts, #23 #24 #25 all having
-- gone red against the unfixed database first. #19 passing here is the
-- regression check that matters — it proves the decision NOT to blanket-pin
-- bids_count (see 014 section 2) left increment_bids_count() working.
--
-- Two accounts were needed because 009 blocks self-bidding, so #16 #19's bidder
-- cannot be the job owner.

-- The bid rides on the job's ON DELETE CASCADE (bids.job_id), so this removes
-- both #16's bid and #12's probe job.
DELETE FROM jobs WHERE id LIKE 'sec-probe-17851294%';

-- maker_profiles cascades from auth.users, so this clears #15's and #24/#25's
-- profile rows along with the accounts themselves.
DELETE FROM auth.users
 WHERE email LIKE 'sec-probe-17851294%@fotoscraft-test.invalid';

-- request_log slots the probes spent age out via the existing prune-request-log
-- cron (006a). Nothing to do.
