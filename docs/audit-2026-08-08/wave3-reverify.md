# Wave 3 — re-verification of the Wave 2 diff

Scope: the uncommitted working-tree diff on top of `e6b7183`, plus the two new untracked
files (`supabase/migrations/20260809000000_wave2_query_paths.sql`, `WAVE2-APPLIED.md`).
Nothing outside that diff was re-audited. Pre-existing issues Wave 2 did not touch are
deliberately absent.

**Headline: no RLS widening, no dropped ownership filter, no embed, no altered
fail-open/fail-closed posture. Three findings, none of them a data-exposure regression:
one deploy-order hazard (confirmed, and worse than stated), one new-attack-surface gap on
the new RPC's grants, one broken invariant the client relies on.**

Static checks re-run independently: all three edge functions pass
`node --experimental-strip-types --check`; `db.js` / `dashboard.js` / `marketplace.js` pass
`node --check`; all 11 HTML files carry `db.js?v=10`, and `dashboard.js?v=8` /
`marketplace.js?v=4` where present.

---

## Verdicts

### 1. Did any change widen an RLS policy? — **NO**

**The two rewritten `jobs` SELECT policies admit exactly the same rows.**

Old (`supabase-migration-006b.sql:85-93`), no `TO` clause:
`USING (auth.uid() = owner_id)` and `USING (auth.uid() = accepted_maker_id)`.
New (`20260809000000_wave2_query_paths.sql:156-164`): identical predicates with
`(select auth.uid())` and `TO authenticated`.

- **`auth.uid()` → `(select auth.uid())`** — same value, fewer evaluations. The qual is
  otherwise character-for-character the same predicate on the same column. No new OR
  branch, no `EXISTS`, no widened comparison. Verified by diffing the two texts, not by
  reading the migration's comment.
- **`TO public` → `TO authenticated`** — the only role removed from scope is `anon`
  (and `postgres`/`service_role`, which are RLS-exempt as table owner / `bypassrls`).
  For `anon` there is no `sub` claim, `auth.uid()` is NULL, and `NULL = owner_id`
  evaluates to NULL, never true — so `anon` matched zero rows before and matches zero
  rows now. The table grant to `anon` is untouched, so `GET /rest/v1/jobs` still returns
  `[]` rather than starting to 401.
- **The logged-out marketplace grid cannot break.** `public_jobs` is
  `WITH (security_invoker = off)` (`supabase-migration-006a.sql:26-27`) and is never
  redefined afterwards — `20260727120000_public_jobs_read_only.sql:71-81` only
  REVOKEs and re-GRANTs, there is no second `CREATE VIEW` anywhere
  (`grep -rn public_jobs --include=*.sql` → no other CREATE). It therefore executes as
  its owner, which also owns `jobs`, and there is **no `FORCE ROW LEVEL SECURITY`
  anywhere in the repo** (grep for `force row level` → zero hits), so the owner is
  RLS-exempt and `anon`'s policies on `jobs` are never consulted. `bids_count` is in the
  projection (`006a:32`), so `site/marketplace.js`'s new sort key needs nothing added.
- **Nothing else reads `jobs` as `anon`.** Every SQL object that subqueries `jobs`
  (`supabase-migration-003.sql:40`, `006b:54`, `20260726203000:28-35`,
  `20260731030000:102` and `:119`) sits inside a policy that is already
  `TO authenticated` or is gated on `auth.uid() IS NOT NULL`. The one that matters most —
  storage's "Accepted maker read job files" (`20260726203000_security_audit_007.sql:23-36`,
  `TO authenticated`, `EXISTS (SELECT 1 FROM jobs …)`) — is evaluated as `authenticated`,
  so the rewritten policy still satisfies it. Same for the `bids` self-bid `NOT EXISTS`
  (`20260726234500:34`) and both `job_shipments` policies, whose migration explicitly
  records the dependency (`20260731030000:130-139`). All fail *closed* if broken, and
  none is broken.
- **"Bidder reads job bid on" was NOT resurrected.** The migration contains exactly two
  `create policy` statements (lines 157 and 162). `grep -n "Bidder reads job bid on"` on
  the new file returns one hit, line 121, inside a comment warning against it.

### 2. Did any change drop an `.eq()` / `.in()` ownership filter? — **NO**

Every query touched by the diff, checked one by one:

