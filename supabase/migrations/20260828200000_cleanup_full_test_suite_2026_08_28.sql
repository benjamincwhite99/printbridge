-- FotosCraft — cleanup for the 2026-08-28 full test suite run
--
-- House pattern (see 20260726210000 / 20260731010000 / 20260802000000): a
-- verification pass that writes to production removes its own rows in a
-- migration, so the next audit's baseline is the real one.
--
-- What this run created, and why each row existed:
--   * four throwaway accounts — verify-security.sh's authenticated half (#11-#29,
--     #34-#36) needs two signed-in identities, and the armed bid-gate test needed
--     two more: one with NO maker profile (to reach the profile-gate branch) and
--     one with a profile but NO subscription (the control that isolates the
--     subscription question from the profile question).
--   * their maker_profiles rows — #15/#24/#25 and the gate test.
--   * one probe job + its bid — #12 needed a row it owned to update; the gate
--     test bid on it.
--   * request_log rows — every throttled write leaves one (migration 010).
--
-- NOT deleted, deliberately: credit_ledger ids 12 (grant +10) and 13
-- (revoke -10). They are the audit trail of the subscription grant/clawback
-- replay, they net to zero, and `sum(delta) = balance` still holds at 1. The
-- 2026-08-18 run left ids 7 and 10 for the same reason.
--
-- The bid gate was armed twice during this run and DISARMED both times by a
-- shell trap; `platform_flags.bid_requires_subscription` is false. Asserted
-- below rather than assumed, because leaving it armed would paywall bidding.
begin;

create temporary table _probe_users (id uuid primary key) on commit drop;
insert into _probe_users (id)
select id from auth.users
 where email like 'fcaudit%@example.com';

delete from bids            where bidder_id in (select id from _probe_users);
delete from bids            where job_id like 'sec-probe-%';
delete from job_shipments   where job_id like 'sec-probe-%';
delete from jobs            where owner_id in (select id from _probe_users);
delete from jobs            where id like 'sec-probe-%';
delete from maker_profiles  where id in (select id from _probe_users);
delete from maker_subscriptions where user_id in (select id from _probe_users);
delete from generation_credits  where user_id in (select id from _probe_users);
delete from credit_ledger       where user_id in (select id from _probe_users);
delete from request_log     where user_id in (select id from _probe_users);
delete from auth.users      where id in (select id from _probe_users);

-- The gate must be OFF. If this ever fires, bidding is paywalled in production.
do $$
begin
  if (select bid_requires_subscription from platform_flags where id = 1) is not false then
    raise exception 'bid_requires_subscription is not false — the test run left the paywall ARMED';
  end if;
end $$;

-- The ledger must still describe the balance it claims to.
do $$
declare v_bal int; v_sum int;
begin
  select coalesce(sum(balance),0) into v_bal from generation_credits;
  select coalesce(sum(delta),0)   into v_sum from credit_ledger;
  if v_bal <> v_sum then
    raise exception 'ledger sum % <> balance % after cleanup', v_sum, v_bal;
  end if;
end $$;

commit;
