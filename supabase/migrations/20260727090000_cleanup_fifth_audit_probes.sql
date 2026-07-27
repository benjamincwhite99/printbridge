-- FotosCraft — cleanup for the fifth audit's verification run (2026-07-27)
--
-- Seventh cleanup migration, same pattern as the previous six: `jobs` has no
-- DELETE policy and `auth.users` needs the service role, so the account that
-- wrote these rows cannot remove them itself. Everything reachable from the
-- probe session was already removed live (the maker_profiles row via its
-- "Own profile" FOR ALL policy; the job row's display fields via "Owner
-- update"), so this file only closes out what RLS put out of reach.
--
-- What the probes proved, for the record:
--   * jobs.created_at and jobs.bids_count are client-settable — the row below
--     was inserted with created_at = 2020-01-01 and bids_count = 99999 and
--     showed up in public_jobs, which is the anonymous marketplace grid.
--     Dated to the PAST deliberately: a future date would have pinned it to
--     the top of the live storefront for as long as it existed.
--   * maker_profiles accepted a 20 000-character `region` and a 500-element
--     `materials` array. That row is already deleted.
--
-- One account, one job row. Prefixed `sec-probe-` on a @fotoscraft-test.invalid
-- address so the LIKE stays safe, per the convention set in the 07-26 pass.

DELETE FROM jobs WHERE id = 'sec-probe-createdat-1';

-- maker_profiles cascades from auth.users, and the row is already gone; the
-- DELETE below is what actually removes the throwaway account.
DELETE FROM auth.users WHERE email LIKE 'sec-probe-pwpolicy%@fotoscraft-test.invalid';

-- request_log rows the probe's inserts spent (the 013 throttle) age out on
-- their own via the existing prune-request-log cron, so nothing to do here.
