-- Cleanup for the migration 010 verification run (checks #16 #17 #18).
--
-- Fourth of these, and the first that needed TWO probe accounts: 009 blocks
-- self-bidding, so proving the bid throttle fires requires a bidder who is not
-- the job owner. Neither jobs nor bids has a DELETE policy for the account that
-- wrote the row, so the cleanup has to come through a migration.
--
-- All probe rows are prefixed sec-probe- and all probe accounts use
-- @fotoscraft-test.invalid, which is what keeps these LIKE deletes safe.
--
-- Order: bids before jobs (the 003 decrement trigger updates the job row on
-- delete), and request_log before auth.users (the delete keys off the uid).
-- request_log has no FK to auth.users, so those rows would otherwise sit
-- orphaned until the daily prune_request_log cron caught them.

DELETE FROM request_log WHERE user_id IN (
  SELECT id FROM auth.users WHERE email LIKE 'sec-probe-%@fotoscraft-test.invalid'
);
DELETE FROM bids           WHERE job_id LIKE 'sec-probe-%';
DELETE FROM jobs           WHERE id     LIKE 'sec-probe-%';
DELETE FROM maker_profiles WHERE id IN (
  SELECT id FROM auth.users WHERE email LIKE 'sec-probe-%@fotoscraft-test.invalid'
);
DELETE FROM auth.users     WHERE email  LIKE 'sec-probe-%@fotoscraft-test.invalid';
