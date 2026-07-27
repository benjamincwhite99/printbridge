-- Cleanup for the migration 012 verification run (check #19).
--
-- Fifth of these, and the first needing THREE accounts: proving the counter
-- trigger fires needs a bid inserted *after* the fix, and accounts 1 and 2 had
-- both spent their one-bid-per-job on the pre-fix run, so a third bidder was
-- the only way to watch bids_count move 1 -> 2 live.
--
-- Same ordering rules as the previous four: request_log before auth.users (the
-- delete keys off the uid), bids before jobs (the 003 decrement trigger updates
-- the job row on delete — and as of 012 that trigger finally works, so this
-- DELETE now actually decrements on its way through).

DELETE FROM request_log WHERE user_id IN (
  SELECT id FROM auth.users WHERE email LIKE 'sec-probe-%@fotoscraft-test.invalid'
);
DELETE FROM bids           WHERE job_id LIKE 'sec-probe-%';
DELETE FROM jobs           WHERE id     LIKE 'sec-probe-%';
DELETE FROM maker_profiles WHERE id IN (
  SELECT id FROM auth.users WHERE email LIKE 'sec-probe-%@fotoscraft-test.invalid'
);
DELETE FROM auth.users     WHERE email  LIKE 'sec-probe-%@fotoscraft-test.invalid';
