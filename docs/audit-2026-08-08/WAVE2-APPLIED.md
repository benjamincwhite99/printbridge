# Wave 2 — what was applied, and what was deliberately not

Four read-only agents produced `wave2-indexes.md`, `wave2-rls-cost.md`,
`wave2-edge-queries.md`, `wave2-client.md`. This file records the triage: every finding
either shipped, or is written down here with the reason it did not.

**No agent proposed collapsing `site/db.js:171-274` into an embed.** The constraint held in
all four prompts. `wave2-indexes.md` §5 goes further and records the negative result — all
three scoped reads drive on a primary key and are already optimal, so there is nothing to
win there even setting the security boundary aside.

---

## Applied

### Migration `20260809000000_wave2_query_paths.sql` — NOT YET PUSHED
`supabase db push` is hard-blocked by the auto-mode classifier. **The user must run it.**

| § | Change | Why |
|---|---|---|
| 1 | `idx_video_jobs_created_at`, `idx_video_jobs_user_created`; drop `idx_video_jobs_user_id` | `underDailyCap()` counted `created_at >= now()-24h` with no index on that column, on a table nothing ever deletes from |
| 1 | `idx_video_jobs_running` partial; drop `idx_video_jobs_status` | the poller's `.eq("status","running")` is the only `status` predicate in the repo |
| 2 | `idx_jobs_materials_gin` | `.contains()` → `@>` is answerable only by GIN |
| 3 | drop `idx_bids_job_id` | proper prefix of `bids_job_id_bidder_id_key`, seven lines above it in migration 003 |
| 4 | partial indexes on `jobs.accepted_bid_id` / `accepted_maker_id` | unindexed FK referencing columns; the first is on a cascade path |
| 5 | rewrite the two `jobs` SELECT policies | `(select auth.uid())` + `TO authenticated` |
| 6 | `claim_minute_slot()` RPC | replaces a loop of up to N round trips with one |

### Edge functions
- **`video-job-poller`** — the HIGH. The success-branch `UPDATE` was the only one of the
  three terminal writes that neither coerced `score`/`badge` nor checked its result, and a
  failure there left `status` at `running` against a worker still answering `200 complete`,
  so the next tick re-ran the whole branch: ~190 MiB re-transferred and one "your model is
  ready" email, every minute, unbounded. `giveUpIfStale()` cannot catch it because nothing
  throws. Now coerces as the other two branches already did, checks the result, gates the
  email on it, transitions atomically with `.eq("status","running").select("id")`, and
  checkpoints `stl_path` right after upload so a retry costs one narrow statement instead
  of 95 MiB.
- **`video-worker-proxy`** — `underRateLimitN()` calls the new RPC. Fail-OPEN on RPC error
  preserved verbatim.
- **`mark-shipped`** — read-then-write merged into one conditional `UPDATE … .select()`.
  `job_id` is the PK, so zero rows still means exactly "no row" and the 409 is unchanged.

### Client (`?v=` bumped: `db.js` 9→10, `dashboard.js` 7→8, `marketplace.js` 3→4)
- **`dashboard.js`** — the three independent tab loads run in one `Promise.all`. Scheduling
  only; five network waits deep becomes two. No query, scope or filter changed.
- **`db.js` `getMyJobs`** — `getShipments` is no longer called with job ids that provably
  have no shipment row. **Narrows** an `.in()` list; the renderer already discarded those.
- **`marketplace.js`** — `b.bids` → `b.bids_count`. Latent bug, not a perf fix:
  `public_jobs` has no `bids` column, so the comparator returned `NaN` and the sort was a
  no-op that only produced the right answer because the server had already ordered by
  `bids_count`.

---

## Not applied, with reasons

### `prune-video-inputs` 1+N Storage listing (MEDIUM, `wave2-edge-queries.md`)
The analysis is correct: `ceil(U/100) + U` list round trips per daily run, U = user folders
in `job-files`, with the age filter applied client-side. It has a **cliff, not a slope** —
at U ≈ 10k the sweep stops finishing inside the wall clock and silently stops pruning,
and a full bucket fails every upload.

**Deferred because the fix adds a `SECURITY DEFINER` reader over `storage.objects`** — a
table nothing else in this schema touches — to save ~30 round trips a day on a cron, at a
scale (tens of users) where the present cost is zero. That is a new privileged surface
bought for no current benefit.

**Trigger to build it:** when distinct user folders in `job-files` reach ~1,000, or the
first time the function's summary log at `:177` fails to appear. Not before.

### Maker download button on `status='shipped'` (LOW, `wave2-client.md`)
The button renders for a status the Storage read policy omits, so the click is a
guaranteed-failing sign attempt. **Not fixed here: the fix means widening an RLS policy,
which is out of scope for an optimization wave.** Routed to a security pass to decide
whether the policy should include `shipped` or the button should be hidden. The safe half
(hide the button) is a UI change and needs the product call first.

### `stripe-webhook` reads the same `jobs` row twice (LOW)
~20 ms on a webhook that runs a handful of times a day. The reporting agent recommended
against fixing it standalone and I agree — it is not worth a diff in a payment path.

### `idx_request_log_minute` possibly dead (LOW)
`prune_request_log()` is its only reader and a low-selectivity range delete is exactly
where the planner ignores an index. Left alone: dropping an index whose plan could not be
verified is the wrong trade, and `request_log` is small. Recorded so it is not re-derived.

