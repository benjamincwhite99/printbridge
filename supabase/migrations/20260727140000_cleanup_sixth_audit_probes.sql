-- FotosCraft — cleanup for the sixth audit's verification run (2026-07-27)
--
-- Ninth cleanup migration. Same reason as the previous eight: `jobs` and `bids`
-- have no DELETE policy and `auth.users` needs the service role, so the accounts
-- that wrote these rows cannot remove them.
--
-- This is the run that confirmed 015 and 016 are ENFORCING rather than merely
-- applied: verify-security.sh 32/32 with two throwaway accounts and
-- FC_ALLOW_WRITE_PROBES=1.
--
-- The two checks this run existed for:
--
--   #27  went RED against production first, naming the exact cause ("reached
--        the NOT NULL check, so jobs RLS was never consulted"), then green once
--        015 landed. Anon INSERT/UPDATE/DELETE through public_jobs all return
--        42501 now, and SELECT still returns 200 — the marketplace read that
--        the view exists for is untouched.
--   #28  green: a bidder gets no row from `jobs` at all. Confirmed separately
--        against the real product path — as the bidder, public_jobs returns the
--        title/status/accepted_bid_id the My-bids card needs, and `jobs`
--        returns [] for file_url because they are not the accepted maker, which
--        is exactly when the download button is not rendered.
--
-- #19 passing here is the regression check that matters, for the same reason it
-- mattered in the 014 run: dropping "Bidder reads job bid on" touches the bid
-- read path, and #19 is what proves increment_bids_count() still works. It
-- reported bids_count = 1 against one real bid.
--
-- Two accounts were needed because 009 blocks self-bidding, so #16 #19's bidder
-- cannot be the job owner.

-- The bid rides on the job's ON DELETE CASCADE (bids.job_id), so this removes
-- both #16's bid and #12's probe job.
DELETE FROM jobs WHERE id LIKE 'sec-probe-17851319%';

-- maker_profiles cascades from auth.users, so this clears #15's and #24/#25's
-- profile rows along with the accounts themselves.
DELETE FROM auth.users
 WHERE email LIKE 'sec-probe-17851319%@fotoscraft-test.invalid';

-- request_log slots the probes spent age out via the existing prune-request-log
-- cron (006a). Nothing to do.
