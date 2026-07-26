-- Cleanup for the browser end-to-end run of the bidding gate (008/009).
--
-- Third and last of these. The pattern is deliberate: proving a trigger or an
-- RLS policy actually fires requires writing real rows, and neither jobs nor
-- bids has a DELETE policy for the account that wrote them, so the cleanup has
-- to come through a migration. All probe rows are prefixed sec-probe- and all
-- probe accounts use @fotoscraft-test.invalid, which is what makes that safe.
--
-- Bids before jobs: the 003 decrement trigger updates the job row on delete.

DELETE FROM bids           WHERE job_id LIKE 'sec-probe-%';
DELETE FROM jobs           WHERE id     LIKE 'sec-probe-%';
DELETE FROM maker_profiles WHERE id IN (
  SELECT id FROM auth.users WHERE email LIKE 'sec-probe-%@fotoscraft-test.invalid'
);
DELETE FROM auth.users     WHERE email  LIKE 'sec-probe-%@fotoscraft-test.invalid';
