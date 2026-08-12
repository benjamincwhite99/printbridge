# Wave 2 — Index coverage vs. real query shapes, and physical schema

Scope: index usability against the query shapes actually issued by `site/*.js` and
`supabase/functions/*/index.ts`; primary keys; foreign keys lacking a supporting index on the
referencing side; the `public_jobs` view's access paths.

**Scale, stated up front so every severity below can be read honestly.** The database is
effectively empty. `docs/E2E-VERIFICATION-2026-07-30.md:127` records the makers feed
answering "0 jobs match" *"against the empty database"*, and line 159 records a render path
fixed from "3 cards for 1 row" to "1 DB row → 1 card". `jobs`, `bids`, `video_jobs` and
`credit_ledger` are in the tens of rows at most. **Nothing in this report is slow today.** The
findings are ranked by (a) whether the access path is on a render path or a cron that pays the
cost repeatedly, and (b) whether the table grows monotonically with nothing pruning it — that
second property is what turns a non-issue into an issue without anyone changing any code.

There are **no CRITICAL and no HIGH findings.** The PK-driven paths — which is most of this
schema — are correctly covered. Section 5 lists what I checked and found already covered, so a
later pass does not re-derive it.

---

## MEDIUM: `video_jobs` has no index on `created_at`, and nothing ever deletes from the table — so the platform daily-spend cap pays a full scan of a monotonically growing table on every paid run

**File:** `supabase/functions/video-worker-proxy/index.ts:74-93` (query at `:76-79`); table DDL
`supabase-migration-005.sql:10-30`

**Cost:**
`underDailyCap()` issues, on every `start` action:

```
SELECT count(*) FROM video_jobs WHERE created_at >= $1     -- $1 = now() - 24h
```

(`.select("id", { count: "exact", head: true }).gte("created_at", since)`.)

`video_jobs` has exactly three indexes: PK on `id`, `idx_video_jobs_user_id(user_id)`,
`idx_video_jobs_status(status)`. **None has `created_at` in it at all**, so this count has no
access path but a full sequential scan plus a per-row filter. There is no partial-index or
leading-column trick available; the predicate's only column is unindexed.

The reason this is worth writing down rather than ignoring: **`video_jobs` is append-only in
practice.** I grepped every `.sql` file, every edge function and every file in `site/` for any
delete against it and there is none. Migration 019 confirms this is deliberate rather than an
oversight — `20260804000000_prune_video_inputs_cron.sql:13` says outright *"`video_jobs` has no
column pointing at the input object"* and the cron it schedules prunes **Storage objects only**.
So the row count only ever rises, while the predicate window stays fixed at 24 hours: the
fraction of the table this scan must read and discard rises toward 100%.

Bounding it from the code: `DAILY_JOB_CAP = 200` (`:71`), so the ceiling is ~73,000 rows/year,
and every row is an attempt — including the 402'd and failed ones, which is the majority in
normal operation. At 73k narrow rows a seq-scan count is still only single-digit milliseconds,
which is why this is MEDIUM and not higher. What earns the MEDIUM is *where* it sits: this is
the fail-CLOSED brake on ~$1.20/run of unrecoverable Modal spend, it runs before the credit
debit on the money path, and it is the one query in this schema whose cost grows without bound
while everything around it stays constant.

`underUserDailyCap()` (`:113-130`) issues the same shape with `.eq("user_id", userId)` added.
That one **is** covered: `idx_video_jobs_user_id` gives equality on the leading column and
`created_at` falls out as a cheap heap recheck over one user's handful of rows. No change
needed there beyond what the composite below gives it for free.

Second, smaller cost on the same table, folded in because it is the same migration:
`video-job-poller/index.ts:209-212` runs `.eq("status", "running")` **once per minute**, and a
reconstruction takes ~37 minutes, so ~37 ticks per run. `idx_video_jobs_status` does serve it.
But `status` is low-cardinality and the table is append-only, so that index carries one entry
per row forever to answer a query that only ever wants the handful that are `running`. A
partial index stays at a few entries permanently. I grepped for every predicate on
`video_jobs.status`: the poller line above is the **only** one — `getMyVideoJobs()`
(`site/db.js:441-450`) filters on `user_id` alone and `getVideoJob()` (`:452-457`) on the PK.

