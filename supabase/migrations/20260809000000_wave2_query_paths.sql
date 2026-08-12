-- FotosCraft — Migration 028: Wave 2 query paths
--
-- Performance only. Nothing here changes which rows any role can read, and the
-- one policy rewrite below is provably row-for-row identical to what it
-- replaces. Every change was cross-checked against the query that motivates it;
-- reports in docs/audit-2026-08-08/wave2-*.md.
--
-- Honest scale, stated once so the rest reads correctly: this database is
-- effectively empty (tens of rows). Nothing here is slow TODAY. Two of the
-- three index groups are here because the table they sit on grows monotonically
-- with nothing pruning it, which is what turns a non-issue into an issue with
-- nobody changing any code.

-- ── 1. video_jobs: the daily-spend brake had no access path ──────────────────
--
-- `underDailyCap()` (video-worker-proxy/index.ts:74-93) runs, on every start:
--     select count(*) from video_jobs where created_at >= now() - 24h
-- video_jobs had three indexes — id, user_id, status — and none contained
-- created_at, so that count could only ever be a full sequential scan.
--
-- Two facts make it worth an index rather than a shrug. It is the fail-CLOSED
-- brake in front of ~$1.20/run of Modal compute that cannot be clawed back, and
-- it runs before the credit debit on the money path. And NOTHING EVER DELETES
-- FROM video_jobs — migration 019 prunes Storage objects only, and says so
-- explicitly because the table has no column pointing at the input object. So
-- the row count only rises (ceiling ~73k/year at DAILY_JOB_CAP = 200) while the
-- predicate window stays fixed at 24 hours: the fraction of the table this scan
-- reads and discards climbs toward 100%.
create index if not exists idx_video_jobs_created_at
  on video_jobs (created_at desc);

-- `underUserDailyCap()` (:113-130) issues the same shape with .eq("user_id").
-- The composite serves it end to end instead of locating one user's rows and
-- rechecking created_at on the heap.
create index if not exists idx_video_jobs_user_created
  on video_jobs (user_id, created_at desc);

-- Redundant with the composite above: same leading column, and the composite
-- also covers the ON DELETE CASCADE from auth.users(id) that this index was
-- carrying. Dropping it makes every video_jobs insert one btree write cheaper.
drop index if exists idx_video_jobs_user_id;

-- The poller's `.eq("status", "running")` (video-job-poller/index.ts:212) is
-- the ONLY predicate on video_jobs.status in the entire repo — verified by grep
-- across supabase/, site/ and every .sql file. getMyVideoJobs() filters on
-- user_id alone and getVideoJob() on the primary key.
--
-- So a full index on a low-cardinality column was carrying one entry per row
-- forever, on an append-only table, to answer a query that only ever wants the
-- handful that are `running`. The partial index stays at a few entries
-- permanently. It carries `updated_at` because the poller selects it and
-- giveUpIfStale() reads it immediately.
create index if not exists idx_video_jobs_running
  on video_jobs (updated_at) where status = 'running';
drop index if exists idx_video_jobs_status;

-- ── 2. jobs.materials: the marketplace filter was unindexable ────────────────
--
-- getJobs() (site/db.js:100) builds `materials=cs.{PLA}` → `materials @> '{PLA}'`.
-- Array containment is answerable ONLY by GIN; a btree cannot serve it at all,
-- so this predicate was always a full scan with a per-row array comparison.
-- It is a genuine render path: marketplace.js re-fetches on every status pill,
-- every material pill and every sort change.
--
-- text[], so the default array_ops operator class is the right one.
create index if not exists idx_jobs_materials_gin
  on jobs using gin (materials);

-- Deliberately NOT indexing price_min or bids_count, the other two sort
-- options: getJobs() has no .limit(), so every matching row is transferred
-- regardless and there is no LIMIT for an ordered index scan to stop early
-- against. Such an index would buy only sort avoidance over rows already being
-- read, at full write cost. A selective `materials` filter is different — it
-- reduces rows READ, which is a real win independent of the missing LIMIT.

