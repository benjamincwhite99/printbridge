-- FotosCraft — Migration 034: maker payouts (Stripe Connect, escrow model)
--
-- WHAT THIS CLOSES. Until now there was no way to pay a maker at all: no
-- connected accounts, no transfers, no payout table, no payout UI. Meanwhile
-- `site/terms.html` ("For makers") has been promising, in production, that
--
--   "You receive the full price you quoted, shown in your dashboard."
--
-- That promise had no mechanism behind it. The platform collected bid + fee and
-- owed the maker by hand. This migration is the storage half of the fix.
--
-- THE MODEL IS SEPARATE CHARGES + TRANSFERS, NOT DESTINATION CHARGES.
-- The buyer pays the PLATFORM. Funds sit on the platform balance and become the
-- maker's only when the buyer confirms delivery (or the auto-release window
-- below expires). That choice is what makes buyer protection real: on a refund
-- or dispute the money has not left, so a clawback is a decision rather than a
-- collection problem against a maker who has already been paid and spent it.
--
-- The 8% platform fee is NOT deducted from the maker. It is added on top at
-- checkout as its own line item (create-checkout-session), which is why the
-- terms sentence above says "the full price you quoted" and why the transfer
-- amount here is `bids.price`, not `bids.price * (1 - fee)`. If that ever
-- changes, the terms copy changes in the same commit.

begin;

-- ── 1. Connected accounts ────────────────────────────────────────────────
--
-- One Stripe connected account per maker. The three booleans are a MIRROR of
-- Stripe's own account state, refreshed by the `account.updated` webhook — they
-- are never authoritative and must never be written by a client. Same posture as
-- `maker_subscriptions` (migration 20260812000000) and `job_shipments`
-- (migration 20260731030000): RLS grants SELECT on your own row and nothing
-- else, and every write goes through a service-role edge function.
--
-- `payouts_enabled` is the one that gates bidding. `charges_enabled` is stored
-- because Stripe can enable one without the other during review, and a maker
-- support question ("why can't I bid yet?") is unanswerable without both.
create table if not exists maker_payout_accounts (
  user_id            uuid primary key references auth.users(id) on delete cascade,
  stripe_account_id  text not null unique,
  charges_enabled    boolean not null default false,
  payouts_enabled    boolean not null default false,
  details_submitted  boolean not null default false,
  -- Stripe's own words for why the account is restricted, shown to the maker
  -- verbatim. Capped because it is rendered: an unbounded upstream string in a
  -- page is how a layout breaks on someone else's schema change.
  disabled_reason    text check (disabled_reason is null or length(disabled_reason) <= 200),
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);

alter table maker_payout_accounts enable row level security;

-- SELECT-only, own row. No INSERT/UPDATE/DELETE policy exists at all, so even a
-- future GRANT cannot be exercised without someone also writing a policy — the
-- same belt-and-braces `job_shipments` uses for the buyer's home address.
drop policy if exists "maker_payout_accounts_select_own" on maker_payout_accounts;
create policy "maker_payout_accounts_select_own"
  on maker_payout_accounts for select
  using ((select auth.uid()) = user_id);

revoke all on maker_payout_accounts from anon, authenticated;
grant select on maker_payout_accounts to authenticated;

comment on table maker_payout_accounts is
  'Mirror of each maker''s Stripe connected account. Written ONLY by service-role edge functions (create-connect-onboarding, stripe-webhook account.updated). SELECT-only for the owning maker; anon gets nothing. payouts_enabled gates bidding via bids_require_subscription().';

-- ── 2. Payout state on the job ───────────────────────────────────────────
--
-- Deliberately on `jobs` rather than a side table: unlike a shipping address
-- there is no column here the buyer must not see, and the payout's whole
-- lifecycle is a property of the commission. `jobs` is not world-readable
-- (migration 006b dropped that) and `public_jobs` does not project these
-- columns, so adding them exposes nothing to the browse feed.
alter table jobs add column if not exists payout_status      text;
alter table jobs add column if not exists payout_id          text;
alter table jobs add column if not exists payout_released_at timestamptz;
alter table jobs add column if not exists auto_release_at    timestamptz;

