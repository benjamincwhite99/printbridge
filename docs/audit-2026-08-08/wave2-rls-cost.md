# Wave 2 — RLS policy evaluation cost, SQL functions and triggers

Scope: the **final** state of every surviving policy in `supabase/migrations/` (plus the
loose root `supabase-migration-00N.sql` / `supabase-setup.sql` files that the directory
never restates), and the cost of every SQL function and trigger those migrations define.
Read in filename order; superseded policies are excluded.

Method notes and the honest scale statement are at the bottom, along with an inventory of
everything I checked and found already optimal. Read that section — most of this schema is
already at the right cost, and the reason is worth having on record so a later pass does
not "fix" it.

**CRITICAL: None found.**
**HIGH: None found.** Nothing in the RLS/function/trigger layer sits on a cron path or a
render path at a cost that scales. The two crons (`prune-request-log`, `prune-video-inputs`)
and the per-minute `video-job-poller` all run as the service role or as the pg_cron job
owner, both of which bypass RLS entirely — so the per-minute × 37 multiplier the brief
warns about buys **zero** policy evaluations. See "Where the cron cost is not" below.

---

## MEDIUM: `jobs` is the only table in the schema whose RLS qual cannot use an index — two permissive SELECT policies OR together and only one side (`owner_id`) is indexed, and both are `TO public`, so `GET /rest/v1/jobs?select=*` is a full sequential scan for anon and for any authenticated user

**File:** `supabase-migration-006b.sql:86` and `supabase-migration-006b.sql:91`
(the two surviving `jobs` SELECT policies; the third, "Bidder reads job bid on", was
dropped by `supabase/migrations/20260727130000_bidder_read_scope_and_bounds.sql:55`)

Final state, both `PERMISSIVE`, both with no `TO` clause, so both `TO PUBLIC`:

```sql
CREATE POLICY "Owner reads own jobs"     ON jobs FOR SELECT USING (auth.uid() = owner_id);
CREATE POLICY "Accepted maker reads job" ON jobs FOR SELECT USING (auth.uid() = accepted_maker_id);
```

Postgres ORs permissive policies on the same table+command, so every `SELECT` on `jobs`
carries the qual `(auth.uid() = owner_id) OR (auth.uid() = accepted_maker_id)`.

**Cost:** derived, not guessed:

1. **The OR cannot be indexed.** A `BitmapOr` needs an index on *each* branch.
   `idx_jobs_owner_id` exists (`supabase-migration-003.sql:59`). **There is no index on
   `jobs.accepted_maker_id` anywhere in this repo** — I grepped every `CREATE INDEX` in
   `supabase/` and every root `supabase-migration-00N.sql`; the complete list is
   `idx_bids_job_id`, `idx_bids_bidder_id`, `idx_jobs_owner_id`, `idx_jobs_status`,
   `idx_jobs_created_at`, `idx_request_log_minute`, `idx_video_jobs_user_id`,
   `idx_video_jobs_status`, `idx_credit_ledger_user`, the three `uq_credit_ledger_*`
   partials, and `bids_job_id_bidder_id_key`. So the OR is evaluated as a **per-row
   filter over a sequential scan**, not as an index condition.
2. **`auth.uid()` is bare, so it is re-evaluated per row.** `auth.uid()` is a `STABLE`
   SQL function. The planner inlines it to a `current_setting('request.jwt.claims')::jsonb
   ->> 'sub'` expression tree; a `STABLE` expression *can* serve as an index scan key
   (evaluated once at scan start), but when it lands in a **filter** — which is exactly what
   happens here because of (1) — it is re-executed for every row, twice per row.
3. **Rows scanned.** The legitimate client never issues an unqualified read: `db.js`
   `getMyJobs` adds `.eq("owner_id", userId)` (`site/db.js:200`) and `getBidsByBidder`
   adds `.in("id", jobIds)` (`site/db.js:251`). Both of those predicates are leakproof
   type-equality operators, so the planner is allowed to apply them *before* the security
   qual, and both are index-backed (`idx_jobs_owner_id`, `jobs_pkey`). Those paths are
   fine. The full scan is only reachable by a request nothing in `site/` makes:
   `GET /rest/v1/jobs?select=*`.
