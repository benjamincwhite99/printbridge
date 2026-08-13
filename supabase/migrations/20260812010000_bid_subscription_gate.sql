-- FotosCraft — Migration 030: bidding requires a maker subscription
--
-- Phase 4, and the one that actually charges money for something. Migration 029
-- built the subscription mirror and `has_active_maker_sub()`; nothing called it.
-- This file arms the gate.
--
-- Enforced with a trigger rather than in the client for the same reason as
-- migration 008: bids are inserted straight through PostgREST from the browser,
-- so a client-side check is a suggestion. There is no edge function on this
-- path to put a gate in.
--
-- Three things happen here and THE ORDER IS PART OF THE DESIGN:
--   1. a kill switch, created and seeded first, so the trigger has something to
--      read the moment it exists;
--   2. the grandfather backfill, so every maker who already exists is exempt
--      BEFORE any gate can reject them;
--   3. the trigger.
-- Reverse 2 and 3 and the first statement after the trigger creation locks out
-- 100% of current supply. Supabase runs a migration file in one transaction, so
-- in practice these land together — the ordering is here so the file is still
-- correct if anyone ever runs it statement by statement, which is exactly what
-- happens during an incident.
--
-- WHY A KILL SWITCH RATHER THAN JUST TRUSTING THIS: this gate stands in front
-- of the supply side of a two-sided marketplace that currently has very little
-- of it. If it turns out to strangle bidding — a Stripe outage, a webhook bug
-- leaving real subscribers looking unsubscribed, or simply the discovery that
-- makers will not pay — the recovery must be ONE UPDATE by an operator, with no
-- migration to write, no review to wait for and no deploy to ship. A revert
-- that requires a code change is a revert that takes an hour we will not have.
--
--   update platform_flags set bid_requires_subscription = false where id = 1;
--
-- That is the whole runbook. Set it back to true when the cause is fixed.


-- ── 1. The kill switch ───────────────────────────────────────────────────────
--
-- A singleton table. `id int primary key default 1 check (id = 1)` is the
-- standard trick for "exactly one row, forever": the CHECK forbids any other
-- id, the primary key forbids a second copy of that id, and the default means
-- an operator can `insert into platform_flags default values` without knowing
-- the convention. The trigger can therefore read `where id = 1` and never
-- worry about which row it got.
--
-- Deliberately a table and not a GUC / app setting: a GUC needs a superuser and
-- a config reload, neither of which an operator holding only the Supabase
-- dashboard has. This is one UPDATE in the SQL editor.
create table if not exists platform_flags (
  id                        int primary key default 1 check (id = 1),
  bid_requires_subscription boolean not null default true
);

comment on table platform_flags is
  'Single-row operational kill switches. Not user data and not client-readable. Flip bid_requires_subscription to false to disable the bid subscription gate immediately, without a deploy.';

comment on column platform_flags.bid_requires_subscription is
  'When false, on_bid_subscription_gate lets every bid through. Intended for incident use — a Stripe outage or a webhook bug must not be able to halt the marketplace.';

-- Seed the row. `on conflict do nothing` so re-running this migration against a
-- database where an operator has ALREADY flipped the switch does not quietly
-- re-arm the gate underneath them — a migration that silently reverts live
-- operational state is the 003→004 mistake migration 009 exists to document.
insert into platform_flags (id, bid_requires_subscription)
values (1, true)
on conflict (id) do nothing;

