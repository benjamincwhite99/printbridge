-- FotosCraft — Migration 029: maker subscriptions and the credit allowance
--
-- Phase 2 of the monetization change. Until now the only way to get a
-- generation credit was to buy a pack (migration 025), and bidding was free to
-- anyone with an account. Makers will now pay monthly for the right to bid, and
-- each renewal drops an allowance of generation credits into the SAME balance
-- the packs top up.
--
-- One balance, deliberately. There is no separate expiring "allowance bucket"
-- here and there should not be one: two buckets means every consume path has to
-- decide which one to spend first, every refund has to decide which one to
-- return to, and the clawback has to decide which one a chargeback reverses.
-- That is three new ways to leak credits in exchange for a policy (expiry) we
-- have not decided we want. If allowance credits are ever made to expire, that
-- is a new migration with a new column and a considered consume order — not
-- something to half-build now.
--
-- Scope of THIS file: the data model only. The Stripe edge functions that call
-- `grant_subscription_credits` and the bid gate that calls
-- `has_active_maker_sub` are separate work and land separately. Nothing here
-- changes any existing behaviour except the clawback in section 5, which is
-- widened to cover subscription grants.
--
-- What this file assumes about the migrations after it, stated once here and
-- again at the grant in section 2 because it is load-bearing:
--   * the bid-gate trigger that calls has_active_maker_sub() is itself
--     SECURITY DEFINER;
--   * the migration that backfills grandfathered makers writes
--     plan = 'legacy' rows with a NULL stripe_subscription_id.


-- ── 1. The subscription mirror ───────────────────────────────────────────────
--
-- This table is a MIRROR of Stripe, not the source of truth. Stripe owns the
-- billing state; we keep a local copy because the bid gate runs on the insert
-- path of every bid and cannot make an HTTPS call to Stripe to find out whether
-- this maker is paid up. Everything here is written by webhook handlers holding
-- the service key, and every column is one that a `customer.subscription.*`
-- event carries.
--
-- Keyed on user_id rather than on the Stripe subscription id because the
-- question the hot path asks is "may THIS USER bid", and one maker has at most
-- one subscription with us. A maker who cancels and later resubscribes reuses
-- the row (new stripe_subscription_id, status back to 'active') rather than
-- accumulating history — the ledger, not this table, is where history lives.
create table if not exists maker_subscriptions (
  user_id                uuid primary key references auth.users(id) on delete cascade,
  stripe_customer_id     text not null,
  stripe_subscription_id text unique,
  plan                   text not null
                           check (plan in ('hobby', 'shop', 'studio', 'legacy')),
  -- All EIGHT of Stripe's subscription statuses, verbatim. See the comment on
  -- the column below — the missing three are not hypothetical.
  status                 text not null
                           check (status in ('incomplete', 'incomplete_expired', 'trialing',
                                             'active', 'past_due', 'canceled', 'unpaid', 'paused')),
  current_period_end     timestamptz,
  cancel_at_period_end   boolean not null default false,
  monthly_credits        int not null default 0,
  updated_at             timestamptz not null default now()
);

comment on table maker_subscriptions is
  'Local mirror of each maker''s Stripe subscription. Written only by service-role webhook handlers; read by has_active_maker_sub() on the bid path. Stripe is the source of truth — treat a disagreement as "Stripe is right and a webhook was missed".';

-- stripe_subscription_id is UNIQUE but NULLABLE, and both halves are load-bearing.
--
-- UNIQUE: a webhook handler that looks a row up by subscription id must never
-- find two. Without it, one mis-keyed write could point two makers at the same
-- Stripe subscription and a single `subscription.deleted` would have to pick one
-- to cancel.
--
-- NULLABLE: `plan = 'legacy'` rows are grandfathered makers who pay us nothing
-- and have no Stripe subscription object at all, and there is a window during
-- checkout where we know the customer but not yet the subscription. Postgres
-- unique indexes are NULLS DISTINCT by default, so every legacy row coexists
-- happily; the constraint only ever binds on real Stripe ids.
comment on column maker_subscriptions.stripe_subscription_id is
  'NULL for grandfathered (plan = ''legacy'') makers and for the brief pre-checkout-completion window. UNIQUE applies only to non-NULL ids.';