4. **Who can issue it.** Anyone. `anon` still holds `SELECT` on `jobs` — no migration ever
   revokes it, and this repo already establishes as ground truth
   (`20260727120000_public_jobs_read_only.sql:13-18`, `20260731030000_job_shipments.sql:66-72`)
   that Supabase's bootstrap `ALTER DEFAULT PRIVILEGES ... GRANT ALL ON TABLES TO anon,
   authenticated` is what a table starts life with. Only `public_jobs` (015) and
   `job_shipments` (024) were ever revoked. So the published anon key from `site/config.js`
   reaches the planner on `jobs`, and RLS — not a privilege check — is what returns `[]`.
5. **The number.** Today: `jobs` holds the 8 seed rows from `supabase-setup.sql:91` plus
   whatever real rows exist (migration 014 records production's `jobs` as empty when it was
   written). A seq scan of ~8 rows with 16 function calls is **single-digit microseconds —
   not measurable, and I am not claiming otherwise.** The finding is the shape, and the
   shape is: an unauthenticated, unratelimited, published-key request whose cost is
   `O(rows in jobs)` and which returns nothing. Every rate limiter in this schema
   (`request_log`, migrations 010/013/014/016) is on a **write**; nothing bounds PostgREST
   reads. At 10k jobs that is 10k row reads and 20k function calls per request, issuable in
   a loop. That is the growth curve the MEDIUM is ranked on, stated explicitly rather than
   dressed up as a present-day cost.

**Fix:** two halves. (a) is the one that matters and is pure subtraction:

```sql
-- (a) anon can never match either policy, so stop planning them for anon at all.
DROP POLICY IF EXISTS "Owner reads own jobs" ON jobs;
CREATE POLICY "Owner reads own jobs" ON jobs FOR SELECT
  TO authenticated
  USING ((select auth.uid()) = owner_id);

DROP POLICY IF EXISTS "Accepted maker reads job" ON jobs;
CREATE POLICY "Accepted maker reads job" ON jobs FOR SELECT
  TO authenticated
  USING ((select auth.uid()) = accepted_maker_id);

-- (b) give the second branch an index so the OR can become a BitmapOr instead of a filter.
CREATE INDEX IF NOT EXISTS idx_jobs_accepted_maker_id
  ON jobs(accepted_maker_id) WHERE accepted_maker_id IS NOT NULL;
