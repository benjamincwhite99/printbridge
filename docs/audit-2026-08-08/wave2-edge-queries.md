# Wave 2 — edge function data access (`supabase/functions/*/index.ts`) and the RPCs they call

Scope: the nine Deno edge functions and the four credit RPCs. No client code, no RLS
policy rewrites, no index survey beyond the indexes these nine functions actually use.

`site/db.js:171-274` and `getShipments()` were not examined and nothing here touches them.

**Up front, the honest negatives** (detail in "Examined and not findings" at the end):

- There is **no `select("*")` anywhere in the nine functions.** Every read names its
  columns and every named column is used. The service-role blast-radius concern in the
  task prompt does not apply — I checked all 20 reads.
- The **poller's per-tick DB cost is already near-minimal**: one batched
  `SELECT id, user_id, updated_at WHERE status='running'` per tick for *all* jobs (not
  per job), plus exactly one `UPDATE` per still-running job. No `getUserById`, no Storage
  call, no re-read of state it just wrote on the per-tick path.
- The Storage call at `video-job-poller/index.ts:182` is **not** on the per-tick path.
  It is reached only from the `complete` branch, once per run — *except* under
  finding 1, which is what makes finding 1 the whole report.

---

## HIGH: the poller's success-branch `UPDATE` is the only one of the three terminal writes that neither coerces `score` nor checks its own error — and its failure is an unbounded ~190 MiB/minute re-delivery loop plus one "your model is ready" email per minute, forever

**File:** `supabase/functions/video-job-poller/index.ts:356-368` (the write), with the
trigger at `:358-359` and the amplification at `:306` / `:352` / `:182`

**Cost:**

Trace the loop. Per tick, per job in `status='running'`:

1. `:209-212` batched select — 1 round trip per tick total.
2. `:253` worker `GET /api/jobs/{id}` — worker answers `complete`.
3. `:294` `auth.admin.getUserById` — 1 Auth API call.
4. `:306` `uploadResultFile("exports/model.stl")` — **fetch ~95 MiB from the worker
   through the ngrok tunnel, then `.upload(..., { upsert: true })` ~95 MiB into
   `job-files`.** The delivered run's STL was 100,000,084 bytes (the comment at `:301`
   states it).
5. `:352` same again for `preview/turntable.png`.
6. `:356-364` the terminal `UPDATE`. **Its result is discarded entirely** — the line is
   `await supa.from("video_jobs").update({...}).eq("id", job.id);` with no destructuring
   at all, so neither `error` nor the affected-row count is read.
7. `:366-368` the email is sent **unconditionally on the outcome of step 6**.

If step 6 fails, `status` is never moved off `'running'`, so the next tick selects the
same row and repeats steps 2-7 verbatim. Nothing terminates it:
`giveUpIfStale()` is only called from the `catch` at `:258` and the `!statusResp.ok`
branch at `:277`, and the worker is answering `200 complete` on every tick — so the
3-hour staleness escape is unreachable on this path. There is no tick counter and no
attempt cap.

Concrete cost once triggered, at 1 tick/minute:

- ~190 MiB of transfer per tick (95 MiB worker/tunnel egress + 95 MiB Storage ingress),
  = **~11 GiB/hour, ~267 GiB/day**, indefinitely, for one job.
- 1,440 `getUserById` calls/day and 1,440 identical **"Your 3D model is ready" emails per
  day to one customer** from the DKIM-signed `commissions@fotoscraft.com`. Resend's free
  tier is 3,000/month — exhausted in ~2 days, at which point *every* notification in the
  product (bid placed, bid accepted, shipped, failure+refund copy) stops sending.
- The customer's dashboard shows the job stuck at `running` the whole time.

Two ways the `UPDATE` fails, and both are live:

- **A non-integer `score`.** `video_jobs.score` is `INT`
  (`supabase-migration-005.sql:19`), and `:358` writes `score: snap.score ?? null` — the
  worker's JSON value **raw**. `91.7` or `"91"` is rejected by PostgREST/Postgres. This is
  not speculative: the *other two* terminal writes in this same file already coerce it —
  `:324` and `:376` both use `Math.round(Number(snap.score))`, and the comment at
  `:113-118` says outright *"this value arrives as JSON from the worker and nothing checks
  it at runtime … video_jobs.score is INT, so a string is rejected there, but that
  UPDATE's error is not checked."* The coercion was applied to the email builder and to
  two of three writes, and missed on the third — which is the only one standing in front
  of a 95 MiB round trip. `badge` at `:359` is likewise raw where `:325` and `:377` slice
  it to 60 chars. The worker and this repo deploy independently.
- **Any transient failure** — statement timeout, connection reset, a PostgREST 5xx. A
  one-off blip on a single `UPDATE` is ordinary, and here it converts into a permanent
  runaway rather than a retried write.

This is the sixth instance of the standing lesson in this repo, and the first where the
unchecked write is followed by a 95 MiB re-fetch.

**Fix:** three parts. Do not drop the email — gate it.

```ts
// :356 — coerce exactly as :324-325 and :376-377 already do, and CHECK THE WRITE.
const { data: doneRows, error: doneErr } = await supa.from("video_jobs").update({
  status,
  pct: 100,
  score: Number.isFinite(Number(snap.score)) ? Math.round(Number(snap.score)) : null,
  badge: typeof snap.badge === "string" ? snap.badge.slice(0, 60) : null,
  stl_path: stlUrl,
  turntable_path: turntableUrl,
  updated_at: new Date().toISOString(),
}).eq("id", job.id).eq("status", "running").select("id");

if (doneErr || !doneRows?.length) {
  // The row is still `running`, so the next tick will retry — but it must not
  // also re-mail. A repeated "ready" email is the customer-visible failure.
  console.error(`[video-job-poller] job ${job.id} DELIVERED BUT NOT RECORDED ` +
                `(${doneErr?.message ?? "zero rows"}) — stl=${stlUrl}, not emailing`);
  continue;
}

if (email) {
  await sendEmail(email, "Your 3D model is ready", readyEmailHtml(snap.score ?? null, snap.badge ?? null));
}
```

`.eq("status","running")` + `.select("id")` also makes the transition atomic, matching
the pattern already used at `mark-shipped:161-166` and `stripe-webhook:392-404`. Note the
zero-row branch is *not* silently swallowed — that is the standing lesson.

Second part, so a persistent write failure costs one small statement per tick instead of
190 MiB — checkpoint the upload separately from the terminal transition:

```ts
const stlUrl = await uploadResultFile(...);
// … existing !stlUrl branch unchanged …
const { error: pathErr } = await supa.from("video_jobs")
  .update({ stl_path: stlUrl }).eq("id", job.id);
if (pathErr) console.error(`[video-job-poller] job ${job.id}: stl_path checkpoint failed: ${pathErr.message}`);
```

Third part — add `stl_path, turntable_path` to the tick select at `:211` and skip the
transfer when the checkpoint is already there:

```ts
.select("id, user_id, updated_at, stl_path, turntable_path")
…
const stlUrl = (job.stl_path as string | null) ?? await uploadResultFile(
  supa, job.id as string, job.user_id as string, "exports/model.stl", "model.stl");
```

Re-uploading identical bytes with `upsert: true` is what this replaces, so behaviour is
unchanged; only the redundant transfer goes. Two extra columns on a select that already
returns one row per running job is free (single-digit rows).

**Security check:** Touches a column list and adds a write. The reader is
`video-job-poller` under the **service role**, which bypasses RLS entirely — adding
`stl_path`/`turntable_path` to its select grants it nothing it did not already hold, and
neither value leaves the function (they are used for a conditional and written back to
the same row). No RLS policy, no client-reachable projection, no ownership filter is
touched; the `.eq("id", job.id)` scope is preserved and `.eq("status","running")` narrows
it further. `contentType: "application/octet-stream"` in `uploadResultFile` is untouched,
so migration 018's one-entry MIME allowlist still holds.

**Confidence:** CONFIRMED for the mechanism (discarded write result, no early return, no
staleness escape, unconditional email, 95 MiB re-fetch with `upsert: true`) — all traced
line by line. PLAUSIBLE for how often the *specific* `score` trigger fires, since today's
worker appears to send integers; the transient-failure trigger needs no cooperation from
the worker.

