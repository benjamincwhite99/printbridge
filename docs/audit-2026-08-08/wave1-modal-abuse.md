# Wave 1 — GPU cost abuse (video-worker-proxy, poller, credits, Modal worker)

Scope as assigned, plus the coordinator's scope extension to
`/Users/benjaminwhite/Documents/Codex/2026-06-12/omegaworker-v05`.
Read-only throughout; no network, no SQL, no writes.

Findings: 1 CRITICAL, 2 HIGH, 3 MEDIUM, 2 LOW.
A "Checked and NOT a finding" section at the end records the four hypotheses in the
task prompt that I traced and cleared, with the evidence — including the one the
whole audit was framed around (client-controlled cost knobs), which does not exist.

---

## CRITICAL: A refunded credit is recycled forever, so ~$40 of credits buys unlimited GPU burn — up to the full 200-run/day cap ($240/day) indefinitely

**File:** `supabase/functions/video-job-poller/index.ts:348-368` (refund on `failed`)
· `~/Documents/Codex/2026-06-12/omegaworker-v05/modal_web.py:255-268` (quality rejection is reported as `failed`)
· `~/Documents/Codex/2026-06-12/omegaworker-v05/src/omegaworker/quality.py:67,185` (`min_score_deliver: 40`)

**Attack:** The attacker is any signed-in customer who buys credits once.

1. Buy 5 credits — $40, one time. (`create-credit-checkout` → Stripe → `grant_generation_credits`.)
2. Start 5 reconstructions, one per minute (`underRateLimit` allows 1 `start`/min/user).
   `consume_generation_credit` debits all 5; balance goes to 0.
3. Feed each an input that reliably reconstructs *badly but not fatally* — a slow orbit
   of a dark, glossy, or textureless subject. This is deliberately not an input that
   fails early: early failures (`video has N frames; 48 required` in `video.py:22`,
   `implausible BiRefNet mask area` in `video.py:75`, `outlier rejection left fewer
   than 12 usable frames` in `video.py:107`) are cheap. The attacker wants the run to
   go the whole way.
4. Each run therefore executes the entire graph: `dense_generate` on an A100-80GB
   (`modal_omegaworker.py:666-688`, ~19 min of A100 at ~$1.09), then
   `watertight_dense`, then `publish_run`. Total ~37 min, ~$1.20 of real money, all of
   it spent before anything grades the result.
5. `publish_run` returns the verdict. Score < 40 → `verdict["passed"]` is false →
   `modal_web.py:255-268` writes `{"status": "failed", ...}`. That is the *documented,
   deliberate* encoding — `docs/worker-contract.md:81` says so explicitly.
6. `video-job-poller/index.ts:348` sees `status === "failed"`, and line 362 calls
   `refundCredit(...)`. The credit comes back.
7. Balance is 5 again. Go to step 2.

The credits are never actually consumed. The loop is bounded only by
`DAILY_JOB_CAP = 200` (`video-worker-proxy/index.ts:71`) and by 1 start/min/account —
5 in-flight runs per ~37-minute cycle is ~195 runs/day from a single account, i.e.
the attacker alone can saturate the platform cap every single day, forever, having
paid $40 once and still holding the $40 of credits.

Nothing counts failures per user. There is no consecutive-failure brake, no
refund-rate limit, and no per-user daily run cap anywhere in the proxy, the poller,
or the migrations.

**Impact:**
- **$240/day of unrecoverable Modal GPU spend** for a one-time $40 that is never spent.
  $7,200/month. The attacker's marginal cost per $1.20 burned is $0.
- **Total denial of the paid product.** Once the 200 rows are in `video_jobs`,
  `underDailyCap()` returns false and every paying customer gets
  `503 "Reconstructions are paused right now"` (`index.ts:152-154`) for the rest of the
  24h window. The attacker fills the cap in ~200 minutes.
- This is also the **honest-customer exposure**, not only the malicious one: any user
  with a genuinely hard subject re-tries for free, forever, and each retry costs $1.20.
  The economics of the product are inverted for exactly the users who retry most.

**Fix:** Separate "the run never happened / infrastructure failed" from "the run
completed and the output was not good enough". Only the first is a free automatic
refund; the second already consumed the money.

In the worker, stop overloading `failed`:

