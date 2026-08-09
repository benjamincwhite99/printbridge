-- FotosCraft — Migration 027: clawing credits back on a refund or dispute
--
-- Every mutation in migration 025 moves credits in the customer's favour:
-- `grant` adds, `consume` subtracts against value already delivered, `refund`
-- adds. Nothing takes credits back, and `credit_ledger.reason`'s CHECK had no
-- value that could even record such an event — so a chargeback could not be
-- reflected in the balance OR in the history without shipping a migration
-- first, which is the wrong thing to be writing during an incident.
--
-- The path that needed it:
--   buy the $60 ten-pack -> spend all 10 on ~$12 of Modal GPU time -> keep the
--   STLs -> dispute the charge. Stripe reverses $60 and adds a $15 dispute fee;
--   the balance is untouched and any unspent credits survive. Repeatable per
--   card, with no per-identity velocity signal anywhere.
--
-- What this migration does NOT claim to fix: the compute is gone. GPU time
-- cannot be un-burnt. The point is that the *balance* stops being free money
-- and the *ledger* can answer "what happened to this account".

-- ── 1. A reason that means "taken back" ──────────────────────────────────────

alter table credit_ledger drop constraint if exists credit_ledger_reason_check;
alter table credit_ledger add constraint credit_ledger_reason_check
  check (reason in ('purchase', 'consume', 'refund_failed_run', 'grant', 'revoke'));

-- Idempotency for the clawback, mirroring uq_credit_ledger_purchase. Stripe
-- redelivers dispute events, and `charge.refunded` + `charge.dispute.created`
-- can both fire for the same money — without this the balance is decremented
-- twice for one reversal.
create unique index if not exists uq_credit_ledger_revoke
  on credit_ledger(stripe_session_id) where reason = 'revoke';

-- ── 2. The clawback ──────────────────────────────────────────────────────────

create or replace function revoke_generation_credits(
  p_stripe_session_id text
) returns int
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_user    uuid;
  v_qty     int;
  v_balance int;
begin
  -- Only ever reverses a purchase this system actually recorded. A dispute on
  -- a commission payment (which grants no credits) finds no row and is a no-op.
  select user_id, delta into v_user, v_qty
    from credit_ledger
   where stripe_session_id = p_stripe_session_id and reason = 'purchase';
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
  'Reverses a credit purchase after a refund or dispute. Idempotent per session. Clamps the balance at zero — already-spent credits cannot be recovered, and the ledger records the true delta.';

-- Same posture as the other three: service role only. `authenticated` must not
-- be able to call this on someone else''s session id.
revoke all on function revoke_generation_credits(text) from public;
grant execute on function revoke_generation_credits(text) to service_role;