| Query | Scope before | Scope after |
|---|---|---|
| `video-job-poller/index.ts:214-217` tick SELECT | `.eq("status","running")`, service role | unchanged; one column added |
| `video-job-poller/index.ts:370-371` checkpoint UPDATE (new) | — | `.eq("id", job.id)` |
| `video-job-poller/index.ts:399-407` terminal UPDATE | `.eq("id", job.id)` | `.eq("id", job.id).eq("status","running")` — **narrower** |
| `mark-shipped/index.ts:133-142` | `.eq("job_id", jobId)` | unchanged, `+ .select("job_id")` |
| `video-worker-proxy/index.ts:161-163` | `user_id` from the verified JWT | `p_user: userId`, same value |
| `site/db.js:197-201` `getMyJobs` | `.eq("owner_id", userId)` | unchanged |
| `site/db.js:226-228` `getShipments` call | `.in()` over all job ids | `.in()` over a **subset** |
| `site/dashboard.js:669-673` | three calls, each `user.id` | same three calls, same args |

On the `getMyJobs` narrowing specifically: it only ever removes ids from the `.in()`
list, and `getShipments` (`site/db.js:182-193`) is otherwise byte-identical, so RLS on
`job_shipments` remains the sole decider of who gets a row. The four statuses
(`site/db.js:225`) are exactly the set in migration 024's "Hired maker reads shipment"
(`20260731030000_job_shipments.sql:123`) and exactly `HIRED_STATUSES` in
`site/dashboard.js:178`, which already gates the render at `:289`. I also checked it
cannot hide a row from an **owner** (whose policy at `:99-106` has no status condition):
the only writer of a shipment row is `stripe-webhook`, which sets
`status: "in_progress"` in the same invocation (`stripe-webhook/index.ts:397`, the only
`status:` write in that file), and no code path moves a paid job back out of the four —
`db.js updateJobStatus` accepts only `delivered`/`complete` (`site/db.js:314`) and
`mark-shipped` only writes `shipped`. No functional regression either.

The new checkpoint UPDATE carries no `.eq("status", …)`, but it is idempotent: the path it
writes is deterministic (`${userId}/${jobId}/model.stl`, `video-job-poller:171`), so a
concurrent tick can only rewrite the same value into the same row.

### 3. Did any change replace a scoped read with a PostgREST embed? — **NO**

`site/db.js:250-293` (`getBidsByBidder`) and `:182-193` (`getShipments`) **do not appear
in the diff at all** — `git diff -- site/db.js` shows one hunk, `@@ -204,9 +204,28 @@`,
entirely inside `getMyJobs`. The three separate scoped reads are intact:
`public_jobs` for the summary (`:266`), a narrow `jobs.select("id, file_url")` (`:270`),
`db.getShipments` (`:275`). No `select()` string anywhere in the diff gained a nested
`table(...)` embed; the only embed in the file, `bids!bids_job_id_fkey(*)` at `:199`, is
pre-existing, unchanged, and reads a table that is public by design.

### 4. Did any change alter a deliberate failure mode? — **NO** (but see HIGH below)

- `underRateLimit()` (`video-worker-proxy:135-142`) — **not in the diff.** Still
  fail-OPEN.
- `underDailyCap()` (`:74-93`) and `underUserDailyCap()` (`:113-130`) — **not in the
  diff.** Still fail-CLOSED.
- `underRateLimitN()` (`:159-169`) — fail-OPEN preserved exactly. Old code returned
  `true` from `underRateLimit` on any non-`23505` error, so a transient failure on any
  slot short-circuited the loop to "allow"; new code returns `true` on any RPC error.
  Same posture. The one behavioural delta is `data === true`, which turns a hypothetical
  NULL return into a 429 — **stricter**, not looser, and unreachable because the function
  returns a non-null boolean on every non-exception path.
- Slot semantics are identical: same minute floor (`Math.floor(Date.now()/60000)*60000`,
  `:160`), same scan order 0…n-1, same row shape `action || ':' || s` producing
  `status:3` (`migration:203`), so the PK `(user_id, action, minute)`
  (`supabase-migration-006a.sql:69`) still does the enforcement and
  `prune_request_log()` (`006a:77-79`) still collects it. Same-order scanning across all
  sessions also makes it deadlock-free, which the round-trip loop got for free and the
  SQL version keeps. One incidental *tightening*: the old loop recomputed `minute` per
  iteration, so a call straddling a minute boundary could find fresh slots mid-loop; the
  new one pins the minute once.
