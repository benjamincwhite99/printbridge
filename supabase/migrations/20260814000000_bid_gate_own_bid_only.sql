-- FotosCraft — Migration 032: the bid subscription gate must only ever
-- adjudicate the CALLER'S OWN bid
--
-- Migration 030 armed `bids_require_subscription()` and, in its header, made a
-- claim that turns out to be false:
--
--   "an anon POST is refused by RLS before any trigger runs and proves
--    nothing"
--
-- That is backwards. In Postgres, a BEFORE ROW trigger on INSERT fires and can
-- both inspect and raise on the candidate row BEFORE the table's RLS INSERT
-- policy WITH CHECK is evaluated against it — RLS is enforced as part of the
-- insert machinery, downstream of whatever a BEFORE ROW trigger already did to
-- (or with) NEW. The trigger does not need the row to be insertable to run; it
-- only needs the statement to reach the row-processing stage, which happens for
-- any role holding the table-level INSERT privilege, RLS-visible or not.
--
-- CONFIRMED against production with the published anon key, before writing
-- this file, exactly the probe 030 said proved nothing:
--
--   POST /rest/v1/bids
--   {"job_id":"pb-u-msfl6tt2","bidder_id":"00000000-0000-0000-0000-000000000000",
--    "price":25,"days_estimate":3}
--   -> {"code":"P0001","hint":"https://www.fotoscraft.com/makers.html",
--       "message":"set up a maker profile before bidding"}
--
-- The trigger ran, read a row keyed on a bidder_id the caller does not own and
-- cannot authenticate as, and answered. RLS never got a turn — the statement
-- aborted on the RAISE EXCEPTION first. Whoever re-derives 030's premise next
-- must not conclude anon traffic is inert on this path; it is not, and this
-- migration exists because it is not.
--
-- WHY THIS IS DORMANT TODAY BUT LIVE THE MOMENT SOMEONE ARMS THE GATE.
-- With `platform_flags.bid_requires_subscription = false` (migration 031's
-- shipped state, correct for as long as Stripe stays in test mode) every call
-- returns NEW at the coalesce check and the three-way split below never
-- happens. The instant an operator runs 031's own "TO ARM AT GO-LIVE" line —
-- `update platform_flags set bid_requires_subscription = true where id = 1`,
-- with no deploy and no review — this reopens. For ANY user id, chosen freely
-- by whoever is asking, one anonymous POST distinguishes three outcomes:
--
--   "set up a maker profile before bidding"    -> no maker_profiles row
--   "a maker subscription is required to bid"  -> has a profile, not paid up
--   an RLS/permission refusal                  -> has a profile AND is paid up
--
-- That third bucket turns private billing state — whether a specific person is
-- a paying customer — into a fact anyone holding the published anon key can
-- pull for any user id, at zero cost: a rejected INSERT aborts the whole
-- statement, so migration 010's throttle row rolls back with it and this oracle
-- cannot even be rate-limited by the mechanism that would normally rate-limit
-- bidding.
--
-- This is the EXACT oracle migration 029 refuses to create. Its "Grants: why
-- authenticated does NOT get EXECUTE" section (029 §2, the block ending in the
-- two REVOKE/GRANT statements) spends roughly thirty lines establishing that
-- `has_active_maker_sub(uuid)` must never be reachable by anon or authenticated
-- because PostgREST would expose it as `POST /rest/v1/rpc/has_active_maker_sub`
-- and hand any caller a paying/not-paying answer for any user id. Nobody
-- granted EXECUTE on it — 029's revoke stands untouched. What happened instead
-- is that 030's trigger calls that same function, as SECURITY DEFINER, on
-- behalf of whatever `bidder_id` a client puts in the row — and a client can
-- put ANY bidder_id in the row, because the identity check that would stop
-- that (the `auth.uid() = bidder_id` clause of the "Auth insert" RLS policy,
-- migration 009) has not run yet. The direct door is locked; this migration
-- closes the side door onto the same room.
--
-- THE FIX: the gate may only adjudicate a bid the caller could actually get
-- inserted, i.e. their own. For any other candidate row it must return NEW
-- unchanged and let the RLS policy that runs next produce its ordinary,
-- uniform denial — the same denial an anonymous caller or an impersonation
-- attempt already gets today for a hundred other reasons, carrying no
-- information about the target account's billing state.
--
-- THE SUBTLETY THIS MUST GET RIGHT, and the one the production probe above
-- actually exercises: an anonymous request carries no `sub` claim at all, so
-- `auth.uid()` evaluates to NULL, not to some sentinel. A guard written as
--
--   if (select auth.uid()) is not null and (select auth.uid()) <> new.bidder_id
--   then return new; end if;
--
-- leaves the anon oracle wide open, because ordinary `<>` against NULL yields
-- NULL, the first conjunct is false, and the whole condition is false — the
-- gate proceeds to adjudicate a row the anonymous caller could never have
-- inserted anyway. The guard below uses `IS DISTINCT FROM`, which is the one
-- comparison operator in SQL that treats NULL as a value rather than as
-- "unknown": `NULL IS DISTINCT FROM <anything non-null>` is TRUE, so an anon
-- request (auth.uid() NULL) always takes the early return, exactly like a
-- signed-in caller naming someone else's bidder_id does.
--
-- CONSEQUENCE THAT MUST BE STATED PLAINLY, not discovered later by someone
-- building a server-side bid path: `auth.uid()` is ALSO NULL for a connection
-- authenticated as `service_role` — there is no `sub` claim to read there
-- either. Under this guard, `(select auth.uid()) is distinct from new.bidder_id`
-- is therefore true for essentially any service-role INSERT into `bids`, and
-- the subscription gate returns NEW without ever checking
-- `has_active_maker_sub()`. This is a deliberate trust-boundary decision, not
-- an oversight: service_role already bypasses RLS entirely (it is the role
-- every other gate in this file trusts to flip `platform_flags` by hand — see
-- 030 §1's runbook), so it could already insert an unpaid maker's bid by
-- writing straight to the table regardless of what this trigger does. But say
-- it here where the next reader will look: if a server-side bid path is ever
-- built (an edge function, an admin tool, a support script) that runs as
-- service_role, IT MUST CALL `has_active_maker_sub()` ITSELF before inserting.
-- This trigger provides zero protection on that path. It never did for
-- service_role — RLS bypass already meant that — but before this migration the
-- gate at least still RAN for a service-role insert; after it, that is no
-- longer even nominally true, and nobody should assume otherwise.
--
-- EVERYTHING ELSE IS UNCHANGED. `create or replace function`, same name, same
-- signature, same SECURITY DEFINER (still required — has_active_maker_sub()
-- still has no EXECUTE grant for the API roles, per 029 §2), same
-- `set search_path = public, pg_temp` (per migration 017; this function still
-- resolves platform_flags, has_active_maker_sub, and the bare RAISE
-- unqualified). The trigger itself is NOT touched — its name
-- (`on_bid_subscription_gate`) and therefore its alphabetical firing position
-- between `on_bid_set_bidder_name` and `on_bid_throttle` (030's "THE TRIGGER
-- NAME IS LOAD-BEARING" section) is exactly as fragile as before, and
-- `CREATE OR REPLACE FUNCTION` cannot disturb it — only `DROP TRIGGER` /
-- `CREATE TRIGGER` could, and this file does neither.
create or replace function bids_require_subscription()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_required boolean;
begin
  -- ── Own-bid guard (migration 032) ──────────────────────────────────────
  -- Checked first, before this function reads ANY table, because it is the
  -- cheapest possible test and because the whole point is to stop this
  -- function from saying anything at all about a bidder_id that is not the
  -- caller's own. `IS DISTINCT FROM` rather than `<>` so that an anonymous
  -- caller (auth.uid() NULL, no `sub` claim) takes this branch exactly like a
  -- signed-in caller naming someone else's id does — see this file's header
  -- for why plain `<>` would leave NULL comparisons falling through.
  --
  -- Do not "simplify" this back to `<>` or to `auth.uid() is not null and
  -- auth.uid() <> new.bidder_id` — both reopen the anon oracle this migration
  -- exists to close. Do not add a NULL-only special case either; the risk is
  -- not "NULL specifically", it is "any bidder_id this connection did not
  -- authenticate as", and IS DISTINCT FROM covers both the NULL case and the
  -- impersonation-attempt case with one comparison.
  --
  -- A row that takes this branch is returned to the caller UNCHANGED. It is
  -- not rejected here — RLS is what rejects it next (migration 009's "Auth
  -- insert" policy: `auth.uid() IS NOT NULL AND auth.uid() = bidder_id AND
  -- NOT EXISTS (...)`), and RLS's denial carries no information about the
  -- target bidder_id's maker profile or subscription status. That uniformity
  -- is the fix; do not attach a hint or a distinguishing message to this
  -- branch, which would just rebuild the oracle one field over.
  if (select auth.uid()) is distinct from new.bidder_id then
    return new;
  end if;

  select bid_requires_subscription into v_required
    from platform_flags where id = 1;

  -- Switch off: nothing else runs. Checked cheaply and early (now second,
  -- after the identity guard above, which is cheaper still and must run
  -- first regardless of the flag), so an operator who flips it during an
  -- incident gets relief immediately and does not depend on
  -- maker_subscriptions being readable or even correct.
  --
  -- coalesce(..., true) — a MISSING flag row arms the gate rather than
  -- disabling it. Fail closed on absent configuration: the row can only be
  -- deleted by an owner-level connection, and someone with that access can
  -- disable the gate honestly with an UPDATE. A missing row silently
  -- switching the paywall off is the kind of failure nobody notices for a
  -- month; a missing row switching it ON is a loud outage fixed by one
  -- INSERT.
  if coalesce(v_required, true) is not true then
    return new;
  end if;

  -- Reached only when auth.uid() = new.bidder_id, i.e. the caller is asking
  -- about their own account. has_active_maker_sub() is still SECURITY
  -- DEFINER-only (029 §2's revoke is untouched by this file) but that no
  -- longer matters for what this call can be made to reveal about anyone
  -- else, because it is now structurally impossible to reach this line with
  -- a bidder_id other than the caller's own.
  if has_active_maker_sub(new.bidder_id) then
    return new;
  end if;

  -- The message text is a contract with the site copy that renders it (owned
  -- by another agent) — changing the wording is a coordinated change, not a
  -- typo fix. No ERRCODE, so this surfaces as P0001, matching migration 008's
  -- profile gate and 010's throttle. Unchanged from 030.
  raise exception 'a maker subscription is required to bid'
    using hint = 'https://www.fotoscraft.com/makers.html#plans';
end;
$$;

comment on function bids_require_subscription() is
  'BEFORE INSERT gate on bids: rejects bidders without an active maker subscription unless platform_flags.bid_requires_subscription is false. Adjudicates ONLY a candidate row whose bidder_id equals (select auth.uid()) (migration 032) — for any other row, including every anonymous request, it returns NEW unchanged and lets RLS''s uniform denial run instead, so this function can never be used as an oracle for a bidder_id the caller does not own. SECURITY DEFINER is REQUIRED — has_active_maker_sub() is deliberately not executable by authenticated. service_role connections have no auth.uid() and therefore always take the early return; a service-role bid path must call has_active_maker_sub() itself.';


-- ── Verification ──────────────────────────────────────────────────────────
--
-- This check is only meaningful with the gate ARMED. As of migration 031 the
-- shipped value of `platform_flags.bid_requires_subscription` is FALSE
-- (Stripe still in test mode), and with it false every path below — the old
-- oracle and this fix alike — returns NEW immediately at the coalesce check,
-- before either the old bug or this migration's guard can be observed. Arm it
-- first, in a scratch/staging database or in a maintenance window, never
-- against production for this test alone:
--
--   update platform_flags set bid_requires_subscription = true where id = 1;
--
-- Then, with the PUBLISHED anon key — no Authorization bearer beyond the
-- anon JWT itself, exactly the probe cited in this file's header — pick any
-- user id known to have an active subscription (or the all-zero UUID, which
-- has neither a profile nor a subscription and is what production was probed
-- with above):
--
--   curl -si "$SUPABASE_URL/rest/v1/bids" \
--     -X POST \
--     -H "apikey: $ANON" -H "Authorization: Bearer $ANON" \
--     -H "content-type: application/json" -H "Prefer: return=representation" \
--     -d '{"job_id":"<any existing job id>",
--          "bidder_id":"00000000-0000-0000-0000-000000000000",
--          "price":25,"days_estimate":3}'
--
-- BEFORE this migration: P0001 with message 'set up a maker profile before
-- bidding' (or the subscription message, for a real subscribed-user id) —
-- the trigger ran and answered.
--
-- AFTER this migration: an RLS / permission denial (PostgREST reports this as
-- a 401/403 with a message to the effect of "new row violates row-level
-- security policy for table \"bids\""), regardless of which of the three
-- states the target bidder_id is actually in. If the response is EVER the
-- P0001 subscription message, or the P0001 profile message, for an anonymous
-- caller, this migration did not take — re-check that 032 actually replaced
-- the function Supabase is running (`select prosrc from pg_proc where
-- proname = 'bids_require_subscription'` should contain the `is distinct
-- from` guard) rather than an older cached definition.
--
-- Repeat once more as a SIGNED-IN user naming a bidder_id that is NOT their
-- own (still someone else's real, subscribed account if one exists) — same
-- expectation, RLS denial, not a P0001 message, since `auth.uid() <>
-- new.bidder_id` also takes the early return.
--
-- Then confirm the legitimate path is untouched: a signed-in maker POSTing a
-- bid with `bidder_id` equal to their OWN `auth.uid()` gets exactly 030's
-- original three outcomes (profile-missing P0001, subscription-required
-- P0001 with the makers.html hint, or success) depending on their own
-- maker_profiles / maker_subscriptions state — nothing in this migration
-- changes that path's behaviour.
--
-- Leave the flag as you found it when done — put it back to FALSE if this was
-- run anywhere near production data:
--
--   update platform_flags set bid_requires_subscription = false where id = 1;
--
-- Clean up any probe bids and probe request_log rows in a follow-up
-- migration, per the house pattern of 20260726210000 / 20260731010000.