---

## MEDIUM: `underRateLimitN()` issues up to N sequential `INSERT`s to claim one slot — 55 round trips to serve 10 `status` calls in a minute, and 10 failed writes per request once the limit is reached

**File:** `supabase/functions/video-worker-proxy/index.ts:149-154`, called at `:227`
(`n=10`, `status`) and `:246` (`n=5`, `file`)

**Cost:** The slot scan restarts at 0 on every call, so the k-th call inside a minute
costs k round trips. Serving 10 `status` calls in one minute = 1+2+…+10 = **55
`request_log` INSERTs**, and every call after that costs a flat **10 INSERTs, all of them
unique-violation failures, before returning 429** (`~10-30 ms` per PostgREST round trip →
100-300 ms of pure latency spent deciding to refuse). `file` at n=5 is 15 then 5.

That inverts the limiter: past the threshold, each request an attacker sends costs us ten
write attempts and costs them one. It is the only loop-issuing-one-query-per-iteration in
all nine functions.

Honest scale: `status` and `file` are **not called by the site at all** (`app.js` only
uses `upload` and `start`, as the comment at `:225` states), so today this is
theoretical volume on a path only a deliberate caller reaches. That is exactly who a
limiter is for, which is why this is MEDIUM and not LOW.

**Fix:** move the identical loop inside Postgres — same algorithm, same slot ordering,
same result, 1 round trip.

```sql
create or replace function claim_minute_slot(
  p_user uuid, p_action text, p_minute timestamptz, p_limit int
) returns boolean
language plpgsql security definer set search_path = public, pg_temp as $$
declare s int;
begin
  for s in 0 .. p_limit - 1 loop
    begin
      insert into request_log (user_id, action, minute)
      values (p_user, p_action || ':' || s, p_minute);
      return true;                    -- claimed slot s
    exception when unique_violation then
      null;                           -- taken; try the next, exactly as today
    end;
  end loop;
  return false;
end;
$$;

revoke all on function claim_minute_slot(uuid, text, timestamptz, int) from public;
grant execute on function claim_minute_slot(uuid, text, timestamptz, int) to service_role;
```

```ts
async function underRateLimitN(supa: any, userId: string, action: string, n: number): Promise<boolean> {
  const minute = new Date(Math.floor(Date.now() / 60000) * 60000).toISOString();
  const { data, error } = await supa.rpc("claim_minute_slot",
    { p_user: userId, p_action: action, p_minute: minute, p_limit: n });
  if (error) {
    console.error("[video-worker-proxy] rate limit check failed:", error.message);
    return true; // fail OPEN — unchanged, deliberate (see underRateLimit)
  }
  return data === true;
}
```

Row shape in `request_log` is unchanged (`action = "status:3"` etc.), so the PK
`(user_id, action, minute)` still does the work and `prune_request_log()` still collects
it. `underRateLimit()` — the 1/min single-slot version used by five other functions —
must be **left exactly as it is**; only the N-slot wrapper changes.

**Security check:** No RLS policy, no column list, no ownership filter, no scoped read.
`request_log` has RLS on with no policies, so this must be `SECURITY DEFINER` with a
pinned `search_path` (matching migration `20260728164500`) and revoked from
`anon`/`authenticated` — only the service role calls it, same posture as the credit RPCs
under `20260803050000`. **The fail-OPEN behaviour on RPC error is preserved verbatim** and
must not be "improved": an RPC error returns `true`, exactly as the current logging-outage
path does.

**Confidence:** CONFIRMED — the loop, the restart-at-zero, and both call sites are in the
code as read.

---

## MEDIUM: `prune-video-inputs` lists one Storage prefix per user folder — 1 + N round trips per daily run, N = every user who has ever put anything in `job-files`, whether or not they have a video to prune

**File:** `supabase/functions/prune-video-inputs/index.ts:96-141` (the nested listing),
`:111-114` (the inner `list` per user)