-- THE STATUS CHECK MIRRORS STRIPE'S ENUM VERBATIM AND MUST KEEP DOING SO.
--
-- This column is not our taxonomy. Its entire value is that it holds the exact
-- string the webhook received, so that "what does Stripe think" is answerable
-- from our table without a round trip. Do not translate statuses into product
-- vocabulary here (no 'lapsed', no 'grace') — a mapping in the CHECK means the
-- database can disagree with Stripe and be unable to say so. Interpretation
-- belongs in has_active_maker_sub(), which is one function and one place.
--
-- Adding a value is therefore a Stripe-side change we FOLLOW, not one we
-- choose. If Stripe introduces a ninth status, this constraint must be widened
-- before the webhook can record it.
--
-- The three that a narrower list would have omitted are the exact ones a
-- delinquent subscription lands in, which is what makes this a live hazard
-- rather than pedantry:
--   * `unpaid`            — dunning gave up and the subscription was left in
--                           place rather than cancelled;
--   * `incomplete_expired`— the FIRST payment never succeeded within 23 hours;
--   * `paused`            — a paused subscription (e.g. a trial that ended with
--                           no payment method).
--
-- The failure mode of omitting them is bad in a way that does not look like a
-- bug: the upsert violates the CHECK, the webhook handler 500s, Stripe retries
-- that event on its schedule and eventually gives up, and maker_subscriptions
-- keeps serving the LAST GOOD ROW — status 'active'. A maker who stopped paying
-- goes on bidding, and the table whose only job is to prevent that reports
-- everything is fine. Nothing is logged as wrong on our side except a webhook
-- error count nobody is paged on.
--
-- Section 2's period check is the backstop for exactly this class of miss, but
-- it is a backstop measured in weeks. Recording the true status is the fix.
comment on column maker_subscriptions.status is
  'Stripe''s subscription status, stored verbatim (all 8 enum values are permitted). Never translated into product vocabulary — interpretation lives in has_active_maker_sub(). Widen the CHECK if Stripe adds a status, or the webhook 500s and the row goes stale at its last value.';

comment on column maker_subscriptions.plan is
  'hobby/shop/studio are paid tiers; legacy is a grandfathered maker with no Stripe subscription, populated by a later backfill migration.';

comment on column maker_subscriptions.monthly_credits is
  'The allowance this plan grants per renewal. Recorded here so the invoice.paid handler does not have to hardcode a price-id-to-quantity map, and so a support question about a wrong grant is answerable from the row.';

alter table maker_subscriptions enable row level security;

-- Read your own subscription; write nothing. Identical posture to
-- generation_credits (025 §1): every mutation goes through a service-role
-- caller, so there is deliberately NO insert/update/delete policy on this table
-- at all. A maker must not be able to set their own status to 'active' or push
-- current_period_end into the next decade.
--
-- Written in migration 028's improved form rather than as a character copy of
-- `generation_credits_select_own`, because the two are provably row-for-row
-- identical and 028 already established this as the house form:
--   * `(select auth.uid())` is hoisted to a once-per-statement InitPlan instead
--     of being re-evaluated per candidate row (auth.uid() is STABLE, so this is
--     purely an evaluation-count change);
--   * `to authenticated` — for anon there is no `sub` claim, so auth.uid() is
--     NULL, `NULL = user_id` is NULL, and anon already matched zero rows. This
--     just lets the planner say so with a constant-false filter instead of
--     scanning to prove it. anon keeps the table grant, so a stray anon read
--     returns [] rather than starting to 401.
drop policy if exists "maker_subscriptions_select_own" on maker_subscriptions;
create policy "maker_subscriptions_select_own" on maker_subscriptions
  for select
  to authenticated
  using ((select auth.uid()) = user_id);