**Fix:**

```sql
-- Serves underDailyCap()'s platform-wide count, and gives underUserDailyCap()
-- an index-only path instead of a heap recheck.
create index if not exists idx_video_jobs_created_at
  on video_jobs (created_at desc);
create index if not exists idx_video_jobs_user_created
  on video_jobs (user_id, created_at desc);

-- The poller's only predicate on status is `= 'running'`. A partial index stays
-- small forever on an append-only table; the full one grows with every row.
create index if not exists idx_video_jobs_running
  on video_jobs (updated_at) where status = 'running';
drop index if exists idx_video_jobs_status;
```

`idx_video_jobs_user_created` makes `idx_video_jobs_user_id` redundant (same leading column) —
drop it in the same migration if you want the write path cheaper:
`drop index if exists idx_video_jobs_user_id;`. The poller's partial index carries `updated_at`
because the poller reads `id, user_id, updated_at` and `giveUpIfStale()` (`:226-228`) uses
`updated_at` immediately, so the index can answer the whole query.

**Security check:** No data-access change. Indexes are invisible to RLS: they change which plan
Postgres picks, never which rows a policy admits. `video_jobs` has exactly one policy,
`video_jobs_select_own` (`supabase-migration-005.sql:39-40`), and it is untouched. No column
list, ownership filter or scoped read is modified — `underDailyCap()` keeps counting rows and
keeps failing CLOSED on error, and `underUserDailyCap()` keeps its `.eq("user_id", …)`. The
`drop index` statements remove *duplicate* access paths only; the dropped predicates are still
answerable by the indexes that replace them, so no query can start returning more rows.

**Confidence:** CONFIRMED — the absent index, the absent prune and the sole `status` predicate
were each verified by grep across all `.sql`, `supabase/functions/` and `site/`.

---

## LOW (MEDIUM once `jobs` passes ~10k rows): `jobs.materials` has no GIN index, so the marketplace material filter is unindexable — and it is re-issued on every filter-pill click

**File:** `site/db.js:100` (`.contains("materials", [material])`); filter-bar handlers
`site/marketplace.js:298-316`, re-fetch at `site/marketplace.js:96`

**Cost:** `getJobs()` builds `materials=cs.{PLA}` → `materials @> '{PLA}'` against `public_jobs`.
`@>` on a `text[]` is answerable **only** by a GIN index; a btree cannot serve array
containment at all. `jobs` has four indexes — PK`(id)`, `idx_jobs_owner_id`, `idx_jobs_status`,
`idx_jobs_created_at(created_at DESC)` — and no GIN anywhere in the repo. So this predicate is
always a full scan with a per-row array comparison.

This is a genuine render path, not a background query. `marketplace.js:96` re-fetches on the
non-animate path, and `initFilterBar()` calls `renderJobs(false)` from the status pills
(`:298`), the material pills (`:307`) **and** the sort `<select>` (`:316`). Every click on the
filter bar is a fresh round trip to `public_jobs`. So the filter path is hit interactively,
repeatedly, per session.

Two honest deflations, which are why this is LOW today:

1. **At tens of rows a seq scan is free** and beats an index. This becomes a real cost past
   roughly 10k `jobs` rows, and only when the chosen material is selective.
2. **`getJobs()` has no `.limit()`.** Every matching row is returned regardless, so the *sort*
   half of this query can never be much improved by an index — there is no `LIMIT` for an
   ordered index scan to stop early against. That is why I am **not** recommending indexes on
   `price_min` or `bids_count` (the other two sort options at `db.js:101-102`), even though
   neither has one: without a `LIMIT` such an index buys only the avoidance of a sort over rows
   that are all being transferred anyway. It would be a dead index bought at write cost. The
   `materials` filter is different because a selective filter reduces rows *read*, which is a
   real win independent of the missing `LIMIT`.