**Cost:** The outer loop pages the bucket root at 100 (`:97-99`) — root entries are user-id
folders. For **every** folder it then pages `{userId}/video-input` (`:112-114`). So the
sweep is `ceil(U/100) + U` Storage list round trips, where U = distinct user folders in
`job-files`, and it pays a full round trip for each of the users who have **no**
`video-input` prefix at all (every user who only ever received a deliverable) and for
every user whose videos are all newer than the 24 h cutoff. The age filter is applied
client-side at `:127-128`, after the metadata has already crossed the wire.

It does **not** re-list per item — the `f.metadata.size` used at `:135` comes from the
same listing — so this is O(users), not O(objects). Today, pre-launch, U is in the tens:
~30 extra round trips once a day, worth nothing. The finding is the scaling shape, and it
has a cliff rather than a slope: at U ≈ 10,000 the sweep is 10,100 sequential Storage
round trips in a single invocation, which will exceed the edge function's wall clock and
the sweep will **stop completing** — silently, since the summary log is only written at
`:177` after the loops finish. The failure mode of not pruning is the one the header
comment names: a full bucket does not degrade, it fails every subsequent upload.

**Fix:** one query instead of 1+N, with the age filter server-side, via a `SECURITY
DEFINER` reader over `storage.objects` (the Storage HTTP `list` API is single-level and
has no recursive form, so there is no client-only fix):

```sql
create or replace function list_stale_video_inputs(p_cutoff timestamptz)
returns table (key text, bytes bigint)
language sql security definer set search_path = public, storage, pg_temp as $$
  select o.name, coalesce((o.metadata->>'size')::bigint, 0)
    from storage.objects o
   where o.bucket_id = 'job-files'
     and o.name like '%/video-input/%'
     and o.created_at < p_cutoff
$$;

revoke all on function list_stale_video_inputs(timestamptz) from public;
grant execute on function list_stale_video_inputs(timestamptz) to service_role;
```

```ts
const { data: rows, error } = await supa.rpc("list_stale_video_inputs",
  { p_cutoff: new Date(cutoff).toISOString() });
if (error) { /* existing 500 branch, unchanged */ }
for (const r of rows ?? []) {
  scanned++;
  if (!isDeletableVideo(r.key)) { console.error(`[prune-video-inputs] refusing non-video key: ${r.key}`); kept++; continue; }
  doomed.push(r.key); bytes += r.bytes;
}
```

Note what must **not** change: `isDeletableVideo()` at `:67-72` still runs on every key
immediately before `remove()`, and `remove()`'s **returned row count** is still what
increments `removed` (`:158`) rather than the absence of an error — that check at
`:160-164` is the standing lesson and stays. The `like '%/video-input/%'` prefilter is a
convenience, not the control; the three-segment test is the control.

**Requires Wave 3 sign-off:** it adds a `SECURITY DEFINER` function that reads
`storage.objects`, which is a new privileged surface. If that is not wanted, the
lower-value alternative is to keep the nested listing and cap it (`?after=<userId>`
cursor + a per-invocation budget, cron every hour instead of daily) so it degrades to
"slower" rather than "never finishes".

**Security check:** Touches a column list and adds a privileged read. The function returns
**only** `storage.objects.name` and the size — never `owner`, `bucket_id`, or the object
body — and it is `revoke`d from `anon` and `authenticated` so only the service-role cron
caller can invoke it, matching `20260803050000`'s posture for the credit RPCs. It reads
objects rather than deleting them; the deletion authority is unchanged and still gated by
`isDeletableVideo()` per key. No RLS policy is widened — `storage.objects` RLS is bypassed
by the service role today anyway, so the function grants the caller nothing new; it
narrows what crosses the wire.

**Confidence:** CONFIRMED for the 1+N shape and the client-side age filter.

---

## LOW: `mark-shipped` reads `job_shipments` and then writes the same row — one conditional `UPDATE … RETURNING` does both

**File:** `supabase/functions/mark-shipped/index.ts:129-152`

**Cost:** 1 of the 6 sequential round trips in this handler (`getUser`, rate-limit insert,
`jobs` read, `job_shipments` read, `job_shipments` write, `jobs` write, `getUserById`).
`job_shipments.job_id` is the PK (migration 024), so the read is an index lookup —
~15-25 ms saved on an endpoint a maker hits once per commission. Not worth shipping on
its own; worth folding in if anything else in this file is being touched.