```python
# modal_web.py:255 — quality rejection gets its own terminal status
if not verdict["passed"]:
    _write_status(run_id, {
        "status": "rejected",          # was "failed"
        "stage": "publish", "pct": 100,
        "score": verdict["score"], "badge": verdict["badge"],
        "error": {"user_message": "…"},
    })
```

In the poller, refund `failed`/`stalled`/`delivery_failed` as today, and handle
`rejected` without an automatic refund — mark the row, email the customer, and put it
in a support queue. (`video_jobs.status` CHECK in `supabase-migration-005.sql:15` needs
`'rejected'` added.)

Then add the brake that is missing regardless of how the above is resolved — a per-user
cap on *started* runs, not just on requests per minute. In `video-worker-proxy`,
immediately after `underDailyCap`:

```ts
const DAILY_USER_JOB_CAP = 6;
async function underUserDailyCap(supa: any, userId: string): Promise<boolean> {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const { count, error } = await supa.from("video_jobs")
    .select("id", { count: "exact", head: true })
    .eq("user_id", userId).gte("created_at", since);
  if (error) return false;                       // fail closed, same as underDailyCap
  return (count ?? 0) < DAILY_USER_JOB_CAP;
}
```

and a refund-rate brake in SQL, so it holds even if an edge function is bypassed:

```sql
-- refuse an automatic refund to an account that has had N refunds in 24h
create or replace function refund_generation_credit(p_user_id uuid, p_video_job_id text)
returns int language plpgsql security definer set search_path = public, pg_temp as $$
declare v_recent int;
begin
  select count(*) into v_recent from credit_ledger
   where user_id = p_user_id and reason = 'refund_failed_run'
     and created_at > now() - interval '24 hours';
  if v_recent >= 5 then
    raise warning 'refund cap reached for %', p_user_id;   -- surfaces to support
    return null;
  end if;
  -- … existing body …
end; $$;
```

**Confidence:** CONFIRMED. Every hop is in the code: the quality gate's threshold, the
worker writing `failed`, the poller's `failed` branch calling `refundCredit`, the
idempotency index that makes it survive re-runs, and the absence of any per-user
counter in either function or in any migration.

---

## HIGH: `status` and `file` have no rate limit at all, are unused by the site, and `file` is an unmetered 95 MiB egress pipe that can be used to starve the poller into refunding every legitimate run in flight

**File:** `supabase/functions/video-worker-proxy/index.ts:161-179`
(the `status` and `file` branches — neither calls `underRateLimit`, unlike `upload`
at :140 and `start` at :147)

**Attack:** The attacker is any signed-in customer who has completed one reconstruction
(so `ownsJob` passes for a job id they own).

```
GET /functions/v1/video-worker-proxy?action=file&job=<their own run>&path=exports/model.stl
Authorization: Bearer <their own JWT>
```

No limiter is consulted. Loop it with 200 parallel connections.

Two effects, both money:

1. **Egress.** Each response is the ~95 MiB STL (`video-job-poller/index.ts:290-292`
   records the delivered run at 100,000,084 bytes), streamed Modal → edge function →
   attacker (`index.ts:315` returns `workerResp.body` directly). Supabase bills egress
   at roughly $0.09/GB. A single attacker on a 1 Gbps line moves ~10 TB/day ≈
   **$900/day of Supabase egress**, from one account, with no limiter to trip.

2. **Poller starvation → mass refunds of runs the owner already paid for.** The worker's
   front door is `max_containers=4` with `@modal.concurrent(max_inputs=20)`
   (`modal_web.py:342-345`) — 80 concurrent slots total, each `file` request holding a
   `FileResponse` open for the length of a 95 MiB stream. Saturating that makes
   `video-job-poller`'s own `GET /api/jobs/{id}` queue or return non-2xx. The poller
   treats that as `!statusResp.ok` (`video-job-poller/index.ts:257`) → `giveUpIfStale`.
   After `STALE_AFTER_MS = 3h` (:17) of denial, **every job still `running` is marked
   `stalled` and its credit refunded** (:213-218). The owner has burned the full A100
   cost of each of those runs and hands the money back.
   `action=status` is equally unlimited and is even cheaper ammunition — every call
   forces `_refresh_runs_volume()` → `runs_volume.reload()` (`modal_web.py:139-152`).

