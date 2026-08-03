-- FotosCraft — Migration 025: paid generation credits
--
-- Reconstruction is the expensive half of this product and until now it was
-- free to anyone with an account. A full omegaworker v0.5 run is ~37 minutes of
-- Modal compute and about $1.20 of real money, and the only thing standing in
-- front of it was `request_log`'s one-start-per-user-per-minute limiter — which
-- caps a single account at roughly $70/hour of our spend, not zero.
--
-- A credit is bought for $8 and consumed when a reconstruction starts. It is
-- returned if the run fails or fails its quality gate, so a customer never pays
-- for a mesh they cannot use.
--
-- Two tables rather than one: `generation_credits` is the balance the hot path
-- reads and writes under contention, `credit_ledger` is the append-only history
-- that makes "why does this account have 3 credits" answerable. The balance is
-- derivable from the ledger, and is kept separately anyway because the consume
-- path has to be a single atomic UPDATE, not a SUM over a growing table.

-- ── 1. Balance ───────────────────────────────────────────────────────────────

create table if not exists generation_credits (
  user_id    uuid primary key references auth.users(id) on delete cascade,
  balance    int not null default 0 check (balance >= 0),
  updated_at timestamptz not null default now()
);

-- The CHECK is the real concurrency guard. Two simultaneous `start` calls both
-- read balance 1; the second's decrement violates the check and raises rather
-- than writing -1, which is what turns a race into a 402 instead of a free run.
comment on constraint generation_credits_balance_check on generation_credits is
  'Non-negative balance is enforced here, not in application code: it is what makes the concurrent-consume race fail loudly.';

alter table generation_credits enable row level security;

-- Read your own balance; write nothing. Every mutation goes through the
-- SECURITY DEFINER functions below, called by service-role edge functions —
-- same posture as video_jobs (migration 005).
drop policy if exists "generation_credits_select_own" on generation_credits;
create policy "generation_credits_select_own" on generation_credits
  for select using (auth.uid() = user_id);

-- ── 2. Ledger ────────────────────────────────────────────────────────────────

create table if not exists credit_ledger (
  id                bigserial primary key,
  user_id           uuid not null references auth.users(id) on delete cascade,
  delta             int not null check (delta <> 0),
  reason            text not null
                      check (reason in ('purchase', 'consume', 'refund_failed_run', 'grant')),
  stripe_session_id text,
  video_job_id      text,
  created_at        timestamptz not null default now()
);

create index if not exists idx_credit_ledger_user on credit_ledger(user_id, created_at desc);

-- Idempotency, enforced by the database rather than by remembering to check.
--
-- Stripe redelivers webhooks and the poller re-runs every minute, so both the
-- grant and the refund WILL be attempted more than once for the same event.
-- These two indexes are what make the second attempt a no-op instead of free
-- money in one direction and a double refund in the other.
create unique index if not exists uq_credit_ledger_purchase
  on credit_ledger(stripe_session_id) where reason = 'purchase';
create unique index if not exists uq_credit_ledger_per_job
  on credit_ledger(video_job_id, reason)
  where reason in ('consume', 'refund_failed_run');

alter table credit_ledger enable row level security;

drop policy if exists "credit_ledger_select_own" on credit_ledger;
create policy "credit_ledger_select_own" on credit_ledger
  for select using (auth.uid() = user_id);

-- ── 3. The three mutations ───────────────────────────────────────────────────
--
-- SECURITY DEFINER so the balance and its ledger row move together in one
-- transaction. Doing this as two round trips from an edge function means a
-- crash between them leaves a charged customer with no credit, or a consumed
-- credit with no record of which job took it.
--
-- search_path is pinned on all three, per migration 20260728164500 — an
-- unpinned search_path on a SECURITY DEFINER function is the classic Postgres
-- privilege-escalation shape.

create or replace function grant_generation_credits(
  p_user_id uuid, p_quantity int, p_stripe_session_id text
) returns int
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_balance int;
begin
  if p_quantity is null or p_quantity < 1 or p_quantity > 100 then
    raise exception 'invalid credit quantity: %', p_quantity;
  end if;

  -- Claim first. A duplicate delivery violates uq_credit_ledger_purchase here,
  -- before the balance moves, so the redelivery cannot grant a second time.
  begin
    insert into credit_ledger (user_id, delta, reason, stripe_session_id)
    values (p_user_id, p_quantity, 'purchase', p_stripe_session_id);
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

create or replace function consume_generation_credit(
  p_user_id uuid, p_video_job_id text
) returns int
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_balance int;
begin
  -- One statement, so two concurrent callers cannot both see the same balance.
  -- A zero-row result means no credit was available; the caller answers 402.
  update generation_credits
     set balance = balance - 1, updated_at = now()
   where user_id = p_user_id and balance > 0
  returning balance into v_balance;

  if v_balance is null then
    return null;
  end if;

  insert into credit_ledger (user_id, delta, reason, video_job_id)
  values (p_user_id, -1, 'consume', p_video_job_id);
  return v_balance;
end;
$$;

create or replace function refund_generation_credit(
  p_user_id uuid, p_video_job_id text
) returns int
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_balance int;
begin
  -- Refuse to refund a job that never took a credit. Without this, a bug that
  -- calls the poller on an unstarted job mints credits out of nothing.
  if not exists (
    select 1 from credit_ledger
     where video_job_id = p_video_job_id and reason = 'consume'
       and user_id = p_user_id
  ) then
    return null;
  end if;

  begin
    insert into credit_ledger (user_id, delta, reason, video_job_id)
    values (p_user_id, 1, 'refund_failed_run', p_video_job_id);
  exception when unique_violation then
    -- Already refunded. The poller retries every minute, so this is the normal
    -- path on the second tick, not an error.
    select balance into v_balance from generation_credits where user_id = p_user_id;
    return coalesce(v_balance, 0);
  end;

  update generation_credits
     set balance = balance + 1, updated_at = now()
   where user_id = p_user_id
  returning balance into v_balance;
  return v_balance;
end;
$$;

-- Only the service role calls these. `authenticated` must not be able to hand
-- itself a credit; revoking from public is what stops the anon/authenticated
-- roles inheriting EXECUTE, which Postgres grants by default.
revoke all on function grant_generation_credits(uuid, int, text) from public;
revoke all on function consume_generation_credit(uuid, text) from public;
revoke all on function refund_generation_credit(uuid, text) from public;
grant execute on function grant_generation_credits(uuid, int, text) to service_role;
grant execute on function consume_generation_credit(uuid, text) to service_role;
grant execute on function refund_generation_credit(uuid, text) to service_role;