-- ── 3. bids: a duplicate btree maintained on every write ─────────────────────
--
-- supabase-migration-003.sql line 30 adds UNIQUE (job_id, bidder_id) — live in
-- production as bids_job_id_bidder_id_key, confirmed behaviourally by the
-- 2026-07-30 E2E record (a duplicate bid rejected as 23505 on that name).
-- Line 57 of the SAME FILE then creates idx_bids_job_id (job_id), which is a
-- proper prefix of it.
--
-- job_id is the LEADING column of the unique index, so that index already
-- answers every job_id predicate in the codebase: getBids(), the bids embed in
-- getMyJobs(), both edge-function bid lookups, and the ON DELETE CASCADE from
-- jobs.id. This drops an access path that is strictly weaker than one that
-- remains; no constraint and no uniqueness guarantee is touched.
--
-- Note idx_bids_bidder_id STAYS: bidder_id is the SECOND column of the unique
-- index, so that index cannot serve getBidsByBidder().
--
-- 20260727040000 already fixed this exact bug class — it dropped the newer
-- duplicate on (job_id, bidder_id) and left 003's own, seven lines above it.
drop index if exists idx_bids_job_id;

-- ── 4. jobs: two foreign keys with no index on the referencing side ──────────
--
-- Postgres indexes the REFERENCED side of an FK automatically; it never indexes
-- the referencing side, and it needs that side to answer "does any row still
-- point at this?" on delete.
--
-- accepted_bid_id is the one that matters, because it sits on a CASCADE path:
-- bids.job_id is ON DELETE CASCADE, so deleting one job cascades to all its
-- bids and each cascaded bid delete forces `select 1 from jobs where
-- accepted_bid_id = <id>` — a seq scan of jobs, per bid. At 5 bids/job that is
-- 5 scans of jobs to delete 1 job, on top of decrement_bids_count()'s per-row
-- trigger.
--
-- Partial, because both columns are NULL for every unsold job and a referential
-- integrity check never looks for NULL. Keeps these proportional to sold jobs
-- rather than to all jobs.
create index if not exists idx_jobs_accepted_bid_id
  on jobs (accepted_bid_id) where accepted_bid_id is not null;
create index if not exists idx_jobs_accepted_maker_id
  on jobs (accepted_maker_id) where accepted_maker_id is not null;

-- ── 5. jobs SELECT policies: same rows, less work per row ────────────────────
--
-- READ THIS BEFORE EDITING. These are the two surviving SELECT policies on
-- jobs. "Bidder reads job bid on" was dropped by 20260727130000 (the migration
-- 016 CRITICAL) and MUST NOT come back — site/db.js:214-274 does three scoped
-- reads instead of one embed precisely because that policy is gone, and an
-- embed through a bidder's grant returns whole rows (RLS has no column
-- dimension): owner_id, paid_at, stripe_session_id, accepted_maker_id.
--
-- Restated in full rather than patched, so the final state of both policies is
-- auditable from this one file.
--
-- Two changes, and both are row-for-row identical to what they replace:
--
-- (a) `auth.uid()` → `(select auth.uid())`. Bare, it is re-evaluated per
--     candidate row; wrapped, the planner hoists it to a once-per-statement
--     InitPlan. auth.uid() is STABLE, so this is a pure evaluation-count
--     change. With two permissive SELECT policies OR'd together, the bare form
--     was two calls per row.
--
-- (b) no TO clause (→ TO public, i.e. anon AND authenticated) → TO authenticated.
--     For anon there is no `sub` claim, so auth.uid() is NULL, so
--     `NULL = owner_id` is NULL — never true, and anon already matched zero
--     rows. The difference is that Postgres now emits a constant-false filter
--     for anon instead of scanning the table to prove the same thing. anon
--     still holds the table grant, so `GET /rest/v1/jobs` keeps returning []
--     rather than starting to 401 — same response, none of the scan.
--
-- NON-REGRESSION, the check that matters: this cannot break the logged-out
-- marketplace grid. public_jobs is `WITH (security_invoker = off)`
-- (006a:27, unchanged since — grepped), so it executes as the view owner and
-- never consults anon's policies on jobs at all. The anon grid reads the view,
-- not the table.
--
-- Nothing else reads jobs as anon: every client read is from an authenticated
-- session (getMyJobs, the scoped file_url read, insertJob, acceptBid,
-- updateJobStatus) and every edge function uses the service role, which
-- bypasses RLS entirely.
drop policy if exists "Owner reads own jobs" on jobs;
create policy "Owner reads own jobs" on jobs for select
  to authenticated
  using ((select auth.uid()) = owner_id);