- `claim_minute_slot` posture, all four checked: `security definer` (migration:193) ✓,
  `set search_path = public, pg_temp` with `pg_temp` last so temp objects cannot shadow
  (:193) ✓, `revoke all … from public` (:216) ✓, `grant execute … to service_role`
  (:217) ✓. Volatility is the plpgsql default VOLATILE, which is what makes PostgREST
  route the RPC as a writable POST. `p_limit` is bounded 1..100 (:197-199) and the only
  callers pass literals 10 and 5 (`video-worker-proxy:242`, `:261`). The exception
  handler catches only `unique_violation`, and `request_log` has exactly one unique
  constraint (its PK), so no other constraint violation can be silently swallowed as
  "slot taken". **But see MEDIUM below on who can call it.**

---

## HIGH: the deploy-order gap re-opens a Wave 1 money fix, silently and without a time limit

**File:** `supabase/functions/video-worker-proxy/index.ts:159-169`;
`supabase/migrations/20260809000000_wave2_query_paths.sql:190`

**Your reading is CONFIRMED, and the consequence is worse than "the limiters are
effectively disabled."** Until the migration is pushed, `supa.rpc("claim_minute_slot", …)`
resolves to nothing, PostgREST answers `PGRST202` (function not found in schema cache),
`error` is truthy, and `:167` returns `true` — allow. The `status` (10/min) and `file`
(5/min) limiters are off. `start` and `upload` still use `underRateLimit()`, which inserts
directly and is unaffected; both daily caps are unaffected.

What you missed is what the `file` limiter is actually for. Its own comment,
`video-worker-proxy/index.ts:251-257`, written when Wave 1 added it:

> each call streams a whole STL (up to ~95 MiB) out of the worker. Unmetered, an owner
> replaying it in a loop saturates the tunnel and the worker's request slots, which
> starves the once-a-minute status polls the poller depends on — and a job the poller
> cannot reach goes "stalled", which refunds it. So an egress flood turns into free
> credits for everyone whose run was in flight.

So this window does not merely re-open a nuisance limiter; it re-opens the **credit-refund
starvation chain**, which the briefing's cost model classifies as money. Two further
aggravations:

1. **It is silent and has no natural end.** Fail-open plus a single `console.error` is the
   only signal. If the migration push is forgotten, or fails, or is applied to the wrong
   project, both limiters stay off indefinitely and every dashboard looks healthy — the
   same failure shape as the unsubscribed Stripe reversal events already on the open list.
2. **Correct order is necessary but not sufficient.** PostgREST resolves RPCs from its
   schema cache. Between the migration committing and the cache reloading, the RPC still
   404s and still fails open. Short window, but it means "I pushed the migration first"
   is not proof the limiter is live.

**Attack:** any authenticated user, during the window, loops
`GET /functions/v1/video-worker-proxy?action=file&job=<their own job>&path=exports/model.stl`.
`ownsJob()` (`:250`) is satisfied — it is their own job — and the limiter now waves every
call through. The tunnel saturates; the poller's `status` fetch for *other* users' runs
times out; `giveUpIfStale()` (`video-job-poller:231-251`) marks them `stalled` and
`refundCredit()` returns their credits.

**Impact:** free reconstructions for the attacker, bounded by the 5-refund/24h brake
(migration `20260808000000`) at roughly 5 × $1.20/day, plus collateral: other customers'
in-flight paid runs are destroyed, and worker egress is unmetered.

**Fix:** push the migration before deploying the function — and make the dependency
non-silent, so a missing function is not indistinguishable from a database blip:

```ts
if (error) {
  // A MISSING function is a deploy-order mistake, not an outage. Fail CLOSED on it:
  // fail-open exists for transient database trouble, not for "the migration was
  // never pushed", which never heals and never alarms.
  const missing = error.code === "PGRST202" || error.code === "42883" ||
                  /claim_minute_slot/.test(error.message ?? "");
  console.error("[video-worker-proxy] rate limit check failed:", error.message);
  return !missing;   // transient → allow (unchanged); missing → 429
}
```

**Confidence:** CONFIRMED for the mechanism (`.rpc` on a nonexistent function returns an
error; `:164-167` returns `true`). PLAUSIBLE for the starvation-to-refund conversion —
that is Wave 1's own stated threat model for this limiter, not something I ran.

---

## MEDIUM: the new RPC's grants use the exact revoke pattern migration 026 documented as insufficient

**File:** `supabase/migrations/20260809000000_wave2_query_paths.sql:216-217`

The new function is locked down with

```sql
revoke all on function claim_minute_slot(uuid, text, timestamptz, int) from public;
grant execute on function claim_minute_slot(uuid, text, timestamptz, int) to service_role;
```