3. Secondary: while the worker is queued, `video-worker-proxy`'s `fetch` at :254 has
   **no timeout of any kind**. A `start` that lands during the squeeze sits in that
   fetch until the Supabase edge-function wall clock kills the isolate — *after* the
   credit was debited at :215 and *after* Modal accepted the spawn. No refund runs
   (the isolate is dead), no `video_jobs` row is inserted, so the run is an untracked
   orphan: customer charged $8, GPU burning $1.20, no delivery, no email, no refund.

**Impact:** Up to ~$900/day of Supabase egress from one free account, plus $1.20 ×
every concurrent legitimate run converted into a refund, plus paying customers silently
charged for orphaned runs.

**Fix:** These two actions are **dead code from the product's point of view** — I grepped
the whole of `site/`: `videoProxyFetch` is called exactly twice, `{action:"upload"}` at
`site/app.js:566` and `{action:"start"}` at `site/app.js:577`. Nothing ever asks the
proxy for `status` or `file`; progress comes from the `video_jobs` table
(`db.getVideoJob`) and deliverables come from Supabase Storage signed URLs
(`site/app.js` `currentStlUrl = await window.db.signedUrl(job.stl_path)`). Delete both
branches:

```ts
    case "status":
    case "file":
      // Removed 2026-08-08. The browser reads progress from video_jobs and
      // deliverables from Storage; only video-job-poller talks to these worker
      // routes, and it holds X-Worker-Key directly. Unlimited and unmetered here.
      return jsonError(400, "Unknown action");
```

If they must stay, gate both on `underRateLimit` and cap `file` per user per day —
1/min is not enough for a 95 MiB body (1,440 × 95 MiB = 133 GiB/day/account).

**Confidence:** CONFIRMED. The missing limiter calls, the `max_containers=4` /
`max_inputs=20` ceiling, the 3-hour stale-and-refund path, the missing fetch timeout,
and the two-call grep of `site/` are all read directly from the source.

---

## HIGH: A client-chosen `tier` string containing ` ` makes the `video_jobs` INSERT fail after the run has started, so the run is invisible to the 200/day platform cap — the cap can be disarmed at will

**File:** `supabase/functions/video-worker-proxy/index.ts:200` (`startTier = String(parsed.tier)`),
:300-309 (the insert and the ORPHANED RUN branch), :74-93 (`underDailyCap` counts `video_jobs` rows)

**Attack:** The attacker is any signed-in customer with a credit.

```http
POST /functions/v1/video-worker-proxy?action=start
Authorization: Bearer <their JWT>
Content-Type: application/json

{"input_path":"https://…/signed-video-url","tier":"print ","surface":"auto"}
```

Trace:

- :199-200 `parsed.tier` is truthy, so `startTier` becomes a JS string containing a NUL.
  Nothing validates it against an allowlist — `video_jobs.tier` is `TEXT NOT NULL` with
  no CHECK (`supabase-migration-005.sql:13`).
- :215 the credit is debited. :254 the worker is called. The worker ignores `tier`
  entirely (see the negative finding below) and spawns the A100 job. **$1.20 committed.**
- :300-302 `supa.from("video_jobs").insert({ id, user_id, tier: startTier, status:"running" })`.
  supabase-js serialises the NUL as ` `; PostgREST hands it to Postgres, which
  refuses (`22P05 unsupported Unicode escape sequence` — Postgres `text` cannot hold a
  NUL byte). The insert fails. A lone surrogate (`"tier":"\ud800"`) is a second,
  independent trigger for the same rejection.
- :303-309 the ORPHANED RUN branch logs and returns 200 to the client. **No row exists.**

Consequences, in order of importance:

1. **`underDailyCap()` counts rows in `video_jobs` (:76-79). An orphaned run has no row,
   so it is never counted, forever.** The 200/day platform brake — the control whose own
   comment (:60-71) says it exists precisely for the case where "a bug in the webhook
   branch, a Stripe test key left live, a promo that grants instead of charges" makes the
   credit gate stop being a gate — can be switched off per-request by the client. If the
   credit gate ever does fail, the backstop is already disarmed by anyone who knows this.
2. The poller never sees the job: no status tracking, no email, no refund on failure.
3. The `run_id` is consumed on the Modal volume and only `prune_runs` will ever clear it.