**Fix:**

```sql
create index if not exists idx_jobs_materials_gin
  on jobs using gin (materials);
```

Defensible to defer until `jobs` is in the thousands. If it is deferred, the note worth keeping
is that the fix is one line and needs no code change — the query as written will pick it up.

Do **not** pair this with a `(status, created_at desc)` composite for the filter+sort case; with
no `LIMIT` the sort avoidance is negligible at any scale this product will see pre-launch.

**Security check:** No data-access change. A GIN index on `materials` adds no reachable column
and no reachable row. `materials` is **already** in the `public_jobs` projection
(`supabase-migration-006a.sql:28-33`) and already readable by `anon`, so the index exposes
nothing the view does not. `public_jobs`'s column list — the security boundary named in
006a's own comment — is untouched, and no policy or filter is modified.

**Confidence:** CONFIRMED — no GIN index exists anywhere in the repo (grep for
`create index` across all `.sql`), and the `.contains()` call site plus the three re-fetch
triggers were read directly.

---

## LOW: `idx_bids_job_id` is fully redundant with the `bids_job_id_bidder_id_key` unique index — a duplicate btree maintained on every bid write. `idx_request_log_minute` is probably dead on the hottest insert path in the schema

**File:** `supabase-migration-003.sql:57` (`idx_bids_job_id`), redundant with
`supabase-migration-003.sql:30`; `supabase-migration-006a.sql:74`
(`idx_request_log_minute`)

**Cost:** Final state on `bids`, after `20260727020000` created a second unique index and
`20260727040000` dropped it again:

| index | columns | status |
|---|---|---|
| `bids_pkey` | `(id)` | needed — PK, and `create-checkout-session:196-200` / `notify-bid-accepted:142-146` / `stripe-webhook:319` all look up by `id` |
| `bids_job_id_bidder_id_key` | `(job_id, bidder_id)` | needed — enforces one bid per maker per job |
| `idx_bids_job_id` | `(job_id)` | **redundant** |
| `idx_bids_bidder_id` | `(bidder_id)` | needed — `bidder_id` is the *second* column of the unique index, so that index cannot serve `getBidsByBidder()` |

`job_id` is the **leading** column of `bids_job_id_bidder_id_key`, so that index already answers
every `job_id` predicate in the codebase: `getBids(jobId)` (`site/db.js:134`), the `bids` embed
in `getMyJobs()` (`site/db.js:199`), the `.eq("job_id", jobId)` half of the two edge-function
bid lookups, and the `ON DELETE CASCADE` from `jobs.id`. `idx_bids_job_id` is a strictly
weaker prefix of an index that already exists. The unique constraint is confirmed live in
production, not merely declared: `docs/E2E-VERIFICATION-2026-07-30.md:34` records a duplicate
bid rejected as `23505 bids_job_id_bidder_id_key`.

Cost is write amplification, not read latency: an extra btree insert on every bid, an extra
delete on every bid removal, plus its share of vacuum and WAL. Small — bids are low-volume — but
it is pure waste, and this repo has already litigated exactly this class of bug once:
`20260727040000_drop_redundant_bid_index.sql` dropped a duplicate on `(job_id, bidder_id)` and
recorded the lesson *"grep the name across every migration before creating one"*. It dropped
the newer duplicate and never noticed that 003's own `idx_bids_job_id` is redundant with 003's
own `ADD UNIQUE` seven lines earlier, in the same file.

Secondary, same cost model, **weaker confidence:** `idx_request_log_minute(minute)`
(`006a:74`) has exactly one reader — `prune_request_log()` (`006a:77-80`),
`DELETE FROM request_log WHERE minute < now() - interval '1 day'`, once daily at 04:17. That
DELETE removes a large fraction of a table that only ever holds ~24h of rows, and a
low-selectivity range delete is the classic case where Postgres seq-scans and ignores the index.
Meanwhile `request_log` is written on the hottest paths in the schema: `video-worker-proxy:137`,
`mark-shipped:55`, `create-checkout-session:56`, `create-credit-checkout:52`,
`notify-bid-accepted:43`, plus the `bids_rate_limit()` and `jobs_rate_limit()` BEFORE INSERT
triggers — so *every* bid, *every* commission, *every* checkout and *every* reconstruction start
pays to maintain it. I mark this PLAUSIBLE rather than CONFIRMED because whether the planner
picks it depends on statistics I cannot read from here, and I will not propose a plan check
against production.