drop policy if exists "Accepted maker reads job" on jobs;
create policy "Accepted maker reads job" on jobs for select
  to authenticated
  using ((select auth.uid()) = accepted_maker_id);

-- The OR of these two now has an index available on each branch —
-- idx_jobs_owner_id (003) and idx_jobs_accepted_maker_id (section 4) — so the
-- qual can be a BitmapOr instead of a per-row filter over a seq scan.

-- ── 6. request_log: claim an N-slot minute in one round trip ─────────────────
--
-- underRateLimitN() (video-worker-proxy/index.ts:149-154) loops slot 0..n-1
-- issuing one INSERT per slot and restarting at 0 on every call, so the k-th
-- call inside a minute costs k round trips: serving 10 `status` calls costs
-- 1+2+…+10 = 55 INSERTs, and every call past the limit costs a flat 10 failed
-- writes before returning 429. That inverts a limiter — past the threshold each
-- request costs the attacker one call and costs us ten write attempts.
--
-- Same algorithm, same slot ordering, same row shape (action = 'status:3'), so
-- the PK (user_id, action, minute) still does the work and prune_request_log()
-- still collects it. One round trip instead of k.
--
-- SECURITY DEFINER because request_log has RLS enabled with zero policies —
-- same posture as the credit RPCs, with search_path pinned per 20260728164500
-- and EXECUTE revoked from the API roles per 20260803050000.
--
-- The CALLER's fail-OPEN behaviour on RPC error is deliberate and unchanged.
-- This function returning false means "all n slots are taken"; it never signals
-- an outage, so the edge function keeps treating an error as "allow".
create or replace function claim_minute_slot(
  p_user uuid, p_action text, p_minute timestamptz, p_limit int
) returns boolean
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  s int;
begin
  if p_limit is null or p_limit < 1 or p_limit > 100 then
    raise exception 'invalid slot limit: %', p_limit;
  end if;
  for s in 0 .. p_limit - 1 loop
    begin
      insert into request_log (user_id, action, minute)
      values (p_user, p_action || ':' || s, p_minute);
      return true;                    -- claimed slot s
    exception when unique_violation then
      null;                           -- taken; try the next, exactly as before
    end;
  end loop;
  return false;                       -- all p_limit slots used this minute
end;
$$;

comment on function claim_minute_slot(uuid, text, timestamptz, int) is
  'Claims one of p_limit numbered per-minute slots in request_log. Returns true if a slot was claimed, false if all are taken. Callers must treat an RPC ERROR as allow (fail open), matching underRateLimit().';

-- The revoke is written per-role, NOT as `revoke all … from public`, and that
-- distinction is the entire point of migration 026 (20260803050000).
--
-- Supabase ships `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON
-- FUNCTIONS TO anon, authenticated, service_role`, so a newly created function
-- receives EXECUTE by the API roles **explicitly**. `REVOKE … FROM PUBLIC`
-- removes the implicit PUBLIC grant and does nothing to an explicit per-role
-- one — migration 025 made exactly that mistake and left
-- `grant_generation_credits` callable with the published anon key, confirmed
-- against production on 2026-08-03.
--
-- Migration 026 added an `ALTER DEFAULT PRIVILEGES … REVOKE` so later functions
-- would not inherit the grant. That is not something to rely on here:
-- default privileges are scoped to the GRANTOR role, so whether it covers this
-- function depends on which role creates it. Naming the roles explicitly costs
-- one line and is correct either way.
revoke execute on function claim_minute_slot(uuid, text, timestamptz, int)
  from anon, authenticated, public;
grant execute on function claim_minute_slot(uuid, text, timestamptz, int) to service_role;

-- VERIFY AFTER PUSHING, with the published anon key — the local grant state is
-- not evidence, per migration 026's note that a test bootstrap replicated
-- Supabase's default privileges on TABLES but not on FUNCTIONS:
--
--   curl -s -X POST "$SUPABASE_URL/rest/v1/rpc/claim_minute_slot" \
--     -H "apikey: $ANON_KEY" -H "Content-Type: application/json" \
--     -d '{"p_user":"00000000-0000-0000-0000-000000000000",
--          "p_action":"probe","p_minute":"2026-01-01T00:00:00Z","p_limit":1}'
--
-- Expected: a permission error. Anything that looks like execution (including a
-- foreign-key or constraint error) means the revoke did not take.