-- RLS POSTURE, argued rather than copied.
--
-- Two layers, because they fail differently:
--
-- (a) The grants. This table is not user data and no client has any business
--     reading it, so anon and authenticated lose the privilege outright rather
--     than being left with a grant that RLS happens to neuter. Supabase's
--     default privileges hand ALL on new public tables to the API roles, so
--     without this REVOKE the flag would be world-readable at
--     GET /rest/v1/platform_flags — telling any scraper, in one unauthenticated
--     request, whether the paywall is currently switched off. That is precisely
--     the fact worth hiding during the incident when it is true.
--
-- (b) RLS on with ZERO policies. Redundant with (a) today, and kept because the
--     two are defeated by different mistakes: a future migration that re-grants
--     (or a `grant all on all tables in schema public` run by a helpful hand)
--     restores the privilege but not a policy, and RLS-with-no-policy still
--     denies every row to every non-owner. Same posture as request_log
--     (migration 006a), for the same reason.
--
-- Neither layer touches the read path that matters: bids_require_subscription()
-- is SECURITY DEFINER and reads this table as its owner, which bypasses RLS.
-- service_role bypasses RLS too, so an operator flipping the switch from the
-- Supabase SQL editor is unaffected.
revoke all on platform_flags from anon, authenticated;
alter table platform_flags enable row level security;


-- ── 2. Grandfather every maker who is already here ───────────────────────────
--
-- These makers signed up under a published "No monthly fees" promise. Charging
-- them retroactively — which is what arming the gate over an empty table does —
-- breaks the only real supply this marketplace has, and does it silently: their
-- next bid just starts failing with a message telling them to go and pay.
--
-- `plan = 'legacy'` exists in migration 029's CHECK for exactly this row shape:
--   status 'active'        — they may bid;
--   current_period_end NULL — no billing period, so has_active_maker_sub()'s
--                             period check passes them forever by design. This
--                             is the ONE case where "no expiry" is correct
--                             rather than a lost-webhook hazard, because there
--                             is no webhook that could ever arrive for them;
--   monthly_credits 0       — grandfathered on bidding, NOT on GPU spend. They
--                             buy credit packs like everyone else. Nothing here
--                             calls grant_subscription_credits, so this backfill
--                             cannot mint a single credit.
--
-- stripe_customer_id is NOT NULL and these makers have no Stripe customer, so
-- the sentinel below fills it. Deliberately NOT shaped like a Stripe id: every
-- real one starts `cus_`, so any code that passes this string to Stripe fails
-- immediately with resource_missing instead of doing something plausible with
-- someone else's customer. The alternative — dropping NOT NULL — would weaken
-- the column for the paid rows where it is genuinely required, to describe a
-- population that will never grow. Handlers that open a billing portal should
-- branch on `plan = 'legacy'`, not on this string.
--
-- `on conflict (user_id) do nothing` is what makes this safe to re-run and, more
-- importantly, what stops it clobbering a maker who has ALREADY subscribed for
-- real — downgrading a paying customer to a free legacy row would also silently
-- stop their monthly allowance, since the invoice handler keys off the plan.
--
-- Scope note: this covers makers existing AT MIGRATION TIME only. A profile
-- created one second after this runs is a new maker and must subscribe. That is
-- the intent — the promise was made to the people who took it.
insert into maker_subscriptions (
  user_id, stripe_customer_id, stripe_subscription_id,
  plan, status, current_period_end, cancel_at_period_end, monthly_credits
)
select p.id,
       'legacy:no-stripe-customer',
       null,
       'legacy',
       'active',
       null,
       false,
       0
  from maker_profiles p
on conflict (user_id) do nothing;

-- maker_profiles.id is `uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE
-- CASCADE` (supabase-setup.sql:8), the same key maker_subscriptions.user_id
-- references, so this SELECT cannot produce a row that violates the FK.