**Fix:**

```sql
-- Redundant with bids_job_id_bidder_id_key, which has job_id as its leading
-- column and is confirmed live (E2E 2026-07-30 #10: 23505 on that name).
drop index if exists idx_bids_job_id;
```

Leave `idx_request_log_minute` alone unless the prune is ever observed choosing it; the
write-path saving is real but small, and dropping an index whose planner behaviour I could not
verify is the wrong trade for a table this size. Recording it here so it is not re-derived.

**Security check:** No data-access change. Dropping `idx_bids_job_id` removes no constraint and
no uniqueness guarantee — `bids_job_id_bidder_id_key` is a *constraint-backed* index and is not
touched, so the one-bid-per-maker-per-job rule that `20260727040000` and migration 011 both
depend on still holds, and every `job_id` predicate still has an index. The public SELECT
policy on `bids` is deliberately load-bearing and is not modified. No column list, ownership
filter or scoped read changes.

**Confidence:** CONFIRMED for `idx_bids_job_id` (redundancy is provable from the DDL: it is a
proper prefix of an existing index, and both are in the same file). PLAUSIBLE for the
`idx_request_log_minute` half.

---

## LOW: two foreign keys have no index on the referencing side, so cascaded bid deletion and account deletion each seq-scan `jobs` per referencing row

**File:** `supabase-migration-001.sql:4-5` (`jobs.accepted_bid_id`, `jobs.accepted_maker_id`)

**Cost:** Postgres indexes the *referenced* side automatically (it must be unique) but never the
*referencing* side, and it needs the referencing side to answer "does any row still point at
this?" on delete. Two columns lack it:

1. **`jobs.accepted_bid_id → bids(id)`**, no action specified, so `NO ACTION`. Every
   `DELETE FROM bids` forces an RI check `SELECT 1 FROM jobs WHERE accepted_bid_id = <bid id>`
   with no index → a seq scan of `jobs`. This is not hypothetical: `bids.job_id` is
   `ON DELETE CASCADE` (`supabase-setup.sql:41`), so deleting one job cascades to all its bids
   and pays one `jobs` seq scan **per cascaded bid**, on top of the `decrement_bids_count()`
   trigger's per-row `UPDATE jobs` (`supabase-migration-003.sql:65-73`). At 5 bids/job that is
   5 seq scans of `jobs` to delete one job. Bulk deletes of bids also happen in migrations
   themselves — `supabase-migration-003.sql:12-20` and
   `20260727020000_bid_rate_limit.sql:23-29` both delete duplicate bids, and each is O(bids ×
   jobs) without this index.
2. **`jobs.accepted_maker_id → auth.users(id)`**, also `NO ACTION`. Deleting an account
   seq-scans `jobs`. (`jobs.owner_id` is `ON DELETE SET NULL` and *is* covered, by
   `idx_jobs_owner_id`; `bids.bidder_id` by `idx_bids_bidder_id`.)

Both paths are rare — job deletion and account deletion, neither on a render path — which is why
this is LOW. It is worth one line in a migration because `accepted_bid_id` is on the *cascade*
path, and a cascade is exactly where an unindexed RI check multiplies.

Note that an index on `accepted_maker_id` is **not** needed for any *query*: the "Accepted maker
reads job" policy (`supabase-migration-006b.sql:90-91`) only ever runs as a filter on rows
already located by another predicate. Both client reads of `jobs` drive on an indexed column —
`getMyJobs()` on `owner_id` (`site/db.js:200`) and the scoped `file_url` read on the PK
(`site/db.js:251`). So this index earns its keep on the FK check alone; it will show zero
scans from query traffic, and that is expected rather than evidence it is dead.