```

With `TO authenticated`, a request arriving as `anon` has **no applicable permissive
policy**, and Postgres's RLS rewriter then injects a constant `false` security qual — the
plan collapses to `Result: One-Time Filter: false` with zero heap access. Same answer
(`[]`), none of the work.

With (a)'s `(select auth.uid())` plus (b)'s index, the authenticated qual becomes
`owner_id = $0 OR accepted_maker_id = $0` where `$0` is an InitPlan Param computed once —
which is the form a `BitmapOr` over `idx_jobs_owner_id` and `idx_jobs_accepted_maker_id`
can consume.

**Security check:** yes, this rewrites two RLS policies, so here is the equivalence
argument in full.

- **`TO authenticated` cannot widen.** A `TO` clause can only *remove* roles from a
  policy's applicability; it never adds one. The only role losing the policy is `anon`,
  and `anon` presents a JWT with `role: anon` and **no `sub` claim**, so `auth.uid()`
  returns `NULL`, so `NULL = owner_id` evaluates to `NULL`, which RLS treats as
  not-passing. Anon matches zero rows today and matches zero rows after. The result set is
  byte-identical (`[]` either way — RLS returning no rows is not an error, and the missing
  privilege path that *would* change the status code is not touched).
- **Signed-in users are unaffected**, and this repo already proves `authenticated` is the
  role they present: the `storage.objects` policies in `supabase-migration-006b.sql:40`,
  `:50`, `:65`, `:73` and `20260726203000_security_audit_007.sql:25` are already
  `TO authenticated`, and the download path is E2E-verified in production.
- **The anon marketplace grid does not regress.** `public_jobs` is
  `WITH (security_invoker = off)` (`supabase-migration-006a.sql:27`), so it reads `jobs` as
  the *view owner* (`postgres`, which also owns `jobs` and is not `FORCE ROW LEVEL
  SECURITY` — grepped, nothing sets it). The anon role's own policies on `jobs` are never
  consulted for that read. `db.js getJobs()` (`site/db.js:98`) is unaffected.
- **Nested evaluations are unaffected.** The subqueries inside the `bids` INSERT policy
  (`20260726234500:33`) and both `job_shipments` SELECT policies (`20260731030000:100`,
  `:117`) run as the *invoking* role, which is `authenticated` for every real client, so
  they still see the same `jobs` rows. `increment_bids_count()` /
  `decrement_bids_count()` are `SECURITY DEFINER` and run as the table owner, which
  bypasses `jobs` RLS entirely. `service_role` bypasses RLS. No caller loses a row.
- **`(select auth.uid())` cannot change which rows match.** `auth.uid()` is `STABLE`, i.e.
  by contract it returns the same value for every row within a single statement. Hoisting a
  same-valued expression out of a per-row filter into an InitPlan is result-preserving by
  definition. (This is only unsafe for a `VOLATILE` function; `auth.uid()` is not one.)
- **The index changes no results.** Indexes are not predicates.
- No column list, ownership filter, or scoped read in `site/db.js` is touched. The three
  scoped reads at `db.js:171-274` stay three reads.

**Confidence:** CONFIRMED for the policy shapes, the missing `accepted_maker_id` index, the
missing revoke on `jobs`, and the equivalence argument (all read directly out of the
migration files and `site/db.js`). PLAUSIBLE for the exact plan shapes — I cannot run
`EXPLAIN` here, and the `BitmapOr` in (b) is the planner's choice, not a guarantee. (a)'s
`One-Time Filter: false` does not depend on a cost estimate; it is what the RLS rewriter
emits when no permissive policy applies.

---

## LOW: `job_shipments` stacks two permissive SELECT policies that each run an independent correlated `EXISTS` against the *same* `jobs` row — 2 index probes and 2 nested RLS evaluations per shipment row, on a read the dashboard issues twice per load

**File:** `supabase/migrations/20260731030000_job_shipments.sql:99` and `:116`

```sql
CREATE POLICY "Owner reads own shipment"  ON job_shipments FOR SELECT USING (
  EXISTS (SELECT 1 FROM jobs j WHERE j.id = job_shipments.job_id AND j.owner_id = auth.uid()));
CREATE POLICY "Hired maker reads shipment" ON job_shipments FOR SELECT USING (
  EXISTS (SELECT 1 FROM jobs j WHERE j.id = job_shipments.job_id
            AND j.accepted_maker_id = auth.uid() AND j.paid_at IS NOT NULL
            AND j.status IN ('in_progress','shipped','delivered','complete')));
```

**Cost:** `getShipments()` (`site/db.js:182`) is called twice per dashboard load — once from
`getMyJobs` (`site/db.js:209`) and once from `getBidsByBidder` (`site/db.js:256`). Per
candidate `job_shipments` row reached through `jobs_pkey`… actually through
`job_shipments`'s own PK on `job_id`, since `.in("job_id", jobIds)` becomes
`job_id = ANY($1)`:

- policy 1 runs its `EXISTS` → one `jobs_pkey` probe. That inner scan of `jobs` is itself
  subject to `jobs` RLS as the invoking role, so it carries the two-policy OR from the
  MEDIUM above → 2 more `auth.uid()` calls.
- if policy 1 returns false (the hired-maker case), policy 2 runs the **same** `EXISTS`
  again → a **second** `jobs_pkey` probe + 2 more `auth.uid()` calls.

Worst case per row: 2 index probes on `jobs`, 4 `auth.uid()` calls, 2 nested RLS
evaluations. Row count: one `job_shipments` row per **paid** job, and only physical
(non-`specialty='model'`) commissions get a row at all. For a buyer or maker that is single
digits. Total: **two-digit microseconds per dashboard load.** The index coverage is correct
— both policies filter `jobs` by its primary key, exactly as the migration's own comment at
`:127` claims.

**Fix:** **none. Do not change this.** I am reporting it so the number is on record and so a
later pass does not "optimize" it. For completeness, the merge *is* provably identical:

```sql
-- EQUIVALENT, BUT NOT RECOMMENDED — see below.
USING (EXISTS (SELECT 1 FROM jobs j WHERE j.id = job_shipments.job_id AND (
         j.owner_id = (select auth.uid())
      OR (j.accepted_maker_id = (select auth.uid()) AND j.paid_at IS NOT NULL
          AND j.status IN ('in_progress','shipped','delivered','complete')))))