-- Belt and braces, in the spirit of migration 026. RLS with no matching policy
-- already blocks these, but Supabase's default table grants mean anon and
-- authenticated hold INSERT/UPDATE/DELETE privileges on this table and are
-- stopped only by the absence of a policy. Revoking the privilege means a
-- future migration that adds a permissive policy by accident — the 016 shape —
-- still cannot turn into a self-service "make me a paying maker" endpoint. Any
-- legitimate client-initiated change (cancel at period end, plan switch) goes
-- to Stripe through an edge function, never straight to this table.
revoke insert, update, delete on maker_subscriptions from anon, authenticated;

-- NOT indexing stripe_customer_id, and recording why so the next reader does
-- not have to re-derive it: every subscription webhook we act on
-- (`customer.subscription.created/updated/deleted`, `invoice.paid`) carries the
-- SUBSCRIPTION id, which the UNIQUE constraint above already indexes, and every
-- client-initiated path (billing portal, bid gate) already knows the user_id and
-- hits the primary key. stripe_customer_id is stored so a portal session can be
-- opened without a round trip to Stripe, not so it can be searched on. Revisit
-- if a handler ever has to resolve customer id → user, e.g. `customer.deleted`.


-- ── 2. The access predicate ──────────────────────────────────────────────────
--
-- The single question the bid gate asks. Kept as a function rather than inlined
-- into a trigger or a policy so that "what counts as an active subscription" has
-- exactly one definition — the failure mode being avoided is the bid gate and
-- the dashboard badge drifting apart and a maker being told they are subscribed
-- while their bids are rejected.
--
-- THE PERIOD CHECK IS NOT REDUNDANT WITH THE STATUS CHECK. It is the whole
-- reason this is a function and not `status in ('active','trialing')`:
--
--   `status` is only ever as fresh as the last webhook we successfully
--   processed. If `customer.subscription.deleted` is missed, delayed, arrives
--   while the function is down, fails signature verification after a key
--   rotation, or is simply dropped after Stripe exhausts its retries, the row
--   sits at status = 'active' FOREVER and that maker bids for free forever. No
--   alarm fires, because nothing failed — the event just never arrived.
--
--   current_period_end is a self-expiring lease. Stripe tells us, on the last
--   event we DID receive, the date this subscription is paid up to. Past that
--   date access stops on its own with no further input from Stripe, so a lost
--   webhook degrades to "access ends at most one billing period late" instead
--   of "access never ends". Failing closed on stale data is the point.
--
-- `current_period_end is null` still passes, because legacy grandfathered rows
-- have no billing period and must not be expired by this check.
--
-- WHY `past_due` IS IN THE ALLOWED LIST, which is the one non-obvious call here.
--
-- past_due means the invoice for the CURRENT period failed, so current_period_end
-- is genuinely not evidence that this maker paid for the window they are sitting
-- in. Allowing it is a deliberate leniency, and it is bounded on three sides:
--
--   1. A bid costs us nothing. No GPU time, no email beyond the one the buyer
--      already gets, no Stripe fee. The expensive resource is a generation
--      credit, and that is gated by the BALANCE, not by this function.
--   2. A delinquent maker's balance stops growing on its own. The allowance is
--      granted by grant_subscription_credits from `invoice.paid`; a failed
--      renewal never pays, so it never grants. Dunning therefore already cuts
--      off the only thing that costs real money, with no help from here.
--   3. Stripe's dunning is finite. Smart Retries run for days to weeks and most
--      failed renewals recover — a card that expired over a weekend is the
--      common case, not fraud. Locking that maker out of the marketplace on the
--      first blip costs us supply, which is the scarce side of this market, to
--      save nothing.
--
-- HARD DEPENDENCY, and the reason this is a judgement call rather than a free
-- win: the bound in (3) only exists if Stripe is configured to MOVE the
-- subscription out of past_due when retries are exhausted. In the Stripe
-- dashboard, Billing → Subscriptions and emails → "If all retries fail" must be
-- set to `cancel the subscription` or `mark the subscription as unpaid`. Both
-- land on a status this function excludes, so access ends.
--
-- If it is left on the third option — leave the subscription past_due — the
-- subscription keeps cycling, current_period_end keeps advancing, and a maker
-- who never pays again bids forever. That is the same "runs forever" shape the
-- period check exists to prevent, arriving through the front door.
--
-- So: verify that setting before this ships, and if it cannot be guaranteed,
-- the fix is to delete `, 'past_due'` from the list below. One line, no other
-- change, and the strictness is back.
--
-- LANGUAGE SQL with a SET clause is non-inlinable (see migration 017 §2). That
-- is acceptable here and would not be in a hot filter: this is called once per
-- bid insert with a primary-key lookup underneath it, not once per row of a
-- scan. If a later migration puts it in a WHERE clause over many rows, revisit.
create or replace function has_active_maker_sub(p_user_id uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select exists (
    select 1
      from maker_subscriptions
     where user_id = p_user_id
       -- Excluded, and each for a reason: `canceled` and `unpaid` are where
       -- dunning ends, `incomplete`/`incomplete_expired` never paid a first
       -- invoice, `paused` is not billing.
       and status in ('active', 'trialing', 'past_due')
       and (current_period_end is null or current_period_end > now())
  );
$$;

comment on function has_active_maker_sub(uuid) is
  'True when the maker may bid: status active/trialing/past_due AND the paid-up period has not lapsed. past_due is allowed on purpose (a bid costs nothing and dunning already stops the credit allowance) and relies on Stripe being configured to cancel or mark unpaid when retries are exhausted. The period check makes a missed customer.subscription.deleted webhook fail closed rather than granting access forever. Returns false, never NULL, for an unknown user.';

-- ── Grants: why authenticated does NOT get EXECUTE ───────────────────────────
--
-- The tempting mistake is "the trigger runs on INSERT INTO bids, bids are
-- inserted by `authenticated`, therefore authenticated needs EXECUTE". It does
-- not, and granting it is a real leak.
--
-- WHY IT IS NOT NEEDED: the calling trigger function is SECURITY DEFINER (this
-- is a REQUIREMENT on the next migration, not an observation about it). A
-- SECURITY DEFINER function executes with the privileges of its OWNER, and any
-- call it makes has its EXECUTE privilege checked against that owner — not
-- against the client that fired the trigger. Both functions are owned by the
-- migration role, and an owner's own EXECUTE is never removed by
-- `REVOKE ... FROM anon, authenticated, public`. So the nested call succeeds
-- with no grant to the API roles whatsoever.
--
-- WHY GRANTING IT ANYWAY IS HARMFUL: PostgREST exposes every executable
-- function as POST /rest/v1/rpc/<name>. Granting authenticated EXECUTE would
-- turn this into an oracle — hand it any user id and it answers whether that
-- person is a paying maker and whether their billing is current. The
-- select-own RLS policy in section 1 cannot stop that, because this function is
-- SECURITY DEFINER and reads the table as its owner, bypassing RLS entirely.
-- A client that wants its OWN status reads maker_subscriptions directly under
-- that policy; that is what the policy is for.
--
-- IF THE NEXT MIGRATION MAKES THE TRIGGER SECURITY INVOKER, every bid insert by
-- an authenticated user will fail with 42501 "permission denied for function
-- has_active_maker_sub". That is the intended, loud failure. Fix the trigger;
-- do not add the grant. The same applies to using this in an RLS policy USING
-- clause — policy expressions are evaluated as the querying role, so that would
-- need the grant and would accept the oracle exposure along with it.
--
-- Revoked per-role rather than only `from public`, per migration 026: Supabase's
-- ALTER DEFAULT PRIVILEGES hands EXECUTE to the API roles EXPLICITLY at create
-- time, and `REVOKE ... FROM PUBLIC` does not touch an explicit per-role grant.
-- Migration 026 added a default-privileges revoke, but default privileges are
-- scoped to the grantor role, so whether it covers this function depends on who
-- runs the migration. Naming the roles costs one line and is correct either way.
revoke execute on function has_active_maker_sub(uuid) from anon, authenticated, public;
grant execute on function has_active_maker_sub(uuid) to service_role;


-- ── 3. Idempotency for the allowance grant ───────────────────────────────────
--
-- THE MOST IMPORTANT LINE IN THIS FILE.
--
-- `invoice.paid` is redelivered. Stripe retries on any non-2xx, on a timeout,
-- and on manual replay from the dashboard, and a subscription renewal fires it
-- every month for the life of the account. Without this index, every redelivery
-- of one invoice mints another month's allowance out of nothing.
--
-- What makes that worse than an ordinary double-write bug: a generation credit
-- is roughly $1.20 of Modal A100 time. Once spent it CANNOT be clawed back —
-- section 5's clawback recovers the balance, never the compute. So the only
-- place this can be stopped is BEFORE the credit exists, which means in the
-- database, on the insert, as a constraint. Not in the edge function, which
-- would have to remember to check and would race with its own retry anyway.
--
-- Partial on reason = 'grant', exactly like uq_credit_ledger_purchase (025) and
-- uq_credit_ledger_revoke (027), so a purchase and a grant never collide with
-- each other and a single invoice can still be both granted and later revoked.
--
-- Known gap, stated rather than papered over: a 'grant' row with a NULL
-- stripe_session_id is NOT deduplicated, because unique indexes treat NULLs as
-- distinct. That shape only occurs for a manual support grant issued by hand,
-- which has a human in the loop; every automated grant goes through
-- grant_subscription_credits, which is called with an invoice id.
create unique index if not exists uq_credit_ledger_grant
  on credit_ledger(stripe_session_id) where reason = 'grant';


-- ── 4. Granting the monthly allowance ────────────────────────────────────────
--
-- Structurally identical to grant_generation_credits (025 §3) — same argument
-- shape, same bounds, same claim-then-move ordering, same unique_violation
-- return. It is a separate function rather than a `p_reason` parameter on the
-- original because the reason is what selects the idempotency index, and a
-- caller passing the wrong string would silently move a grant into the purchase
-- namespace. Two functions, two fixed reasons, no way to get it wrong from the
-- edge function.
--
-- Reason 'grant' was already permitted by credit_ledger's reason CHECK (025,
-- widened by 027) and until now nothing wrote it. The Stripe INVOICE id goes in
-- `stripe_session_id`: the column is a Stripe object id and predates having
-- more than one kind, and reusing it is what lets the clawback in section 5 do
-- ONE column lookup for both purchases and subscriptions. Renaming it would
-- touch three live functions and every existing row for no behavioural gain.
--
-- THE ORDERING IS THE WHOLE MECHANISM: claim the ledger row FIRST, move the
-- balance SECOND. Two concurrent deliveries of the same invoice both enter this
-- function; both attempt the ledger insert; exactly one wins the unique index
-- and the loser returns the current balance having minted nothing. Reverse the
-- two statements and the duplicate has already added credits by the time the
-- constraint fires — the transaction would roll back, but only if the caller is
-- inside one, and the whole point is not to depend on that.
create or replace function grant_subscription_credits(
  p_user_id uuid, p_quantity int, p_stripe_invoice_id text
) returns int
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_balance int;
begin
  -- Same bounds as grant_generation_credits, and they are not decoration: this
  -- quantity arrives from a webhook handler reading a plan's allowance, and a
  -- mapping bug or a mangled payload turning it into 100000 is a five-figure
  -- compute liability created by one HTTP request. The largest plan is well
  -- inside 100.
  if p_quantity is null or p_quantity < 1 or p_quantity > 100 then
    raise exception 'invalid credit quantity: %', p_quantity;
  end if;

  -- Claim first. A duplicate delivery violates uq_credit_ledger_grant here,
  -- before the balance moves, so the redelivery cannot grant a second time.
  begin
    insert into credit_ledger (user_id, delta, reason, stripe_session_id)
    values (p_user_id, p_quantity, 'grant', p_stripe_invoice_id);
  exception when unique_violation then
    select balance into v_balance from generation_credits where user_id = p_user_id;
    return coalesce(v_balance, 0);
  end;

  insert into generation_credits (user_id, balance, updated_at)
  values (p_user_id, p_quantity, now())
  on conflict (user_id) do update
    set balance = generation_credits.balance + excluded.balance,
        updated_at = now()
  returning balance into v_balance;
  return v_balance;