**Fix:**

```sql
create index if not exists idx_jobs_accepted_bid_id
  on jobs (accepted_bid_id) where accepted_bid_id is not null;
create index if not exists idx_jobs_accepted_maker_id
  on jobs (accepted_maker_id) where accepted_maker_id is not null;
```

Partial, because both columns are NULL for every unsold job and an RI check never looks for
NULL. Keeps the indexes proportional to sold jobs rather than to all jobs.

**Security check:** No data-access change. These indexes support referential-integrity checks
performed by the system, not by any policy. `accepted_maker_id` and `accepted_bid_id` are
already the subject of live policies (`006b:90-91`, and `accepted_bid_id` is already projected
by `public_jobs` at `006a:32`), so nothing new becomes reachable. No policy, column list,
ownership filter or scoped read is modified, and no constraint's semantics change — `NO ACTION`
stays `NO ACTION`.

**Confidence:** CONFIRMED — both FKs and the absence of any index on either column verified
from the DDL.

---

## 5. Checked and already covered — do not re-derive

Recording the negative results so a later pass does not repeat the work.

### The hard-constrained reads at `site/db.js:171-274` are already optimal. I am proposing no change to them.
All three reads in `getBidsByBidder()` (`:246-257`) and the read in `getShipments()` (`:182-193`)
drive on a **primary key**:

- `public_jobs.select("id, title, status, accepted_bid_id").in("id", jobIds)` → the view inlines
  to `jobs`, and `.in()` on `jobs.id` uses `jobs_pkey`.
- `jobs.select("id, file_url").in("id", jobIds)` → `jobs_pkey` locates the rows; the two SELECT
  policies then apply as a filter on rows already found. This is the best available plan; an
  index on `owner_id`/`accepted_maker_id` would not be used here and would not help.
