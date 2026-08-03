-- FotosCraft — Migration 026: actually revoke the credit RPCs from the API roles
--
-- Migration 025 tried to lock these down with:
--
--   revoke all on function grant_generation_credits(uuid, int, text) from public;
--   grant execute on function grant_generation_credits(uuid, int, text) to service_role;
--
-- That is not enough on Supabase, and the gap is exploitable. Supabase ships
-- `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon,
-- authenticated, service_role`, so the moment 025 created these functions the
-- API roles received EXECUTE **explicitly**. `REVOKE ... FROM PUBLIC` removes
-- the implicit PUBLIC grant and does nothing to an explicit per-role grant.
--
-- Confirmed against production on 2026-08-03, before this migration: POSTing
-- `/rest/v1/rpc/grant_generation_credits` with nothing but the anon key — which
-- is published in site/config.js and is meant to be public — ran the function
-- and failed on a foreign key, not on permissions. With a real user id it would
-- have minted that account free reconstructions at ~$1.20 of our compute each.
-- `consume_generation_credit` was equally reachable.
--
-- The local Postgres these were tested against did not reproduce it, because the
-- test bootstrap replicated Supabase's default privileges on TABLES but not on
-- FUNCTIONS. A permission test is only as good as the grants it inherits; the
-- REST probe in the verification block below is the one that actually proves it.

revoke execute on function grant_generation_credits(uuid, int, text)
  from anon, authenticated, public;
revoke execute on function consume_generation_credit(uuid, text)
  from anon, authenticated, public;
revoke execute on function refund_generation_credit(uuid, text)
  from anon, authenticated, public;

-- Belt and braces: future functions in this schema do not get handed to the API
-- roles by default either. Existing ones are unaffected by this, which is why
-- the explicit revokes above are still required.
alter default privileges in schema public revoke execute on functions from anon, authenticated;

-- service_role is the only caller. It bypasses RLS and is never exposed to a
-- browser; every legitimate call comes from an edge function holding the
-- service key.
grant execute on function grant_generation_credits(uuid, int, text) to service_role;
grant execute on function consume_generation_credit(uuid, text) to service_role;
grant execute on function refund_generation_credit(uuid, text) to service_role;

-- Verify from a shell, not from psql — psql connects as the owner and will
-- happily execute all three. The only test that means anything uses the public
-- anon key over PostgREST and must come back 42501 "permission denied":
--
--   curl -s -X POST "$SUPABASE_URL/rest/v1/rpc/grant_generation_credits" \
--     -H "apikey: $ANON" -H "Authorization: Bearer $ANON" \
--     -H 'content-type: application/json' \
--     -d '{"p_user_id":"<a real user id>","p_quantity":99,"p_stripe_session_id":"probe"}'
