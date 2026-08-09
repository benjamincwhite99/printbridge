-- FotosCraft — Migration 026: a brake on automatic credit refunds
--
-- The refund-on-failure policy is deliberate and stays: a customer should not
-- pay for a mesh they cannot use, and the failure email says so outright
-- ("trying again costs nothing"). What was missing is any bound on it.
--
-- The loop that made this urgent, traced 2026-08-08:
--   1. A run that completes but scores below `min_score_deliver` (40) is
--      reported by the worker as status "failed" — deliberately, so it refunds
--      (omegaworker `modal_web.py`, quality rejection branch).
--   2. `video-job-poller` refunds every "failed" run.
--   3. The credit is back, but the ~$1.20 of A100 time it paid for is gone.
-- Nothing counted failures per account, so one purchased credit could be
-- recycled indefinitely — bounded only by the 200-run/day platform cap, i.e.
-- ~$240/day of unrecoverable spend against a one-time $8.
--
-- This is also the honest-customer exposure: anyone with a genuinely hard
-- subject (dark, glossy, textureless) retries free forever and each retry costs
-- real money. The economics inverted for exactly the users who retry most.
--
-- The brake lives here rather than only in the edge function on purpose: the
-- proxy and the poller are two separate callers, and a control that has to be
-- remembered in two places is a control that will be missed in one.

-- ── The cap ──────────────────────────────────────────────────────────────────
--
-- Five automatic refunds per rolling 24h. Well above any plausible honest
-- retry pattern (a user with a hard subject gets five free attempts a day) and
-- far below the ~195 runs/day a single account could otherwise recycle.
--
-- Past the cap the function refuses and returns NULL. It does NOT raise: the
-- poller treats an RPC error as "this account is owed a credit" and retries
-- every minute forever, which would turn a refused refund into an infinite
-- error loop. NULL is the same signal the function already uses for "there is
-- no consume row to refund", and callers must treat it as "no credit moved".
create or replace function refund_generation_credit(
  p_user_id uuid, p_video_job_id text
) returns int
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_balance int;
  v_recent  int;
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

  -- Already refunded? Return the balance unchanged before the cap is consulted.
  -- The poller re-runs every minute, so a repeat call on an already-refunded
  -- job is the NORMAL path, not abuse — counting it against the cap would let
  -- ordinary retries exhaust an honest user's allowance.
  if exists (
    select 1 from credit_ledger
     where video_job_id = p_video_job_id and reason = 'refund_failed_run'
       and user_id = p_user_id
  ) then
    select balance into v_balance from generation_credits where user_id = p_user_id;
    return coalesce(v_balance, 0);
  end if;

  -- The brake. Counts distinct refunded runs in the window, not call attempts.
  select count(*) into v_recent
    from credit_ledger
   where user_id = p_user_id
     and reason  = 'refund_failed_run'
     and created_at > now() - interval '24 hours';

  if v_recent >= 5 then
    raise warning 'refund cap reached for user % (% refunds in 24h) — job % not refunded',
      p_user_id, v_recent, p_video_job_id;
    return null;
  end if;

  begin
    insert into credit_ledger (user_id, delta, reason, video_job_id)
    values (p_user_id, 1, 'refund_failed_run', p_video_job_id);
  exception when unique_violation then
    -- Raced with a concurrent refund of the same job; the other one won.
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

comment on function refund_generation_credit(uuid, text) is
  'Returns the new balance, or NULL when no credit moved (no matching consume row, or the 5-per-24h automatic refund cap was reached). Callers MUST NOT tell the customer a credit was returned on NULL.';

-- Unchanged from migration 025: only the service role may call this. Restated
-- because `create or replace function` preserves grants but the explicit
-- restatement is what makes an audit of this file self-contained.
revoke all on function refund_generation_credit(uuid, text) from public;
grant execute on function refund_generation_credit(uuid, text) to service_role;