end;
$$;

comment on function grant_subscription_credits(uuid, int, text) is
  'Adds a subscription period''s credit allowance to the shared balance. Idempotent per Stripe invoice id via uq_credit_ledger_grant — a redelivered invoice.paid returns the unchanged balance and mints nothing.';

revoke execute on function grant_subscription_credits(uuid, int, text)
  from anon, authenticated, public;
grant execute on function grant_subscription_credits(uuid, int, text) to service_role;


-- ── 5. Clawback: a chargeback on a renewal must also take credits back ───────
--
-- Migration 027 gave us `revoke_generation_credits`, but it matches
-- `reason = 'purchase'` only. Subscriptions reopen the exact loop 027 was
-- written to close, one month at a time: subscribe, receive the allowance, burn
-- it on GPU time, dispute the renewal invoice. Stripe reverses the money and
-- adds a dispute fee; before this change the granted credits and the balance
-- were untouched, and the ledger had no record that anything was reversed.
--
-- The ONLY change is the reason predicate on the lookup: 'purchase' becomes
-- ('purchase', 'grant'). Everything else — the null-guard no-op, the
-- claim-then-move ordering against uq_credit_ledger_revoke, the greatest(0, …)
-- clamp, the warning, the return contract — is preserved verbatim from 027, so
-- the purchase path behaves exactly as it does today.
--
-- Restated in full with `create or replace` rather than patched, because this
-- file must not edit 027 and a reader of either file needs to be able to see
-- the whole function. This IS the current definition; 027's body is superseded.
--
-- Why one column lookup serves both: the dispute webhook already walks
-- charge → payment_intent → checkout.session for a pack purchase and passes the
-- session id; for a subscription it walks charge → invoice and passes the
-- invoice id. Both land in credit_ledger.stripe_session_id (see section 4), so
-- the same `where stripe_session_id = $1` finds either. The two Stripe id
-- namespaces are disjoint (`cs_…` vs `in_…`) and each partial unique index
-- allows at most one row per reason, so this lookup cannot match two rows.
--
-- Subscription renewals are per-invoice, which falls out nicely: each month is
-- its own invoice id and its own ledger row, so a dispute on March reverses
-- March's allowance and leaves February's alone.
--
-- WHAT THIS DOES NOT DO, so the webhook agent does not assume otherwise: it
-- does not cancel the subscription and does not touch maker_subscriptions. The
-- credits and the bidding right are separate grants with separate reversals —
-- ending the subscription is Stripe's `customer.subscription.deleted`, or the
-- period lapsing under section 2's check.
create or replace function revoke_generation_credits(
  p_stripe_session_id text
) returns int
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_user    uuid;
  v_qty     int;
  v_balance int;