- `job_shipments.select("*").in("job_id", jobIds)` → `job_id` **is** the PK
  (`20260731030000:41`), so this is an index scan. Both policies' `EXISTS (SELECT 1 FROM jobs j
  WHERE j.id = job_shipments.job_id …)` subqueries resolve through `jobs_pkey` — one PK lookup
  per candidate row, which the migration's own comment at `:127-128` already notes.

The three-read shape costs nothing recoverable by indexing, and per the Wave 2 constraint I am
not proposing to collapse it, widen a policy, or drop an `.eq()`/`.in()`.

### `public_jobs` — projection and index reachability
Created once, at `supabase-migration-006a.sql:26-33`, and never redefined (grepped every
migration). It projects `id, title, description, status, price_min, price_max, timeline_days,
materials, complexity, region, mesh_stats, printability, large, bids_count, accepted_bid_id,
created_at` — no `file_url`, no `owner_id`, no `accepted_maker_id`, no `paid_at`, no
`stripe_session_id`.

**Base-table indexes are fully usable through it.** It is a single-table projection with no
`DISTINCT`, `GROUP BY`, aggregate or set operation, so the rewriter pulls the subquery up and
the planner sees `jobs` directly — the same property `20260727120000:21-27` identified as making
the view auto-updatable. And because it is `security_invoker = off`, no RLS quals are appended
at all, so there is no policy predicate for the planner to work around. Consequence:
`ORDER BY created_at DESC` reaches `idx_jobs_created_at` (matching direction — declared
`DESC`, and a btree scans either way regardless); `.eq("status", …)` reaches `idx_jobs_status`.
`ORDER BY price_min ASC NULLS LAST` and `ORDER BY bids_count DESC` have no index — deliberately
left that way, see the second finding for why (`getJobs()` has no `.limit()`).

`order("price_min", { ascending: true, nullsFirst: false })` is worth one note: `NULLS LAST` is
already Postgres's default for `ASC`, so if `price_min` ever *is* indexed, a plain
`(price_min)` btree matches this ordering exactly — no `NULLS LAST` clause needed on the index.

### Primary keys — all present and all correct for their access pattern
`jobs(id)`, `bids(id)`, `maker_profiles(id)`, `video_jobs(id)`, `processed_stripe_events(id)`,
`generation_credits(user_id)`, `credit_ledger(id)`, `job_shipments(job_id)`,
`request_log(user_id, action, minute)`. Three deserve a note:
- `generation_credits` keyed on `user_id` means `getCreditBalance()` (`site/db.js:430-439`) and
  the atomic `UPDATE … WHERE user_id = … AND balance > 0` inside
  `consume_generation_credit()` are both single PK lookups. Correct by construction.
- `job_shipments` keyed on `job_id` makes "two addresses for one job" unrepresentable *and*
  gives the `.in()` read its index for free. The unique index doubles as the lookup index.
- `request_log(user_id, action, minute)` is the rate limiter — the PK collision *is* the
  control (`video-worker-proxy:135-142`). No supporting index needed or wanted.

### `credit_ledger` — every RPC access path is covered; I traced all four
Indexes: `idx_credit_ledger_user(user_id, created_at desc)`, plus three partial uniques —
`uq_credit_ledger_purchase(stripe_session_id) where reason='purchase'`,
`uq_credit_ledger_per_job(video_job_id, reason) where reason in ('consume','refund_failed_run')`,
`uq_credit_ledger_revoke(stripe_session_id) where reason='revoke'`.

- `refund_generation_credit()`'s consume check (`20260808000000:46-52`) and already-refunded
  check (`:58-65`) both filter `video_job_id = … AND reason = …`. `uq_credit_ledger_per_job`
  serves them: leading column `video_job_id`, equality, and `reason = 'consume'` implies the
  index's `reason in ('consume','refund_failed_run')` predicate — Postgres's predicate-implication
  machinery proves equality against an `IN` list. Even if the planner declined the implication,
  it falls back to `idx_credit_ledger_user`, so this is covered either way.
- The 5-per-24h brake (`:68-72`) filters `user_id = … AND created_at > …` →
  `idx_credit_ledger_user` exactly: equality on the leading column, range on the second.
- `revoke_generation_credits()`'s purchase lookup (`20260808010000:46-48`) filters
  `stripe_session_id = … AND reason = 'purchase'` → `uq_credit_ledger_purchase` exactly.
- `grant_generation_credits()` and the clawback rely on unique violations, i.e. on the index
  itself. Nothing to add.

No index gap on the refund-brake or clawback tables. The `20260808*` migrations add functions,
one partial unique index and a CHECK — no new tables.

### Foreign keys already covered on the referencing side
`bids.job_id → jobs(id) ON DELETE CASCADE` (`idx_bids_job_id`, and the unique index's leading
column — the cascade is covered even after the redundant one is dropped);
`bids.bidder_id → auth.users ON DELETE SET NULL` (`idx_bids_bidder_id`);
`jobs.owner_id → auth.users ON DELETE SET NULL` (`idx_jobs_owner_id`);
`video_jobs.user_id → auth.users ON DELETE CASCADE` (`idx_video_jobs_user_id`);
`credit_ledger.user_id → auth.users ON DELETE CASCADE` (`idx_credit_ledger_user`, leading
column); `generation_credits.user_id`, `maker_profiles.id`, `job_shipments.job_id` — all PKs, so
their cascades are index-driven. The only two gaps are the fourth finding.

### Edge-function reads — all PK-driven, no index gap
`stripe-webhook:108,320,393` (`jobs` by `id`), `:319` (`bids` by `id`), `:360`
(`job_shipments` by `job_id` = PK), `:437` (`processed_stripe_events` by `id`);
`mark-shipped:108,162` (`jobs` by `id`), `:130,140` (`job_shipments` by PK);
`create-checkout-session:114,281` (`jobs` by `id`), `:196` (`bids` by `id`);
`notify-bid-placed:91` and `notify-bid-accepted:99` (`jobs` by `id`), `notify-bid-accepted:142`
(`bids` by `id`); `video-worker-proxy:44,431` (`video_jobs` by `id`). Every one is a unique
index lookup. `prune-video-inputs` touches Storage only, never a table.
