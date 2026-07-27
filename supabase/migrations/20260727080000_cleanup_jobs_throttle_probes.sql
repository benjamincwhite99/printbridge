-- Cleanup for the migration 013 verification run (checks #21 #22).
--
-- Sixth of these. Same reason as the previous five: proving a trigger or a
-- CHECK actually fires requires writing real rows, and neither `jobs` nor
-- `bids` has a DELETE policy for the account that wrote them, so the cleanup
-- has to come through a migration.
--
-- #21 and #22 were written to create nothing of their own — #21 PATCHes #12's
-- existing row and #22's insert is refused by the throttle. What this file
-- removes is #12's probe job, the bid #16 left on it, and the two throwaway
-- accounts the run signed up (`sec-probe-<ts>-1` and `-2`; the second exists
-- because 009 blocks self-bidding, so the bidder cannot be the job owner).
--
-- Same ordering rules as the previous five: request_log before auth.users (the
-- delete keys off the uid), bids before jobs (the 003 decrement trigger updates
-- the job row on delete, and as of 012 it actually works).
--
-- All probe rows are prefixed sec-probe- and all probe accounts use
-- @fotoscraft-test.invalid, which is what keeps these LIKE deletes safe.

DELETE FROM request_log WHERE user_id IN (
  SELECT id FROM auth.users WHERE email LIKE 'sec-probe-%@fotoscraft-test.invalid'
);
DELETE FROM bids           WHERE job_id LIKE 'sec-probe-%';
DELETE FROM jobs           WHERE id     LIKE 'sec-probe-%';
DELETE FROM maker_profiles WHERE id IN (
  SELECT id FROM auth.users WHERE email LIKE 'sec-probe-%@fotoscraft-test.invalid'
);
DELETE FROM auth.users     WHERE email  LIKE 'sec-probe-%@fotoscraft-test.invalid';
