-- Cleanup for the 008/009 verification runs.
--
-- Same reason as the 007 cleanup: verify-security.sh and the manual end-to-end
-- test of the bidding gate have to create real rows to prove the trigger and
-- the RLS policy fire, and neither `jobs` nor `bids` has a DELETE policy for
-- the account that made them.
--
-- Order matters: bids reference jobs, and deleting a bid fires the 003
-- decrement trigger against a job row that must still exist.

DELETE FROM bids           WHERE job_id LIKE 'sec-probe-%';
DELETE FROM jobs           WHERE id     LIKE 'sec-probe-%';
DELETE FROM maker_profiles WHERE id IN (
  SELECT id FROM auth.users WHERE email LIKE 'sec-probe-%@fotoscraft-test.invalid'
);
DELETE FROM auth.users     WHERE email  LIKE 'sec-probe-%@fotoscraft-test.invalid';