```

The equivalence turns entirely on `jobs.id` being the **primary key**: `j.id = X` matches at
most one row, and over a set of at most one row, `∃r(X∧A) ∨ ∃r(X∧B)` is identical to
`∃r(X∧(A∨B))`. (Over a multi-row set it would **not** be — that is the trap, and it is the
reason this rewrite must never be copied to a policy whose subquery is not PK-scoped.)
It saves one index probe per row, i.e. nothing, and it costs the thing this repo has been
burned by three times: `20260726234500_restore_self_bid_prevention.sql` documents a good
policy lost to a same-named replacement, and `supabase-migration-006b.sql:104` documents a
stale policy left ORed. Two separately-named policies whose intent reads off the name are
worth more than a microsecond. Migration 024's own comment ("Scoped three ways, not one")
is the design intent and it is correct.

**Security check:** yes, this touches RLS policies — which is why the recommendation is to
change nothing. The `TO public` on both policies is also already harmless: migration 024
line 78 revokes all privileges on `job_shipments` from `anon`, so an anon request is refused
at the privilege check (42501) before the planner ever evaluates a policy. Unlike `jobs`,
there is nothing to gain from `TO authenticated` here. The one dependency worth keeping
visible is the one the migration already records at `:130-139`: each policy works only
because the same role holds a matching `SELECT` policy on `jobs`, so dropping either
`jobs` policy **closes** this table rather than opening it. Fail-closed. The MEDIUM above
preserves both.

**Confidence:** CONFIRMED (policies, PK, call sites and call count all traced; the
equivalence argument is algebraic).

---

## LOW: the `bids` INSERT policy's `NOT EXISTS` against `jobs` is evaluated twice over — once as the policy's own predicate and once as the nested `jobs` RLS qual it duplicates — and that redundancy is also the only thing holding self-bid prevention closed

**File:** `supabase/migrations/20260726234500_restore_self_bid_prevention.sql:29`

```sql
CREATE POLICY "Auth insert" ON bids FOR INSERT WITH CHECK (
  auth.uid() IS NOT NULL AND auth.uid() = bidder_id
  AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.id = job_id AND j.owner_id = auth.uid()));
```

**Cost:** the subquery is a plain policy expression, not a `SECURITY DEFINER` call, so it
runs as the invoking role and picks up `jobs` RLS. The effective inner qual is
`j.id = $ AND j.owner_id = auth.uid() AND (auth.uid() = j.owner_id OR auth.uid() =
j.accepted_maker_id)` — the RLS half is logically implied by the policy's own
`j.owner_id = auth.uid()`, but Postgres does not detect that and evaluates both. Per bid
insert: one `jobs_pkey` probe plus ~5 `auth.uid()` calls where 2 would do.

Full per-bid trigger cascade, for the record (this is the whole cost of one `INSERT INTO
bids`, and it is 4 statements):

1. `BEFORE INSERT on_bid_set_bidder_name` → `bids_set_bidder_name()` (008, `SECURITY
   DEFINER`): one `SELECT name FROM maker_profiles WHERE id = NEW.bidder_id` — PK probe,
   RLS bypassed because DEFINER runs as the table owner.
2. `BEFORE INSERT on_bid_throttle` → `bids_rate_limit()` (010, replaced by 014 §3,
   `SECURITY DEFINER`): one `INSERT INTO request_log` (PK uniqueness check +
   `idx_request_log_minute` maintenance).
3. the RLS `WITH CHECK` above: one `jobs_pkey` probe + ~5 `auth.uid()`.
4. `AFTER INSERT on_bid_insert` → `increment_bids_count()` (012, `SECURITY DEFINER`):
   `UPDATE jobs SET bids_count = bids_count + 1, updated_at = now() WHERE id = NEW.job_id`
   — PK-driven, RLS bypassed, and **HOT-eligible**: neither `bids_count` nor `updated_at`
   is indexed, so no index maintenance. That `UPDATE` then fires both `BEFORE UPDATE`
   triggers on `jobs` — `jobs_guard_maker_update()` (3 `auth.uid()`, both branches skip
   because the bidder is neither owner nor accepted maker) and `jobs_edit_rate_limit()`
   (1 `auth.uid()`, then `(NEW.title, NEW.description) IS NOT DISTINCT FROM (OLD...)` is
   true so it returns before touching `request_log`). Neither issues a query.

Scale: bids arrive one row at a time from `site/db.js:147` at human rates, and
`bids_job_id_bidder_id_key` (root 003) caps them at one per maker per job. **4 statements
per bid is not a cost.** No bulk-insert path exists, so there is no `FOR EACH ROW` →
`FOR EACH STATEMENT` opportunity anywhere in this schema.

**Fix:** none warranted. The redundancy could be removed by making the check a
`SECURITY DEFINER` helper (dropping the nested RLS eval), but that would be a strictly
worse trade — see the security note.

**Security check:** yes, and this is the reason not to touch it. The `NOT EXISTS` is
**correct today only because the owner can always read their own job** — `"Owner reads own
jobs"` (`supabase-migration-006b.sql:86`) is what makes the row visible to the subquery, so
a self-bid finds it and is refused. If that policy were ever dropped or narrowed, the
subquery would see zero rows, `NOT EXISTS` would become true, and **self-bid prevention
would silently fail OPEN** — the mirror image of the fail-*closed* dependency migration 024
documents at `:130` for `job_shipments`, and undetectable from the outside. That asymmetry
is worth a comment in the migration but not a code change. The MEDIUM above deliberately
keeps `"Owner reads own jobs"` intact and only adds `TO authenticated`, which cannot affect
this subquery because a bid insert always arrives as `authenticated` (the policy's own
`auth.uid() IS NOT NULL` guarantees it).