### Blanket `(select auth.uid())` wrapping on every other table (LOW)
`wave2-rls-cost.md` argues against it, and I agree: single-policy quals are already
index-usable because `auth.uid()` is `STABLE`. Only `jobs` had two policies OR'd with the
bare form, and only `jobs` was changed.

### `job_shipments`' two stacked `EXISTS`, and the `bids` INSERT policy's `NOT EXISTS` (LOW)
Both reports found these mergeable and **both recommended against merging**, because the
equivalence holds only via `jobs.id` being the PK, and this repo's incidents come from
policy consolidation. Left exactly as they are. Note recorded in `wave2-rls-cost.md`: the
`bids` self-bid prevention holds *only* because an owner can read their own job — drop that
policy and self-bid prevention fails **open**.

### Dashboard content survives sign-out (LOW)
Real, but it is the invalidation hole a future cache would inherit rather than a present
over-fetch. No cache was added in Wave 2, deliberately.

---

## Still open from Wave 1 — not Wave 2 work, do not lose

1. **Subscribe the reversal events** on Stripe endpoint `we_1Tz3QPJyxvg6iKfnuW8EbFCr`:
   `charge.refunded`, `charge.dispute.created`,
   `checkout.session.async_payment_succeeded`. Clawback code is deployed and Stripe does
   not deliver these, so it never runs and never errors — it looks healthy while doing
   nothing.
2. **The poller's failure path is still unobserved end to end.** Wave 2 changed the
   *success* branch of that same function, which the notes below cover.

---

## Wave 3 — re-verification, and the three fixes it forced

`wave3-reverify.md`. All four required verdicts came back **NO**: no RLS policy widened, no
ownership filter dropped, no scoped read replaced with an embed, no deliberate failure mode
altered. It confirmed the `jobs` policy rewrite is predicate-identical, that
`public_jobs` is still `security_invoker = off` with **no `FORCE ROW LEVEL SECURITY`
anywhere in the repo** (the condition that would have made the owner-executed view consult
policies), and that `getBidsByBidder`/`getShipments` do not appear in the diff at all.

It then found three defects in the newly written code. All three are now fixed.

### HIGH → fixed: the deploy-order gap failed OPEN on a missing function
My own note said "the limiters are effectively off." Wave 3 established the consequence is
worse: `video-worker-proxy:251-257`'s own Wave 1 comment says an unmetered `file` action
saturates the tunnel, starves the poller's status polls, and a job the poller cannot reach
goes `stalled` — **which refunds it**. So the window re-opened a money path, not a
nuisance one. Worse, it was silent and never self-healing: fail-open plus one
`console.error` means a forgotten `db push` leaves the limiter off forever while everything
looks green. And correct deploy order is not sufficient, because PostgREST's schema cache
reload lags the migration.

`underRateLimitN()` now distinguishes `PGRST202` / `42883` ("function does not exist") and
fails **CLOSED** on those, keeping fail-OPEN for transient errors. An absent limiter is not
an open door.

### MEDIUM → fixed: the new RPC used the exact grant pattern migration 026 exists to refute
I wrote `revoke all … from public`, which is verbatim migration 025's mistake.
`20260803050000` documents that Supabase's `ALTER DEFAULT PRIVILEGES … GRANT EXECUTE …
TO anon, authenticated` means a new function receives EXECUTE **explicitly**, and
`REVOKE … FROM PUBLIC` does nothing to an explicit per-role grant — confirmed against
production on 2026-08-03, when `grant_generation_credits` was callable with the published
anon key. 026's `ALTER DEFAULT PRIVILEGES … REVOKE` backstop is **grantor-scoped**, so
whether it covers this function depends on which role creates it — not something to rely
on. Now revoked explicitly `from anon, authenticated, public`, with the anon-key curl probe
written into the migration, because local grant state is not evidence.

### LOW → fixed: the checkpoint broke an invariant `app.js` relied on
`stl_path` used to imply a terminal status. The checkpoint writes it while the job is still
`running`, and `site/app.js:718` gated the delivered-model view on `stl_path` **alone**
(`dashboard.js:543` correctly checked `isReady` too). Owner-only, so no cross-user
exposure, but a persistent terminal-write failure followed by a tunnel drop would let
`giveUpIfStale` refund the credit while the owner already held the STL. `app.js` now checks
a terminal status as well. `app.js` `?v=` bumped 30→31 across all 11 HTML files.

---

## Verification owed

Static checks done: all three edge functions pass
`node --experimental-strip-types --check`; `app.js` / `db.js` / `dashboard.js` /
`marketplace.js` pass `node --check`; all 11 HTML files carry the bumped `?v=`.

Not yet observed at runtime:
- **Push the migration before deploying `video-worker-proxy`.** The fail-closed branch now
  makes the wrong order safe rather than silently permissive — `status`/`file` return 429
  until the RPC resolves — but correct order still avoids the outage.
- **Run the anon-key probe in the migration's section 6** after pushing. It is the only
  thing that proves the revoke took; migration 026's history is that a local test cannot.
- The poller's rewritten success branch only exercises when a run completes.
- The `stl_path` checkpoint's reuse path only exercises when the terminal write fails,
  which is the condition it exists for and is hard to provoke deliberately.