That is verbatim the pattern migration 025 used and **migration 026 exists specifically to
say it does not work on Supabase**
(`20260803050000_revoke_credit_rpcs_from_api_roles.sql:8-19`): Supabase ships
`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon,
authenticated`, so a newly created function receives EXECUTE **explicitly** per role, and
`REVOKE … FROM PUBLIC` does not remove an explicit per-role grant. 026 confirmed that
against production by calling `grant_generation_credits` with nothing but the published
anon key.

Migration 028 is *probably* safe, because 026 line 36 also ran
`alter default privileges in schema public revoke execute on functions from anon,
authenticated`. But that protection is weaker than an explicit revoke in two ways I cannot
resolve statically: `ALTER DEFAULT PRIVILEGES` is scoped **to the grantor role** that ran
it, so it only covers functions later created by that same role, and Supabase also
maintains default-privilege entries for other bootstrap roles. The migration's own comment
(`:184-185`) cites 026 as the reason it is safe — i.e. it is relying on the mitigation
rather than repeating the control, which is the same shape as the "the decision is still
recorded, so it must still hold" failure the Wave 1 summary calls out.

**Attack** (only if `anon` or `authenticated` did receive EXECUTE): an unauthenticated
caller with the published anon key POSTs `/rest/v1/rpc/claim_minute_slot` with
`{"p_user":"<uuid>","p_action":"<arbitrary text>","p_minute":"<any timestamp>","p_limit":100}`.
Real user uuids are harvestable — `bids` is world-readable by design and exposes
`bidder_id` — and `request_log.user_id` has **no FK to `auth.users`**
(`20260727030000:13`), so even invented uuids insert cleanly. `action` is unbounded
`text` (`supabase-migration-006a.sql:66`). Two consequences: (a) an unauthenticated,
unbounded INSERT primitive into `request_log` with attacker-chosen row size — table bloat
and disk pressure on the production database, cleaned only once a day by
`prune_request_log`; (b) pre-burning a chosen victim's `status:0..9` / `file:0..4` slots
for the current minute, denying them downloads. It cannot forge the `start` or `upload`
rows — the function always appends `':' || s`, so `'start'` itself is unreachable — and it
cannot read anything.

**Impact:** if the grant is present, unauthenticated write access to a production table
plus a targeted per-user download DoS. If absent, zero — this is then a
defence-in-depth gap only.

**Fix:** one line, matching 026, and it costs nothing to add even if redundant:

```sql
revoke execute on function claim_minute_slot(uuid, text, timestamptz, int)
  from anon, authenticated, public;
```

Verify the way 026 says to — over PostgREST with the anon key, not from psql, no SQL
editor needed:

```
curl -s -o /dev/null -w '%{http_code}\n' -X POST "$SUPABASE_URL/rest/v1/rpc/claim_minute_slot" \
  -H "apikey: $ANON" -H "Authorization: Bearer $ANON" -H 'content-type: application/json' \
  -d '{"p_user":"00000000-0000-0000-0000-000000000000","p_action":"probe","p_minute":"2026-08-09T00:00:00Z","p_limit":1}'
```
Expect `404`/`401` before the migration and `403` (42501 permission denied) after. A
`200` means the grant is live and this finding is real.

**Confidence:** PLAUSIBLE. The mechanism is CONFIRMED and documented in this repo's own
migration 026; whether it applies to this function depends on a production grant state I
cannot read from here.

---

## LOW: the `stl_path` checkpoint breaks the invariant `app.js` uses to decide a model is delivered

**File:** `supabase/functions/video-job-poller/index.ts:369-376`; `site/app.js:718`

Before this diff, `stl_path` and the terminal `status` were written by the same statement,
so a non-null `stl_path` implied a terminal status. The checkpoint now writes `stl_path`
onto a row that is still `running`. `site/dashboard.js:543` gates its button on
`isReady && job.stl_path` and is fine. `site/app.js:718` gates on
`if (!job || !job.stl_path)` — **status is never checked** — so `create.html?videoJob=<id>`
now renders the delivered-model sheet, signs the STL (`:725`) and opens the commissioning
flow for a job the database still calls `running`.

**Attack:** not reachable across users — `video_jobs` SELECT is owner-only
(`supabase-migration-005.sql:38-40`) and the storage path is under the owner's own folder.
The owner-only path that has a cost: if the terminal UPDATE at `:399-407` fails
persistently (a DB error, not zero rows), the job stays `running` with `stl_path` set. The
owner can now fetch and commission the STL. If the tunnel later goes away, the next tick
takes the `!statusResp.ok` / throw branch, `giveUpIfStale()` fires immediately (the
checkpoint deliberately does not bump `updated_at`, so the staleness clock is already
long past), the job is marked `stalled` **and the credit is refunded** — while the user
already holds the deliverable. Pre-diff, that same sequence left `stl_path` NULL, so the
refund was honest.