**Confidence:** CONFIRMED.

---

## LOW: the two `storage.objects` SELECT policies on `job-files` are OR'd and call `storage.foldername(name)` three times per candidate row, one of them wrapping a correlated `EXISTS` on `jobs`

**File:** `supabase-migration-006b.sql:39` ("Owner read job files") and
`supabase/migrations/20260726203000_security_audit_007.sql:24`
("Accepted maker read job files" — the surviving version; 006b's is superseded)

Both are `FOR SELECT TO authenticated` and both are permissive, so both are evaluated:
policy 1 calls `storage.foldername(name)` once (`[1]`), policy 2 calls it twice (`[2]` and
`[1]`) inside an `EXISTS` on `jobs`.

**Cost:** the `EXISTS`'s most selective predicate is `j.id = (storage.foldername(name))[2]`
against `jobs_pkey`, correlated to the outer `storage.objects` row — one PK probe per
candidate row. `j.owner_id::text = (storage.foldername(name))[1]` has a cast on the
indexed side so `idx_jobs_owner_id` is unusable for it, but it is only a recheck on the one
PK-matched row, so that does not matter. The inner scan is again subject to `jobs` RLS
(the two-policy OR).

The row count is what makes this LOW: **every reachable path authorizes exactly one
object.** `db.js signedUrl()` (`site/db.js:396`) is `createSignedUrl` on a single path;
`copyJobFile()` (`:384`) is one source + one destination. Nothing in `site/` calls
`storage.list()` — I grepped, the only two `storage.from("job-files")` call sites are those
two. The bucket-wide sweep in `prune-video-inputs` runs as the service role and bypasses
RLS. And `dashboard.js:432-435` mints the signed URL inside a **click** handler, not during
render, so a dashboard with ten jobs mints zero. `app.js:725` mints one per page load.

**Fix:** none proposed. The obvious micro-fix — hoisting `storage.foldername(name)` into a
single computed value — is not expressible inside a policy expression, and the alternative
(an expression index on `(storage.foldername(name))[1]`) is unavailable unless
`storage.foldername` is `IMMUTABLE`, which I **cannot verify from this repo** — it is a
Supabase-managed function in the `storage` schema and no migration here defines it. I am
recording the call count (3, a fact of the two policy bodies) and explicitly *not*
speculating about the volatility marker. At one object per authorization there is nothing to
buy either way.

**Security check:** no data-access change — no fix is proposed. Worth noting for the record
that these two are already `TO authenticated` rather than `TO public`, which is the posture
the MEDIUM asks for on `jobs`; the storage half of this schema got it right first, and its
working E2E download path is the evidence that `authenticated` is the correct role name.

**Confidence:** CONFIRMED for the policy bodies, the call count, and the call sites.
PLAUSIBLE for the plan shape of the correlated `EXISTS`.

---

## LOW: wrapping `auth.uid()` as `(select auth.uid())` in the remaining policies buys nothing measurable, and I am recommending against spending a migration on it

**File:** `supabase-setup.sql:56-57`, `:65`; `supabase-migration-004.sql:11`;
`supabase-migration-005.sql:39`; `supabase/migrations/20260802120000_generation_credits.sql:39`, `:72`

Every remaining policy uses bare `auth.uid()`. The Supabase-linter-flavoured advice is to
wrap them all. Here is why that is a LOW and not a sweep, table by table:

| Policy (final state) | Form | Why the bare call is already cheap |
|---|---|---|
| `maker_profiles` `"Public read"` `USING (true)` + `"Own profile" FOR ALL USING (auth.uid() = id)` | bare | On `SELECT` the two permissive policies OR to `true OR (auth.uid() = id)`. `true` is a `Const`, and `eval_const_expressions` folds an `OR` containing a constant TRUE to TRUE — **the `auth.uid()` call is removed from the plan entirely.** Nothing to optimize. |
| `bids` `"Public read"` `USING (true)` | n/a | Constant. Zero cost. **Intentional and load-bearing — never narrow it.** |
| `video_jobs` `"video_jobs_select_own"` `USING (auth.uid() = user_id)` | bare | Single policy, so the qual is `user_id = <stable expr>`, which nbtree can take as a scan key against `idx_video_jobs_user_id`. For `anon` the key is NULL and `_bt_preprocess_keys` short-circuits the scan with no I/O at all. Already effectively free even for an anon probe. |
| `generation_credits` `"generation_credits_select_own"` | bare | Same, against the PK `user_id`. One row per account. |
| `credit_ledger` `"credit_ledger_select_own"` | bare | Same, against `idx_credit_ledger_user(user_id, created_at desc)` leading column. This is the only append-only-forever table with a client read, and it is the one that indexes cleanly. |
| `jobs` `"Auth insert"` (007), `"Owner update"` (setup.sql:65), `"Maker mark delivered"` (006b:112) | bare | INSERT/UPDATE policies are evaluated per **affected** row, and every write path in `db.js` is single-row (`insertJob`, `acceptBid`, `updateJobStatus` all `.eq("id", jobId)`). 2 permissive UPDATE policies OR together → ~3 `auth.uid()` on the USING side; `"Owner update"` has no `WITH CHECK`, so Postgres reuses its USING expression against NEW, doubling that. ~6 calls on a one-row UPDATE. |
| `bids` `"Auth insert"` (009) | bare | Covered in its own LOW above. |

**Cost:** the only place the bare form genuinely degrades is where the qual becomes a
**filter** instead of a scan key, and there is exactly one such place in the schema — the
un-indexable OR on `jobs`, which is the MEDIUM. Everywhere else the single-policy form is
already index-usable because `auth.uid()` is `STABLE`. Blanket-wrapping the other nine
policies would touch six files, require a fresh audit of each, and save nothing I can
measure.

**Fix:** wrap only the two `jobs` SELECT policies, as part of the MEDIUM's migration. Leave
the rest alone.

**Security check:** the two policies actually changed are covered by the MEDIUM's
equivalence argument. For every policy left alone: no change, so no data-access change.

**Confidence:** CONFIRMED for the policy forms and the index availability. PLAUSIBLE for the
constant-folding of `true OR (auth.uid() = id)` and for the nbtree NULL short-circuit —
both are documented planner/executor behaviours but I cannot demonstrate either without
`EXPLAIN`, and the recommendation ("change nothing") is the same whether or not they hold.

---

## Checked and clear — the reasoning, so a later pass does not redo it

### `public_jobs` view security model and predicate pushdown
Final state is `supabase-migration-006a.sql:26` unchanged; migration 015 only altered
privileges, and nothing recreates the view.

- `WITH (security_invoker = off)` → executes as the view owner (`postgres`), which also owns
  `jobs` and is not `FORCE ROW LEVEL SECURITY` (grepped; nothing sets it). **RLS on `jobs`
  is bypassed entirely for reads through the view.** The anon marketplace grid — the single
  biggest render path in the product — therefore pays **zero** policy evaluations. This is
  optimal and it is deliberate.
- `security_barrier` is **not** set, and that is the right call for cost. Without it, the
  view is a simple single-table projection with no `WHERE` of its own, so the planner pulls
  it up (`pull_up_simple_subquery`) and `getJobs()`'s `.eq("status", …)`, `.contains(…)` and
  `.order("created_at desc")` (`site/db.js:99-103`) land directly on `jobs`, where
  `idx_jobs_status` and `idx_jobs_created_at DESC` are available. Turning
  `security_barrier` on would block flattening and force a subquery scan for no security
  gain, because the view already bypasses RLS. **Do not add it.**
- The privilege posture is correct: 015 revoked `ALL` from `PUBLIC`/`anon`/`authenticated`
  and re-granted `SELECT` only, which is what closed the auto-updatable-view write hole.

### Where the cron cost is *not*
The brief asks me to rank highest anything a cron pays repeatedly. In this schema, nothing
in my scope qualifies, and the reason is structural:

- `video-job-poller` (`supabase-migration-005.sql:54`, every minute) creates its client with
  `SUPABASE_SERVICE_ROLE_KEY` (`video-job-poller/index.ts:204`). `service_role` bypasses
  RLS, so its per-minute `video_jobs` read and all five of its `UPDATE`s pay **zero**
  policy evaluations. The ~37× per-run multiplier applies to none of my scope.
- The poller calls **no** RPC on the happy path. `refund_generation_credit` is reached only
  from a terminal branch (`:234`, `:330`, `:383`), and every one of those branches first
  moves `status` off `'running'`, so the job leaves the poller's own
  `.eq("status","running")` result set. **The refund is paid once per failure, not once per
  minute** — the function's "the poller retries every minute" comment is defensive, not a
  live cost.
- `prune-request-log` (daily, `supabase-migration-006a.sql:85`) runs
  `prune_request_log()` under pg_cron as the job owner — again RLS-bypassing — and
  `DELETE FROM request_log WHERE minute < now() - interval '1 day'` is served by
  `idx_request_log_minute`. `LANGUAGE sql`, `VOLATILE` (correct for a DELETE),
  `SECURITY INVOKER` (correct). Migration 017 notes that its `SET search_path` makes it
  non-inlinable and that this is irrelevant because it is invoked standalone by cron — that
  is right; there is no query plan for inlining to help.
- `prune-video-inputs` (daily, `20260804000000:46`) is an HTTP post to an edge function.
  No SQL function, no policy.

### The four credit RPCs are fully index-covered
The brief flags the later tables as unverified. All access paths check out:

- `consume_generation_credit` — `UPDATE generation_credits … WHERE user_id = $ AND balance > 0`:
  PK. Then `INSERT INTO credit_ledger`: unique check on `uq_credit_ledger_per_job`. One
  statement for the decrement is what makes the concurrency guard work, and it is also the
  cheapest form.
- `grant_generation_credits` — claim `INSERT` checked by `uq_credit_ledger_purchase`
  (partial, `WHERE reason='purchase'`), then an upsert on the `generation_credits` PK.
- `refund_generation_credit` (final version, `20260808000000:36`) — three `credit_ledger`
  reads. The two `EXISTS` probes are `video_job_id = $ AND reason = …`, and
  `reason='consume'` / `reason='refund_failed_run'` each **imply** the index predicate
  `reason IN ('consume','refund_failed_run')`, so both use `uq_credit_ledger_per_job` on its
  leading column. The 24h brake's `count(*)` is `user_id = $ AND created_at > now()-'24h'`,
  which is exactly `idx_credit_ledger_user(user_id, created_at desc)` — equality on the
  leading column plus a range on the second, with `reason` as a heap recheck. The two
  `EXISTS` probes *could* be collapsed into one `bool_or` scan (provably identical: both are
  restrictions of the same `video_job_id = $ AND reason IN (…)` set, and `bool_or` over the
  empty set is NULL → false), saving one index probe **once per failed run**. Not worth a
  migration. Recorded, not recommended.
- `revoke_generation_credits` (`20260808010000:35`) —
  `WHERE stripe_session_id = $ AND reason='purchase'` matches `uq_credit_ledger_purchase`'s
  predicate exactly.

All four are `VOLATILE` (correct — they write), `SECURITY DEFINER` (correct and justified in
025 §3: the balance and its ledger row must move in one transaction), and executable only by
`service_role` after `20260803050000` closed the default-privileges gap. Because they run as
the table owner, they bypass RLS on `generation_credits` / `credit_ledger` entirely — so the
money hot path pays **no** policy evaluation.

### Volatility and DEFINER/INVOKER markers on every trigger function
All eight trigger functions (`increment_bids_count`, `decrement_bids_count`,
`bids_set_bidder_name`, `bids_rate_limit`, `jobs_rate_limit`, `jobs_edit_rate_limit`,
`maker_profiles_rate_limit`, `jobs_guard_maker_update`) carry no volatility marker and are
therefore `VOLATILE`. **That is correct and must stay** — a trigger function that writes
cannot be `STABLE`, and volatility is irrelevant to planning for trigger functions anyway
since they are never inlined or const-folded. `SECURITY DEFINER` on the seven that have it
is load-bearing, not incidental: `request_log` has RLS enabled with **no policies**, so the
throttles could not write it as the caller (010 §2, 013 §2, 014 §5), and 012 documents that
the two counter triggers silently no-op'd for their entire life without it.
`jobs_guard_maker_update` is deliberately `SECURITY INVOKER` and 017 §1 explains why. No
finding, and per the task brief the `search_path` linter warnings are false positives here —
`20260728164500` pins the two that lacked it and every other function declares it inline.

### Statement vs row triggers
Every `FOR EACH ROW` trigger in this schema is correct as-is, because every production write
path is single-row: `db.js` inserts one job, one bid, one profile upsert, and PATCHes by
`.eq("id", …)`. The only multi-row writes in the repo are the `DELETE FROM bids WHERE job_id
LIKE 'sec-probe-%'` statements in the eight cleanup migrations, which fire
`decrement_bids_count()` per row — migration-time only, on a handful of probe rows. No
statement-trigger rewrite is available or needed.

### `request_log` and `processed_stripe_events`
Both have RLS enabled with **zero** policies (`supabase-migration-006a.sql:55`, `:72`).
That is already the cheapest possible posture: with no applicable permissive policy, the RLS
rewriter emits a constant `false` security qual and the plan is `One-Time Filter: false` with
no heap access, for anon and authenticated alike. Every legitimate writer is either
`SECURITY DEFINER` (the throttle triggers) or `service_role` (`underRateLimit`,
`video-worker-proxy/index.ts:137`), both of which bypass RLS. Nothing to do.

### Adjacent, and deliberately left to the index-coverage pass
Two things I tripped over that are outside "RLS and SQL function cost" and belong to the
index/query-shape agent, flagged here only so they are not lost:
`video-worker-proxy/index.ts:76-79` and `:115-119` both do
`count exact head` on `video_jobs` with `.gte("created_at", …)`, and there is **no index on
`video_jobs(created_at)`** — that is on the money path, twice per `start`, against a table
nothing ever deletes from. And `db.js getJobs()`'s `.contains("materials", [material])`
(`site/db.js:100`) needs a GIN index on `jobs.materials` that does not exist, while
`.order("bids_count", …)` (`:102`) has no index either. I have not costed these; they are
not policy or function cost.

### The hard constraint
I did not propose collapsing `db.js:171-274` or `getShipments()` into an embed, widening any
policy, or dropping any `.eq()`/`.in()`. Worth stating what I found while checking: those
three reads are already **the cheapest reads in the schema from an RLS standpoint** — the
`bids` read pays a `Const` policy, the `public_jobs` read bypasses RLS entirely via
`security_invoker = off`, and the `jobs.select("id, file_url").in("id", …)` read is
PK-driven with the policy OR applied only to the handful of rows the PK lookup already
returned. The security design and the cheap design are the same design here. The only
policy-side improvement available to those reads is the `job_shipments` merge, which I am
recommending against for the reasons above.
