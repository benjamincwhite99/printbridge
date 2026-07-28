-- FotosCraft — Migration 017: pin search_path on the two functions that lack it
--
-- Raised by the Supabase database linter (0011_function_search_path_mutable)
-- during the eighth audit pass (2026-07-28). Neither is a live hole. This is
-- hygiene, and the honest reason to apply it is stated below rather than
-- dressed up — every other function in this schema carries
-- `SET search_path = public`, and these two being the exceptions means the next
-- audit has to re-derive why the linter is wrong instead of reading one line.
--
-- No deploy-ordering hazard, unlike 006a/006b and 016: this changes nothing any
-- client can observe, so it can go before or after a site deploy.
--
-- ALTER rather than CREATE OR REPLACE on purpose. Restating either body would
-- mean keeping a third copy of it in sync — `jobs_guard_maker_update` is
-- already defined twice (007 §3, then replaced by 014 §2) and a migration that
-- silently reverts a later definition is exactly the 003→004 mistake migration
-- 009 exists to document. ALTER touches proconfig and nothing else.


-- ── 1. jobs_guard_maker_update (007 §3, replaced by 014 §2) ─────────────────
--
-- The trigger that stops a buyer writing paid_at / stripe_session_id /
-- accepted_maker_id on their own job — i.e. declaring themselves paid and
-- getting a maker to print for free. The most load-bearing function in the
-- schema, and one of only two without the setting.
--
-- WHY IT IS NOT EXPLOITABLE TODAY, so nobody re-escalates this later: it is
-- SECURITY INVOKER (neither 007 nor 014 gives it a DEFINER clause), so it
-- already runs with the caller's own privileges rather than the owner's — the
-- privilege-escalation shape the linter is really warning about needs DEFINER.
-- And the only external call in the body is auth.uid(), which is already
-- schema-qualified; there is no unqualified name left for a shadowing object in
-- an earlier schema to capture.

ALTER FUNCTION public.jobs_guard_maker_update() SET search_path = public;


-- ── 2. prune_request_log (006a) ────────────────────────────────────────────
--
-- `DELETE FROM request_log WHERE minute < now() - interval '1 day'`, fired by
-- pg_cron job `prune-request-log` at 04:17 daily. Also unexploitable: pg_cron
-- runs it under the job owner's own search_path, which no client can influence,
-- and the body has no dynamic SQL.
--
-- One real side effect worth recording, since it is the only reason NOT to do
-- this to a LANGUAGE sql function: a SET clause makes a SQL function
-- non-inlinable. Irrelevant here — this one RETURNS void and is invoked
-- standalone by cron, never in a query plan that inlining could help.

ALTER FUNCTION public.prune_request_log() SET search_path = public;


-- ── 3. Verification ────────────────────────────────────────────────────────
-- No verify-security.sh check: proconfig lives in pg_proc, which PostgREST does
-- not expose, so there is no client-reachable probe the way #27/#28 have one.
-- The linter itself is the check — re-run it and both warnings should be gone.
-- Directly:
--   SELECT proname, proconfig FROM pg_proc
--    WHERE proname IN ('jobs_guard_maker_update','prune_request_log');
--   -- expect {search_path=public} on both, not NULL