The attacker does pay a credit for each such run (no refund is possible without a row),
so this is not free GPU on its own. It is the removal of the last-line spend brake, and
it composes with any credit-granting weakness the purchase-side agent finds.

**Fix:** Validate `tier` against a fixed set before it can reach the insert, and make the
orphan branch self-healing rather than a log line.

```ts
// index.ts:200 — a label, not a passthrough
const TIERS = new Set(["preview", "print"]);
if (parsed?.tier && TIERS.has(String(parsed.tier))) startTier = String(parsed.tier);
// else: startTier stays "preview"
```

and, because "the insert failed" must never mean "the run is uncounted":

```ts
if (insertErr) {
  const { error: retryErr } = await supa.from("video_jobs")
    .insert({ id: jobId, user_id: user.id, tier: "preview", status: "running" });
  if (retryErr) {
    console.error(`[video-worker-proxy] ORPHANED RUN ${jobId} …`);
    // Countable even when untrackable: the cap must not be evadable by
    // making this insert fail.
    await supa.from("request_log").insert({
      user_id: user.id, action: "orphan_run", minute: new Date().toISOString(),
    });
  }
}
```

Better still, make `underDailyCap` count something the client cannot suppress — the
`credit_ledger` `consume` rows, which are written inside `consume_generation_credit`
before the worker is ever called and cannot be blocked by client input:

```ts
const { count } = await supa.from("credit_ledger")
  .select("id", { count: "exact", head: true })
  .eq("reason", "consume").gte("created_at", since);
```

Add a CHECK as defence in depth: `ALTER TABLE video_jobs ADD CONSTRAINT video_jobs_tier_ck
CHECK (tier IN ('preview','print'));` — note this makes a bad tier fail *earlier*, so it
must land together with the allowlist above, not before it.

**Confidence:** CONFIRMED for the code path (unvalidated client string → insert →
cap counts rows → orphan is uncounted). PLAUSIBLE for the exact Postgres error code,
which I could not run against the live DB per the briefing; the NUL-in-`text` rejection
is standard Postgres behaviour and the lone-surrogate case is a second trigger, so the
finding does not rest on one of them.

---

## MEDIUM: Blind SSRF — the worker performs a GET on any https URL the client puts in the `start` body, and `urllib` follows the redirect to `http://169.254.169.254/` or `http://localhost:PORT/`