-- ── 3. The gate ──────────────────────────────────────────────────────────────
--
-- SECURITY DEFINER, and migration 029 is written to depend on it. That file
-- revokes EXECUTE on has_active_maker_sub() from anon and authenticated on
-- purpose — over PostgREST it would otherwise be an oracle answering "is this
-- user id a paying maker" for any id. A SECURITY DEFINER trigger executes as
-- its OWNER, so the nested call's privilege check is against the owner, not
-- against the authenticated client that inserted the bid, and no API-role grant
-- is needed. Make this SECURITY INVOKER and every bid fails with 42501
-- "permission denied for function has_active_maker_sub". Fix the trigger, do
-- not add the grant.
--
-- DEFINER is also what lets it read maker_subscriptions and platform_flags at
-- all: the first is select-own under RLS (a maker can see their own row, which
-- would be enough here, but only by accident) and the second has RLS with no
-- policies and no client grant.
--
-- search_path is pinned per migration 017. `public, pg_temp` rather than 008's
-- bare `public` — the credit RPCs (025 onward) settled on including pg_temp so
-- a temp-schema object cannot shadow an unqualified name, and this function
-- resolves three of them (platform_flags, has_active_maker_sub, and the raise).
create or replace function bids_require_subscription()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_required boolean;
begin
  select bid_requires_subscription into v_required
    from platform_flags where id = 1;

  -- Switch off: nothing else runs. Checked FIRST and cheaply, so an operator
  -- who flips it during an incident gets relief immediately and does not
  -- depend on maker_subscriptions being readable or even correct.
  --
  -- coalesce(..., true) — a MISSING flag row arms the gate rather than
  -- disabling it. Fail closed on absent configuration: the row can only be
  -- deleted by an owner-level connection, and someone with that access can
  -- disable the gate honestly with an UPDATE. A missing row silently switching
  -- the paywall off is the kind of failure nobody notices for a month; a
  -- missing row switching it ON is a loud outage fixed by one INSERT.
  if coalesce(v_required, true) is not true then
    return new;
  end if;

  if has_active_maker_sub(new.bidder_id) then
    return new;
  end if;

  -- The message text is a contract with the site copy that renders it (owned by
  -- another agent) — changing the wording is a coordinated change, not a typo
  -- fix. No ERRCODE, so this surfaces as P0001, matching migration 008's
  -- profile gate and 010's throttle.
  raise exception 'a maker subscription is required to bid'
    using hint = 'https://www.fotoscraft.com/makers.html#plans';
end;
$$;

comment on function bids_require_subscription() is
  'BEFORE INSERT gate on bids: rejects bidders without an active maker subscription unless platform_flags.bid_requires_subscription is false. SECURITY DEFINER is REQUIRED — has_active_maker_sub() is deliberately not executable by authenticated.';

-- ── THE TRIGGER NAME IS LOAD-BEARING ─────────────────────────────────────────
--
-- Postgres fires BEFORE ROW triggers on the same table and event in alphabetical
-- order of trigger name, and there are now three of them competing on
-- INSERT INTO bids. The required order, and what each name buys:
--
--   on_bid_set_bidder_name   (008)  no maker profile        -> "set up a maker profile"
--   on_bid_subscription_gate (here) profile, no subscription-> "subscription required"
--   on_bid_throttle          (010)  everything ok           -> burns the 1/min slot
--
-- VERIFIED, not assumed. The names were sorted in both C byte order and
-- en_US.UTF-8 and agree, which they must: the first pair diverges at 's[e]t' vs
-- 's[u]bscription' and the second at '[s]ubscription' vs '[t]hrottle', both
-- plain lowercase letters, so no collation's treatment of '_' or case can
-- reorder them. The full inventory on bids was checked across every .sql file in
-- the repo: the only other triggers are on_bid_insert (AFTER INSERT,
-- increment_bids_count) and on_bid_delete (AFTER DELETE), and neither competes
-- with a BEFORE trigger. Confirm on the live database with the query in §4.
--
-- WHY IT MATTERS, restating 010's own lesson one trigger later: put this AFTER
-- on_bid_throttle and an unsubscribed maker's rejected bid still consumes their
-- one-per-minute request_log slot, because 010's throttle INSERTs the slot row
-- before returning NEW and the rejection happens after. They then subscribe,
-- retry inside the same minute, and are told "one bid per minute — try again
-- shortly". The paywall's own error message would be replaced by an unrelated
-- one at the exact moment they have just paid us.
--
-- Putting it before on_bid_set_bidder_name is wrong in the milder direction: an
-- account with no maker profile at all would be told to buy a subscription
-- before being told to create the profile it needs anyway.
--
-- INSERT only, unlike 008's `BEFORE INSERT OR UPDATE OF bidder_id`. bids has no
-- UPDATE policy, so the UPDATE path is unreachable for clients; 008 covers it
-- because re-pointing a bid would carry a stale display NAME onto another
-- account, which is an impersonation shape. Re-pointing cannot manufacture
-- marketplace access the way an INSERT can. If an UPDATE policy is ever added
-- to bids, revisit this line and 008's together.
drop trigger if exists on_bid_subscription_gate on bids;
create trigger on_bid_subscription_gate
  before insert on bids
  for each row execute function bids_require_subscription();


