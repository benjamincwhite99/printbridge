-- FotosCraft — cleanup for the shipping-address E2E verification run (2026-08-02)
--
-- Verified migration 024 (job_shipments) end to end in a real browser against
-- production: physical-print bid -> accept -> Stripe checkout now collects a
-- shipping address + phone -> webhook persists it to job_shipments -> hired
-- maker's dashboard shows the "ship to" block -> maker records carrier/tracking
-- via mark-shipped -> buyer sees tracking and confirms delivery -> complete.
-- Every step matched the design in migration 024's own commit message.
--
-- Same cleanup shape as 20260731010000: `jobs`/`bids` have no DELETE policy
-- and `auth.users` needs the service role, so the accounts that wrote these
-- rows cannot remove them themselves.
--
-- One row to remove:
--
--   pb-u-mscdzfb7   the E2E commission (status=complete, paid, shipped). Its
--                   bid from "FC E2E Test Print Shop" cascades on
--                   bids.job_id, and its job_shipments row cascades on
--                   job_shipments.job_id (both ON DELETE CASCADE to jobs.id).

DELETE FROM jobs WHERE id = 'pb-u-mscdzfb7';

-- maker_profiles cascades from auth.users, so this also clears the
-- "FC E2E Test Print Shop" profile along with the two throwaway accounts.
DELETE FROM auth.users
 WHERE email IN (
   'benjamincwhite99+fcbuyer2@gmail.com',
   'benjamincwhite99+fcmaker2@gmail.com'
 );

-- The uploaded print file at
--   job-files/d7578238-a587-4142-9c8c-9621414ed1cb/pb-u-mscdzfb7/model.stl
-- (a 1KB test_cube.stl) is a Storage object, not a table row, so it is NOT
-- removed by this migration. Delete it from the Storage browser, or with the
-- service-role key:
--   supabase storage rm ss:///job-files/d7578238-a587-4142-9c8c-9621414ed1cb --recursive