begin
  -- Only ever reverses a credit movement this system actually recorded — a pack
  -- purchase or a subscription allowance. A dispute on a commission payment
  -- (which grants no credits) finds no row and is a no-op.
  select user_id, delta into v_user, v_qty
    from credit_ledger
   where stripe_session_id = p_stripe_session_id
     and reason in ('purchase', 'grant');
  if v_user is null then
    return null;
  end if;

  -- Claim first, exactly as grant_generation_credits does: a redelivery loses
  -- this race with itself and returns the balance unchanged rather than
  -- double-debiting.
  begin
    insert into credit_ledger (user_id, delta, reason, stripe_session_id)
    values (v_user, -v_qty, 'revoke', p_stripe_session_id);
  exception when unique_violation then
    select balance into v_balance from generation_credits where user_id = v_user;
    return coalesce(v_balance, 0);
  end;

  -- Clamp at zero rather than raising. The CHECK forbids a negative balance,
  -- and an account that already spent the disputed credits genuinely cannot
  -- give them back — the compute is gone. Failing here would leave the ledger
  -- row written and the balance unmoved, which is worse than an honest floor.
  -- The ledger keeps the full -N, so the shortfall stays visible to support.
  update generation_credits
     set balance = greatest(0, balance - v_qty), updated_at = now()
   where user_id = v_user
  returning balance into v_balance;

  raise warning 'revoked % credit(s) from user % for session % (balance now %)',
    v_qty, v_user, p_stripe_session_id, v_balance;
  return coalesce(v_balance, 0);
