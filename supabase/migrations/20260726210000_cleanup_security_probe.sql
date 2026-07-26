-- Cleanup for the 007 verification run.
--
-- verify-security.sh's check #12 has to create a jobs row to then fail to
-- update, and `jobs` has no DELETE policy, so the row cannot be removed by the
-- account that made it. Same for the throwaway auth user the probes signed in
-- as. Both are removed here rather than left in the marketplace grid.
--
-- Jobs first: auth.users deletion sets jobs.owner_id to NULL rather than
-- cascading, so deleting the user first would strand the row un-attributable.

DELETE FROM jobs  WHERE id    LIKE 'sec-probe-%';
DELETE FROM auth.users WHERE email LIKE 'sec-probe-%@fotoscraft-test.invalid';