**Impact:** at most one free reconstruction (~$1.20) per occurrence, capped further by the
5-refund/24h brake. Requires a database write failure on one specific statement, which no
user input can provoke — `score`/`badge` are now coerced and truncated at `:402-403` and
every other field is server-generated. Not attacker-triggerable; a correctness hole rather
than an exploit.

**Fix:** one line in `site/app.js`, restoring the gate `dashboard.js` already has, with no
RLS change:

```js
const READY = ["complete", "complete_with_warnings"];
if (!job || !job.stl_path || !READY.includes(job.status)) { backToIntake(); return; }
```

**Confidence:** CONFIRMED for the broken invariant and the ungated client read (traced
`:369-376` → `video_jobs` row → `app.js:718`). PLAUSIBLE for the refund-plus-delivery
combination, which needs the write failure to actually happen.

---

## Explicitly checked and clean

- **`video-job-poller` coercion parity.** `:402-403` is character-identical to the two
  branches that already did it (`:337-338` delivery-failure, `:431-432` worker-failure).
  Same `Number.isFinite(Number(...)) ? Math.round(Number(...)) : null` and same
  `typeof … === "string" ? …slice(0,60) : null`.
- **The atomic transition cannot skip a legitimate delivery.** `.eq("status","running")`
  can only lose to another tick that already moved the row, and that tick is the one that
  sent the email (`:409-419`). The `continue` leaves the STL stored and checkpointed, so
  the retry is cheap. A deterministically-failing terminal UPDATE still loops (the 3-hour
  staleness escape is unreachable while the worker answers 200), but the diff strictly
  shrinks that pre-existing hazard: no email per minute, and no 95 MiB per minute.
- **No secret or tunnel leakage in the new code.** The three new `console.error` calls
  (`:373`, `:415-417`) carry job id, error message and a storage path. Neither
  `WORKER_BASE_URL` nor `WORKER_API_KEY` appears in the diff outside the unchanged
  `X-Worker-Key` header at `:160` and `:259`, and the function's response body is still
  only `{ checked }` (`:453`).
- **`contentType: "application/octet-stream"` untouched.** `uploadResultFile`
  (`:182-184`) is not in the diff at all, so migration 018's one-entry MIME allowlist
  still holds for every writer.
- **`mark-shipped` authorization is untouched.** The diff's first changed line is 126; the
  three checks above it (`accepted_maker_id === user.id`, `paid_at` non-null,
  `status === "in_progress"`) are at `:107-124` and unmodified, as are the auth
  (`:72-81`) and rate limit (`:83-85`) gates. Zero rows genuinely means "no shipment row":
  the client is built with `SUPABASE_SERVICE_ROLE_KEY` (`:75-78`), which bypasses RLS, so
  the absence of any UPDATE policy on `job_shipments` (deliberate,
  `20260731030000:83-96`) cannot masquerade as an empty result. `job_id` is the PK
  (`20260731030000:41`), so at most one row can match.
- **Index drops touch no constraint and no uniqueness guarantee.** All three targets are
  plain `CREATE INDEX`: `idx_video_jobs_user_id` and `idx_video_jobs_status`
  (`supabase-migration-005.sql:29-30`), `idx_bids_job_id`
  (`supabase-migration-003.sql:57`). `bids_job_id_bidder_id_key` is an
  `ALTER TABLE … ADD UNIQUE (job_id, bidder_id)` constraint
  (`supabase-migration-003.sql:29-30`) and is not named anywhere in the new migration —
  one bid per maker per job survives. The three `credit_ledger` partial unique indexes
  that carry refund/grant/clawback idempotency (`uq_credit_ledger_purchase`,
  `uq_credit_ledger_per_job` at `20260802120000:63-67`, `uq_credit_ledger_revoke` at
  `20260808010000:30-31`) are likewise untouched. As a safety property: `DROP INDEX` on a
  constraint-backed index errors rather than silently dropping, so a name collision would
  fail the migration loudly.
- **`site/marketplace.js` `bids_count`.** In the `public_jobs` projection
  (`supabase-migration-006a.sql:32`), already granted to `anon` and `authenticated`
  (`20260727120000:76`), and already the server-side `ORDER BY` key (`site/db.js:102`).
  Client-side sort of data the client already has — exposes nothing new.
- **`site/dashboard.js` `Promise.all`.** Scheduling only. Same three functions, same
  `user.id` argument, same render order below. No query text changed.