**Fix:** the existence probe and the write are the same predicate. Merge, and read the
effect:

```ts
const { data: shipped, error: shipErr } = await supa
  .from("job_shipments")
  .update({
    carrier, tracking_number: trackingNumber,
    shipped_at: new Date().toISOString(), updated_at: new Date().toISOString(),
  })
  .eq("job_id", jobId)
  .select("job_id");

if (shipErr) {
  console.error("[mark-shipped] Failed to record tracking:", shipErr.message);
  return json({ error: "Could not save tracking" }, 500);
}
// Zero rows means no address row exists — the digital-commission case. Same 409
// the separate probe returned, and nothing was written to get here.
if (!shipped?.length) {
  return json({ error: "This commission has no shipping address — mark it delivered instead" }, 409);
}
```

Behaviour is identical: no row → nothing written, same 409, same message. The
`.select()` is load-bearing and the zero-row branch is not collapsed into the error
branch — same shape as `:161-178` immediately below it.

**Security check:** No RLS policy, no column list widened (`select("job_id")` returns
strictly less than the probe's row), no ownership filter removed. The authorisation
decision is unchanged and still upstream at `:115-124` — `accepted_maker_id === user.id`,
`paid_at` set, `status === 'in_progress'` — and `job_shipments` still has no client
UPDATE policy, so the maker holds no write privilege on the table either way.

**Confidence:** CONFIRMED.

---

## LOW: `stripe-webhook` reads the same `jobs` row twice per commission payment while test mode is on

**File:** `supabase/functions/stripe-webhook/index.ts:106-110` and `:320`

**Cost:** `testModeAllowedFor()` resolves the job's owner with
`from("jobs").select("owner_id").eq("id", md.jobId).single()` and builds its own Supabase
client to do it; `:320` then re-reads the same row for `title, file_url, owner_id`. One
extra round trip plus one extra client construction per commission payment. Reached only
when `!event.livemode` (`:247`) — which is the deployed state today, deliberately
(pre-launch), so it is a live path, but at a handful of payments a day it is ~20 ms of
nothing. Included for completeness, not for action.

**Fix:** if this file is being edited anyway, hoist the `bid`+`job` `Promise.all` at
`:318-321` above the livemode gate and pass the already-fetched `job.owner_id` into
`testModeAllowedFor(session, job?.owner_id)`, keeping the `md.userId` branch for credit
sessions. Not worth a standalone change: the two reads are in different functions with
different early-return conditions, and merging them moves a read in front of a gate for a
~20 ms win.

**Security check:** No data-access change if fixed as described — same table, same
`.eq("id", md.jobId)` scope, and the merged column list is the superset that `:320`
already requests under the service role. It must **not** turn into passing `session
.metadata.userId` through unvalidated: the whole point of `:104-110` is that the account is
resolved from `jobs.owner_id` server-side, and `:244-246` explains why
`customer_details.email` is not proof of identity. The `:478-485` path confinement check
is untouched.

**Confidence:** CONFIRMED.

---

## LOW: the `start` path counts `video_jobs` twice over the same 24 h window, and neither count has an index on `created_at`

**File:** `supabase/functions/video-worker-proxy/index.ts:74-93` (`underDailyCap`) and
`:113-130` (`underUserDailyCap`), called back to back at `:201` and `:206`

**Cost:** Two `count: "exact", head: true` requests over the same rowset.
`underUserDailyCap` can use `idx_video_jobs_user_id` (migration 005) and then filters on
`created_at`; `underDailyCap` has no usable index — the only indexes on `video_jobs` are
`(user_id)` and `(status)`, and there is **no** `created_at` index anywhere in this repo
except `jobs(created_at DESC)` — so it is a full scan of the table's entire lifetime,
counting exactly.

Honest scale: today the table has tens of rows and this is unmeasurable. At the 200/day
platform cap it is ≤73k rows/year, i.e. a ~10-30 ms exact count, twice, on a path that
runs at most 200×/day and precedes a 37-minute GPU job. **This does not matter now and
may never matter.** It is listed because it sits on the money path and the fix is one
index.

**Fix:** the index is the whole of the worthwhile part:

```sql
create index if not exists idx_video_jobs_created_at on video_jobs(created_at desc);
```

Merging the two counts into one RPC (`count(*)` plus
`count(*) filter (where user_id = p_user)` over one scan) would halve the round trips, but
it changes which 4xx/5xx message a DB error produces — today an error in `underDailyCap`
yields 503 "paused" and an error in `underUserDailyCap` yields 429 "daily limit" — so it
is not behaviour-preserving as a drop-in and is not worth the ambiguity for ~20 ms.
**Do not merge them.** Add the index; leave the two functions alone.

**Security check:** No data-access change. An index changes no policy, no column list, and
no filter. Critically, **both functions must keep failing CLOSED** (`return false` on
`error`, `:80-86` and `:120-123`) — that is deliberate and an index touches it not at all.

**Confidence:** CONFIRMED (index absence verified across all migration files, loose and
directory).

---

## Examined and not findings

Recording these so Wave 3 does not re-derive them.

- **No `select("*")` in any of the nine functions.** All 20 reads name columns; every
  named column is consumed. `mark-shipped:109` selects `id` and never reads it — one
  `text` value, not worth a redeploy.
- **The poller's per-tick work is already minimal and cannot be made conditional.** Per
  tick: 1 batched select for all running jobs; per still-running job, 1 `UPDATE`. The
  `UPDATE` at `:285-290` looks skippable when `pct`/`stage` are unchanged, and it is
  **not**: `updated_at` is the liveness clock that `giveUpIfStale()` at `:227` measures,
  and the comment at `:221-224` states it is advanced *only* by a status the worker
  actually answered. Skipping it when nothing changed would make a healthy job that
  plateaus at one `pct` look stale after 3 h and refund it. Leave it unconditional.
- **`giveUpIfStale()` reads no extra row** — it uses `job.updated_at` from the batched
  select. `getUserById` inside it (`:235`) is on the terminal path only, once per job.
- **`stripe-webhook:318-321` already parallelises** the `bids` and `jobs` reads.
  `notify-bid-accepted:98` → `:141` is sequential, but the `bids` read is deliberately
  behind the ownership + `accepted_bid_id` gate at `:109-139`; parallelising it to save
  ~20 ms on a fire-and-forget call would issue a read for callers who are about to get 403
  or 409. Left alone.
- **No read whose result is discarded, and no read in front of an early return that makes
  it moot**, other than the test-mode duplicate above. `create-checkout-session:115`
  fetches `paid_at`/`stripe_session_id` up front and both are used by the guards at `:134`
  and `:169`.
- **The RPC/plain-query split is correct in all four cases.** `consume_generation_credit`,
  `refund_generation_credit`, `grant_generation_credits` and `revoke_generation_credits`
  each need multi-statement atomicity (balance + ledger row in one transaction) and each
  is revoked from `anon`/`authenticated` by `20260803050000`; none should become a plain
  query and none should be called from the client. Conversely no plain query in these
  functions is doing work that wants an RPC — the one exception is
  `underRateLimitN`, which is finding 2.
- **The credit RPCs' own lookups are indexed.** `refund_generation_credit`'s two
  `exists` probes hit the partial unique index `uq_credit_ledger_per_job(video_job_id,
  reason)`; its 24 h cap count uses `idx_credit_ledger_user(user_id, created_at desc)`
  with a `reason` filter; `revoke_generation_credits`' lookup matches the partial index
  `uq_credit_ledger_purchase(stripe_session_id) where reason = 'purchase'`, and the query
  predicate implies the index predicate so the planner can use it.
- **The poller's tick select is index-covered** by `idx_video_jobs_status`.
- **`stripe-webhook:392-404` and `:436-446` and `mark-shipped:161-178` are already the
  single-conditional-write pattern** with the zero-row branch handled explicitly. Nothing
  to merge; do not "simplify" the zero-row branches away.
- `stripe-webhook:338-346` (the `owner_id + "/"` prefix + `..`-segment path confinement)
  and `underRateLimit`/`underDailyCap`'s opposite failure modes were read and deliberately
  left untouched by every proposal above.
- `prune-video-inputs` does **not** re-list per item, and both its loops terminate
  correctly (`length < PAGE` break plus an empty-page break).