**File:** `~/Documents/Codex/2026-06-12/omegaworker-v05/modal_web.py:390-394` (`https_url`),
:222-226 (the fetch) · `supabase/functions/video-worker-proxy/index.ts:230`
(`body = JSON.stringify({ ...parsed, run_id: runId })` — the client's object is forwarded whole)

**Attack:** Any signed-in customer with a credit. Skip `action=upload` entirely — the
proxy does not check that `input_path` came from an `upload` response, does not check it
belongs to the caller, and does not check its origin.

```http
POST /functions/v1/video-worker-proxy?action=start
{"input_path":"https://attacker.example/redir"}
```

`https_url` (`modal_web.py:390-394`) is the *entire* validation:

```python
value = payload.get(field)
if not isinstance(value, str) or not value.startswith("https://"):
    raise HTTPException(status_code=400, detail=f"{field} must be https")
```

No host allowlist, no Supabase Storage origin check, no DNS/IP filtering. The fetch is
`urllib.request.urlopen(Request(video_url, method="GET"), timeout=300)` at :222.
`urllib`'s default opener installs `HTTPRedirectHandler`, which follows 301/302/303/307
to any location whose scheme is `http`, `https` or `ftp` — so the `https://` prefix check
is bypassed in one hop. `https://attacker.example/redir` → `302 Location:
http://169.254.169.254/latest/meta-data/` (or `http://localhost:<port>/`, or an
RFC1918 address) is fetched from inside the Modal container.

It is **blind**: the bytes are read into `video_bytes` and handed to the reconstruction
pipeline, which cannot decode them, so the run fails and the customer is told
"We could not download your video" — there is no response body, header, or status
returned to the attacker. GET only; no attacker control over method or headers.

**Impact:** Reachability probing of the container's network neighbourhood, and a fetch
against internal endpoints from Modal-attributed source IPs. No confirmed exfiltration
channel. Modal's gVisor sandboxes generally do not expose EC2/GCP metadata, which is why
this is MEDIUM and not HIGH — but that is a property of the platform, not of this code,
and it would change silently if the worker ever moved.

**Fix:** Pin the origin. The only legitimate value is a Supabase Storage signed URL for
the calling user's own object, and the proxy already knows both.

In `video-worker-proxy/index.ts`, before line 230:

```ts
const SUPA_HOST = new URL(Deno.env.get("SUPABASE_URL") ?? "https://x.invalid").host;
let inputUrl: URL;
try { inputUrl = new URL(String(parsed.input_path ?? "")); }
catch { await refundStart("bad input_path"); return jsonError(400, "Invalid input_path"); }
if (inputUrl.protocol !== "https:" || inputUrl.host !== SUPA_HOST ||
    !inputUrl.pathname.startsWith(`/storage/v1/object/sign/job-files/${user.id}/video-input/`)) {
  await refundStart("bad input_path");
  return jsonError(400, "Invalid input_path");
}
body = JSON.stringify({ input_path: inputUrl.toString(), tier: startTier, run_id: runId });
```

Note the last line: send an **explicit allowlist of fields**, not `{...parsed}`. That
closes this class of finding rather than this instance of it.

And in the worker, refuse redirects and non-public destinations:

```python
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):  # noqa: D102
        raise urllib.error.HTTPError(args[0].full_url, 403, "redirects refused", {}, None)
opener = urllib.request.build_opener(NoRedirect)
with opener.open(request, timeout=FETCH_TIMEOUT_SECONDS) as response:
    ...
```

**Confidence:** CONFIRMED for "arbitrary https URL is fetched with no origin check"
(traced end to end from `site/app.js:577` → `index.ts:230` → `modal_web.py:394` →
`modal_web.py:222`). PLAUSIBLE for the redirect-to-`http://` bypass, which follows from
`urllib`'s documented default handler but was not executed here.

---

## MEDIUM: `MAX_VIDEO_BYTES` can never fire — the container OOMs at 512 MiB while trying to buffer the 500 MiB it is about to measure

**File:** `~/Documents/Codex/2026-06-12/omegaworker-v05/modal_web.py:97` (`MAX_VIDEO_BYTES = 500 * 2**20`),
:169 (`cpu=0.125, memory=512`), :226 (`response.read(MAX_VIDEO_BYTES + 1)`), :230 (the check)

**Attack:** Any customer with a credit sets `input_path` to a large object — trivially,
one they uploaded themselves, or any large public https file (the origin is unchecked, see
above).

`run_dense_web` is declared with `memory=512` (MiB). Line 226 asks Python to materialise a
single `bytes` object of up to `500 MiB + 1` inside it. The interpreter, the Modal client
and the heartbeat thread are already resident, so the allocation is OOM-killed somewhere
around 460–490 MiB — **before line 230 ever evaluates**. The "That video is larger than the
500 MB limit." message on line 231 is unreachable code, and the size guard the comment on
line 97 describes as "matches the job-files bucket's own limit" does not exist at runtime.

The OOM kills the orchestrator container without writing a terminal status, so the run
would read `running` forever; it is caught only by `modal_web.py:452-460`, where the
`status` route asks Modal what happened to the `FunctionCall` and synthesises a `failed`.
The poller then refunds.

**Impact:** Small directly (~$0.01 of orchestrator container per attempt, and the credit is
refunded so the attacker loses nothing either). The finding is that a stated safety limit
is dead code — the failure mode is an OOM kill rather than a clean 400, and the same
allocation shape is what an attacker would reach for to make the orchestrator unreliable.
It also means a legitimate customer with a 300 MB video gets an unexplained crash rather
than "your video is too large".

**Fix:** Stream to disk with a running total instead of buffering, and stop at the limit:

```python
video_path = pathlib.Path("/tmp/input.bin")
total = 0
with urllib.request.urlopen(request, timeout=FETCH_TIMEOUT_SECONDS) as response, \
     video_path.open("wb") as handle:
    while chunk := response.read(4 * 2**20):
        total += len(chunk)
        if total > MAX_VIDEO_BYTES:
            return fail("That video is larger than the 500 MB limit.", "generate")
        handle.write(chunk)
```

`dense_generate` already takes bytes, so either raise `memory=` above the cap
(1024 at minimum) or pass the path and let the GPU container — which has 64 GiB — do the
read. Raising `memory` alone is the one-line version; streaming is the correct one.

**Confidence:** CONFIRMED (arithmetic on two declared constants in the same file).

---

## MEDIUM: The worker spawns the GPU job before the response can still fail, so a 500 or a dropped connection refunds a credit for a run that is already burning an A100

**File:** `~/Documents/Codex/2026-06-12/omegaworker-v05/modal_web.py:431-435`
· `supabase/functions/video-worker-proxy/index.ts:261-265` and :285-290

**Attack:** Not reliably attacker-driven; it is a race the infrastructure will produce on
its own, and one an attacker can make far more likely by loading the worker (see the HIGH
above).

`modal_web.py:431` calls `run_dense_web.spawn(...)` — irreversible, the A100 graph is now
queued. Two more statements follow before the response is returned: `job_calls[run_id] =
call.object_id` (:432, a Modal `Dict` write) and `_write_status(...)` (:433, which does a
`runs_volume.commit()`). Either can raise; FastAPI turns that into a 500.

On the proxy side:
- a 500 hits `if (!workerResp.ok || !jobId)` at `index.ts:285` → `refundStart(...)` → the
  credit is returned while the run proceeds to completion;
- a connection failure after Modal accepted the request hits the `catch` at :261 →
  `refundStart("worker unreachable")` → same outcome.

The refund is correct-looking in both branches because the proxy's only evidence is the
response. The run has no such dependency.

**Impact:** ~$1.20 of GPU per occurrence with the money returned; and because the
`video_jobs` row is never inserted on either branch, the run is also uncounted by
`underDailyCap` and untracked by the poller — the same orphan state as the HIGH above,
reached without any client trickery.

**Fix:** Make the spawn the last thing that can happen, so nothing between it and the
response can fail:

```python
# modal_web.py:431 — reserve the id and publish "running" BEFORE spawning
_write_status(run_id, {"status": "running", "stage": "generate", "pct": 0,
                       "stage_label": "Starting"})
call = run_dense_web.spawn(run_id, input_path, "input.mp4")
job_calls[run_id] = call.object_id
return {"id": run_id}
```

(the 409 duplicate check at :425 already reads that status file, so writing it first also
closes a small double-start window). On the proxy side, give the fetch an explicit
`AbortSignal.timeout(30_000)` and treat a timeout as *unknown*, not as *did not start* —
log it for reconciliation rather than refunding blind.

**Confidence:** CONFIRMED as a code ordering defect. PLAUSIBLE as an exploited path —
I have no way to force the 500 deterministically from the client.

---

## LOW: The per-minute limiter is a wall-clock bucket, so two starts land 20 ms apart across a minute boundary

**File:** `supabase/functions/video-worker-proxy/index.ts:99`

`const minute = new Date(Math.floor(Date.now() / 60000) * 60000)` is a fixed bucket, not a
sliding window. A client firing at `T+59.990s` and `T+60.010s` gets two distinct keys and
two `start`s inside 20 ms. Sustained rate is still 1/min; peak is 2 per 20 ms. It halves
the time to fill the daily cap in a burst and doubles the concurrency of the TOCTOU window
below. Not worth a rewrite on its own; noted because the CRITICAL above is bounded by this
limiter and its true ceiling is 2×, not 1×.

**Fix:** if it is ever worth tightening, key the row on `date_trunc` server-side (the SQL
`jobs_rate_limit()` trigger in `20260727070000_jobs_rate_limit.sql:83` already does exactly
that) rather than on a client-side clock, or move to a sliding window keyed on
`created_at > now() - interval '1 minute'`.

**Confidence:** CONFIRMED.

---

## LOW: Two load-bearing comments describe a data flow that was replaced, and one of them is what makes the missing `status`/`file` limiters look intentional

**File:** `supabase/functions/video-worker-proxy/index.ts:137-139` · `docs/worker-contract.md:87-93`

`index.ts:137-139` says of `upload`:

> "Unmetered before this: the body streams straight through the tunnel to the GPU box, so
> any account could push unbounded video at it without ever reaching the `start` limiter
> below."

That has not been true since the Storage-signed-URL rewrite. `POST /api/upload`
(`modal_web.py:397-403`) reads a small JSON object, validates one string, and echoes it
back — **it fetches nothing and stores nothing**. The 1/min limiter on `upload` is
defending a threat that no longer exists, while the two branches immediately below it
(`status`, `file`) — which really are unmetered pipes, one of them carrying 95 MiB per call
— have no limiter at all. The stale comment is a large part of why that reads as deliberate.
This was also the framing of the task I was given, so the drift has already propagated
beyond the file.

Second drift: `docs/worker-contract.md:87` says `path` "must be one of exactly three names"
and lists `preview/model.glb`. Both allowlists have held two entries since 2026-08-04
(`video-worker-proxy/index.ts:36-39`, `src/omegaworker/web_contract.py:22`). The doc is the
stated source of truth for a three-way-pinned invariant.

**Fix:** rewrite the `upload` comment to describe the URL-registration route it now guards,
and correct the file count and list in `docs/worker-contract.md`.

**Confidence:** CONFIRMED.

---

## Checked and NOT a finding

Recorded because each of these was an explicit hypothesis in the task, and the negative
result changes where the remaining effort should go.

**1. `underRateLimit` is atomic under concurrency. Not exploitable.**
`request_log`'s primary key is `(user_id, action, minute)` (`supabase-migration-006a.sql:64-70`).
Each supabase-js `.insert()` is a separate PostgREST request in its own auto-committed
transaction. Postgres serialises concurrent inserts of an identical key on the unique
index: the second waits on the first's xid and then raises `23505`. Fifty simultaneous
edge-function invocations for the same `(user, action, minute)` produce exactly one success
and forty-nine `23505`s. The insert-as-the-check pattern is sound here.

**2. The fail-open in `underRateLimit` is not attacker-reachable.**
`index.ts:104` returns `true` on any non-`23505` error, but none of the three inserted
values is client-controlled: `user_id` comes from `supa.auth.getUser(token)`, `action` is a
string literal in the switch, and `minute` is computed. There is no value an attacker can
supply that makes the insert fail with something other than `23505`. Only a genuine
database outage opens it, and an attacker with the ability to take down Supabase Postgres
has better options. Table bloat cannot cause it either — `prune_request_log()`
(006a:77-85) runs daily at 04:17.

**3. `upload` cannot fill the worker's disk. The premise is stale.**
`POST /api/upload` (`modal_web.py:397-403`) is `return {"upload_id": uuid4().hex,
"input_path": https_url(payload, "source_url")}`. Nothing is fetched, nothing is written,
no volume is touched. One upload per minute of a 10 GB body costs the worker one JSON parse
in the `web` container (which would OOM on the parse long before anything reached disk).
The bytes go browser → Supabase Storage directly (`site/db.js:415-422`,
`uploadVideoInput`), and `prune-video-inputs` sweeps `{userId}/video-input/*` older than
24 h, scheduled daily at 03:41 (`20260804000000_prune_video_inputs_cron.sql:46-48`).
The prune function correctly reads `remove()`'s returned rows rather than assuming success
(`prune-video-inputs/index.ts:158`), and `isDeletableVideo` re-checks each key immediately
before deletion rather than trusting the listing (:67-72). This part is in good shape.

**4. There is NO cost-amplification parameter in the `start` body. This was the coordinator's
"finding of the whole audit" hypothesis and it is negative.**
`video-worker-proxy` forwards the client's whole object (`index.ts:230`), so the client can
set anything — but `POST /api/jobs` (`modal_web.py:409-435`) reads exactly two fields:

| field | read at | client-controllable? | effect |
|---|---|---|---|
| `input_path` | :410 | **yes**, only `https://` prefix checked | which URL is fetched (→ the SSRF finding) |
| `run_id` | :422 | **no** — the proxy's spread puts `run_id` last, overwriting any client value; the worker additionally pins it to `fc-[0-9a-f]{16,32}` and 409s on reuse | run directory name |
| `tier` | *never read* | irrelevant to the worker | only labels the `video_jobs` row (→ the NUL finding) |
| `surface` | *never read* | — | `app.js` sends it; `modal_web.py:388` notes nothing reads it |
| anything else | *never read* | — | FastAPI takes a plain `dict`; unknown keys are silently ignored |

Every cost knob is a hardcoded constant on the server side: frames are fixed at 48
(`src/omegaworker/video.py:14`, `count: int = 48`), the rewrap is
`watertight_dense.remote(run_id, "dense-proposal.ply", "dense", 0, 2_000_000, 1.0, 2_000_000)`
with literals (`modal_web.py:242-243`), `publish_run.remote(run_id, "dense",
"dense-proposal.ply")` likewise (:247), and GPU/timeout/memory are decorator constants
(`modal_omegaworker.py:666-686`). `printable_triangles` and `points` are parameterised only
on the CLI `@app.local_entrypoint()` (`modal_omegaworker.py:762`), which is not reachable
over HTTP. Video *length* does not change cost either, because extraction samples a fixed
48 frames regardless of duration.

**A user cannot buy a cheap run and request an expensive one.** Cost per run is a constant
~$1.20. That is why the CRITICAL above is about run *count* rather than run *cost* — the
only lever the client has on the bill is how many runs happen, and the refund loop makes
that lever free.

**5. The tunnel/worker URL and key: URL is committed, key is not.**
`docs/worker-contract.md:8` and `:109-110` commit
`https://benjamincwhite99--omegaworker-v05-web.modal.run` to a repo with a GitHub remote
(`origin https://github.com/benjamincwhite99/printbridge`). Modal endpoint hostnames are
`{username}--{app}-web.modal.run` and therefore derivable from the GitHub username anyway,
so I do not treat the URL as a secret. I searched `site/` for `modal.run`, `ngrok`,
`X-Worker-Key`, `WORKER_API_KEY` and `POLLER_SECRET` — no hits beyond one prose comment at
`site/app.js:522`. Nothing ships the key or the host to the browser; `site/_headers`
deliberately has no Modal origin in `connect-src`. Git history contains only placeholder
forms (`https://<your>.ngrok-free.app` in commit `b996aad`); the one real secret that was
committed (`894cd72`) is documented as burned and rotated in
`supabase-migration-005.sql:62-66`. `X-Worker-Key` is the only control in front of the
worker and it is compared with a constant-time SHA-256 digest on both sides
(`modal_web.py:359-368`, `video-job-poller/index.ts:43-55`). No leak found.

**6. `video-job-poller` cannot be induced to refund a successful run from the outside.**
It is deployed `--no-verify-jwt`, so `secretMatches(req.headers.get("x-poller-secret"),
POLLER_SECRET)` is the only gate — but it fails closed on an unset secret (:44), compares
digests in fixed time, and takes no input from the request beyond that header (the body is
never read; the job list comes from the database). An attacker who could reach it without
the secret gets a 401; an attacker who *has* the secret gets a poll cycle that does exactly
what cron does. `refund_generation_credit` additionally refuses to refund a job that has no
`consume` ledger row (`20260802120000_generation_credits.sql:150-156`) and is idempotent
under `uq_credit_ledger_per_job` (:65-67). The three credit RPCs are revoked from `anon`
and `authenticated` explicitly, not just from `PUBLIC`
(`20260803050000_revoke_credit_rpcs_from_api_roles.sql:26-36`) — that migration is a good
one and it closes the direct-PostgREST route to minting credits.

**7. There is no route to `start` that bypasses the proxy** other than holding
`X-Worker-Key`. `video_jobs` has RLS on with a SELECT-own policy and no INSERT/UPDATE/DELETE
policy for `authenticated` (`supabase-migration-005.sql:36-40`), so the daily-cap table
cannot be seeded or cleared by a client either.

**8. The daily-cap TOCTOU is real but currently narrow.** `underDailyCap` counts at
`index.ts:152` and the row appears at :300 — the gap is the full worker round trip
(Modal cold start included). N concurrent starts at count 199 all pass. `underRateLimit`
bounds N to roughly the number of distinct accounts starting in the same minute (2 per
account across a boundary, per the LOW above), so the realistic overshoot today is tens of
runs, not hundreds. I have not filed it separately because the fix for the HIGH above —
counting `credit_ledger` `consume` rows, which are written *before* the worker call rather
than after it — closes the TOCTOU and the orphan undercount with the same change.