-- ── 4. Verification ──────────────────────────────────────────────────────────
--
-- Trigger inventory and firing order, on the live database. This is the check
-- that the whole design rests on, so run it first:
--
--   select tgname, tgtype from pg_trigger
--    where tgrelid = 'bids'::regclass and not tgisinternal
--    order by tgname;
--
--   Expect, in this order: on_bid_delete, on_bid_insert,
--   on_bid_set_bidder_name, on_bid_subscription_gate, on_bid_throttle.
--   The two AFTER triggers sort in among them and do not matter; what matters
--   is that set_bidder_name < subscription_gate < throttle.
--
-- The rest need a signed-in session, not the anon key — bids has an INSERT
-- policy of `auth.uid() = bidder_id`, so an anon POST is refused by RLS before
-- any trigger runs and proves nothing. Use a real access token:
--
--   POST "$SUPABASE_URL/rest/v1/bids"
--     -H "apikey: $ANON" -H "Authorization: Bearer $USER_JWT"
--     -H 'content-type: application/json'
--     -d '{"job_id":"<an open job>","bidder_id":"<that user>","price":25,
--          "days":3,"bidder_name":"x"}'
--
-- (1) Maker WITH a profile and NO subscription:
--     expect 'a maker subscription is required to bid' with the makers.html
--     hint. Not "set up a maker profile" — that would mean §2's backfill or the
--     profile itself is missing.
--
-- (2) THE ORDERING PROOF — the rate-limit slot must NOT be consumed by a
--     rejected bid. Send request (1) TWICE inside the same clock minute. The
--     second response must be the SAME subscription message. If it comes back
--     'one bid per minute — try again shortly', on_bid_throttle ran before this
--     gate and the trigger names are wrong.
--
--     Confirm directly rather than inferring it from the message, as service
--     role, in the same minute:
--
--       select count(*) from request_log
--        where user_id = '<that user>' and action = 'bid'
--          and minute = date_trunc('minute', now());
--       -- must be 0. Any row means the throttle fired on a rejected bid.
--
--     Then check nothing else leaked: `select bids_count from jobs where
--     id = '<that job>'` must be unchanged (on_bid_insert is AFTER INSERT, so a
--     BEFORE rejection never reaches it) and no bid row exists.
--
-- (3) Grandfathered maker: any account with a maker_profiles row that predates
--     this migration bids successfully, first time. Also check the backfill
--     covered everyone —
--       select count(*) from maker_profiles p
--        where not exists (select 1 from maker_subscriptions s where s.user_id = p.id);
--       -- must be 0 immediately after this migration.
--
-- (4) Kill switch, both directions:
--       update platform_flags set bid_requires_subscription = false where id = 1;
--     -> the account from (1) can now bid (and NOW legitimately burns a throttle
--        slot, since it reached on_bid_throttle).
--       update platform_flags set bid_requires_subscription = true where id = 1;
--     -> rejected again. Leave it TRUE.
--
-- (5) The flag is not client-readable. With the published anon key:
--       curl -s "$SUPABASE_URL/rest/v1/platform_flags?select=*" \
--         -H "apikey: $ANON" -H "Authorization: Bearer $ANON"
--     Expect a permission error (42501), not `[]` and certainly not the row.
--     Repeat with a normal user's JWT — same result.
--
-- Clean up any probe bids and probe request_log rows in a follow-up migration,
-- per the house pattern of 20260726210000 / 20260731010000.
