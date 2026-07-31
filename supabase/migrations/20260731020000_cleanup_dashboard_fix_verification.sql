-- FotosCraft — cleanup for the dashboard duplicate-render fix verification (2026-07-30)
--
-- Eleventh cleanup migration, same reason as the previous ten: `jobs` has no
-- DELETE policy and `auth.users` needs the service role.
--
-- One throwaway account and one job existed only to prove the dashboard.js fix
-- in commit 4df8a88 actually works in production. The bug needed a signed-in
-- user with at least one commission to be observable at all, so it could not be
-- verified against an empty database.
--
-- Result: 1 job row -> 1 rendered card, through the same modal sign-in path that
-- previously rendered it three times, and the count held at 1 across three
-- consecutive sign-out/sign-in cycles (the old bug compounded — one bid was seen
-- rendered ten times by the end of a session).
--
-- No Storage object to remove: the job was inserted directly, with no file upload.

DELETE FROM jobs WHERE id = 'pb-u-verifyms87hvld';

DELETE FROM auth.users WHERE email = 'benjamincwhite99+fcverify@gmail.com';