alter table jobs drop constraint if exists jobs_payout_status_check;
alter table jobs add constraint jobs_payout_status_check check (
  payout_status is null or payout_status in ('held','releasing','released','failed','reversed')
);

comment on column jobs.payout_status is
  'held = buyer paid, funds on the platform balance. releasing = a release is in flight; this row is CLAIMED and no second caller may transfer against it. released = transfer created. failed = the Stripe call failed and an operator must look. reversed = clawed back after refund/dispute. NULL = never paid.';

-- `releasing` is not a cosmetic state, it is the concurrency control. The
-- release must neither mark-then-pay (a failed transfer would read as paid) nor
-- pay-then-mark (a failed write would double-pay on retry). So release-payout
-- claims the row 'held' -> 'releasing' with a conditional UPDATE first, and only
-- the caller that won the claim calls Stripe — with an idempotency key derived
-- from the job id, so even a retry inside that window returns the SAME transfer
-- rather than creating a second one. Belt and braces, because the belt (a
-- database claim) cannot see Stripe and the braces (an idempotency key) cannot
-- see the database.
comment on column jobs.auto_release_at is
  'When the maker marks delivered/shipped, escrow starts a 14-day clock. If the buyer neither confirms nor disputes, release-payout pays the maker anyway — otherwise a buyer who simply stops responding strands the maker''s money forever.';

-- Only rows that still owe someone money. Partial, because the whole point of
-- the sweep is that it scans the short tail, not the table.
create index if not exists jobs_pending_release_idx
  on jobs (auto_release_at)
  where payout_status = 'held' and auto_release_at is not null;

-- An operator's view of money that owes someone an explanation: a transfer that
-- failed, or a claim that never finished (a release-payout invocation killed
-- between claiming the row and hearing back from Stripe). Neither self-heals.
create index if not exists jobs_payout_attention_idx
  on jobs (payout_status, updated_at)
  where payout_status in ('releasing', 'failed');

-- ── 3. The payout gate ───────────────────────────────────────────────────
--
-- Same shape and the same reasoning as has_active_maker_sub() (migration
-- 20260812000000 §, and 029 §2 on why the API roles get no EXECUTE): this
-- answers "is this specific person able to receive money", which is private
-- billing state. PostgREST would expose any function the API roles can execute
-- as POST /rest/v1/rpc/<name>, so anon and authenticated are revoked and only
-- the SECURITY DEFINER trigger reaches it.
create or replace function has_payout_account(p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select exists (
    select 1 from maker_payout_accounts
     where user_id = p_user_id and payouts_enabled
  );
$$;

revoke execute on function has_payout_account(uuid) from anon, authenticated, public;
grant execute on function has_payout_account(uuid) to service_role;

comment on function has_payout_account(uuid) is
  'True when the maker has a Stripe connected account with payouts enabled. Deliberately NOT executable by anon/authenticated — it is a "can this person be paid" oracle. Reached only from bids_require_subscription(), which adjudicates the caller''s own row only (migration 032).';

-- Armed separately from the subscription gate, and disarmed on arrival for the
-- same reason migration 031 disarmed that one: arming a paywall is an operator
-- decision taken at go-live, never a side effect of applying a migration. With
-- zero connected accounts today, arming this now would stop all bidding.
alter table platform_flags
  add column if not exists bid_requires_payout_account boolean not null default false;

comment on column platform_flags.bid_requires_payout_account is
  'TO ARM AT GO-LIVE: update platform_flags set bid_requires_payout_account = true where id = 1; Arm it AFTER makers have been onboarded through Connect, not before — with no connected accounts it stops every bid.';

commit;