end;
$$;

comment on function revoke_generation_credits(text) is
  'Reverses a credit purchase OR a subscription allowance grant after a refund or dispute, keyed on the Stripe checkout-session or invoice id. Idempotent per id. Clamps the balance at zero — already-spent credits cannot be recovered, and the ledger records the true delta. Does not cancel the subscription.';

-- Unchanged posture from 025/026/027: service role only. `authenticated` must
-- not be able to call this on someone else's session or invoice id. Restated
-- because `create or replace function` preserves existing grants and an audit
-- of this file should not have to open 027 to learn who can call it.
revoke execute on function revoke_generation_credits(text) from anon, authenticated, public;
grant execute on function revoke_generation_credits(text) to service_role;


-- ── 6. Verification ──────────────────────────────────────────────────────────
--
-- The grants must be checked over PostgREST with the PUBLISHED anon key, not
-- from psql — psql connects as the owner and will happily execute all of these.
-- Migration 026 exists because a local test bootstrap replicated Supabase's
-- default privileges on TABLES but not on FUNCTIONS and therefore proved
-- nothing. Each of these must come back a 42501 permission error; anything that
-- looks like EXECUTION (including a foreign-key or constraint error) means the
-- revoke did not take.
--
--   curl -s -X POST "$SUPABASE_URL/rest/v1/rpc/has_active_maker_sub" \
--     -H "apikey: $ANON" -H "Authorization: Bearer $ANON" \
--     -H 'content-type: application/json' \
--     -d '{"p_user_id":"00000000-0000-0000-0000-000000000000"}'
--
--   curl -s -X POST "$SUPABASE_URL/rest/v1/rpc/grant_subscription_credits" \
--     -H "apikey: $ANON" -H "Authorization: Bearer $ANON" \
--     -H 'content-type: application/json' \
--     -d '{"p_user_id":"<a real user id>","p_quantity":99,"p_stripe_invoice_id":"probe"}'
--
-- And the table, signed in as a normal user: a SELECT must return only your own
-- row, and a PATCH must be refused rather than silently matching zero rows.
--
-- The idempotency index, which is the thing most worth proving, is checked as
-- service role against a throwaway user — the second call must return the same
-- balance as the first and add no ledger row:
--
--   select grant_subscription_credits('<uid>', 5, 'in_probe');  -- e.g. 5
--   select grant_subscription_credits('<uid>', 5, 'in_probe');  -- must be 5
--   select count(*) from credit_ledger
--    where stripe_session_id = 'in_probe' and reason = 'grant';  -- must be 1
--
-- Clean the probe rows up in a follow-up migration, per the house pattern of
-- 20260726210000 / 20260731010000.
