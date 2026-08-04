# Handoff — finishing the site-side video → model flow

Written 2026-08-04. Companion to `~/Documents/Codex/2026-06-12/omegaworker-v05/SESSION-NOTES-2026-08-03.md`,
which covers the worker half. This one covers everything between the browser
and the customer's STL.

| repo | path |
|---|---|
| site | `~/Documents/Codex/2026-06-12/looking-to-make-this-how-would/outputs/printbridge` |
| worker | `~/Documents/Codex/2026-06-12/omegaworker-v05` |

---

## 0. START HERE — the state in one paragraph

**One thing blocks the product, and it is not code.** Supabase Storage refuses
any standard upload over **50 MiB**, and that breaks the flow at *both* ends: a
phone walk-around video is 34–227 MB going in, and the delivered STL was
**100,000,084 bytes** coming out. Everything else on the path is built,
deployed and — where it could be reached without spending money — verified. Do
§1 first. Until the cap is lifted nothing downstream can be tested end to end,
because no real video can enter the system.

**Do not re-verify the things in §5.** They are done, with evidence.

---

## 1. Step 1 — lift the 50 MiB cap

### What is actually known

Measured from the browser on 2026-08-04, against the live project:

| upload size | result |
|---|---|
| 10 MiB | stored |
| 52,428,800 B (exactly 50 MiB) | stored |
| 55 MiB | `413 The object exceeded the maximum allowed size` |
| 60 MiB | 413 |
| 120 MiB | 413 |

The `job-files` bucket's own `file_size_limit` is **500 MB** (migration 006b),
so the bucket is not the constraint. The binding limit is above it — either the
**project-level global file size limit** (which a bucket cannot exceed, and
which is capped at 50 MB on the Free plan) or the **standard upload endpoint's**
own 50 MB ceiling, which applies regardless of plan.

**These two cannot be told apart from outside, and they need different fixes.**
That ambiguity is the first thing to resolve.

### Do this

1. **Dashboard → Settings → Billing** — note the current plan.
2. **Dashboard → Settings → Storage** — note the *global file size limit*.
3. Upgrade the plan if needed and raise that global limit to something above the
   largest video you intend to accept. 250 MB is a reasonable line;
   `IMG_2137.mov` on this machine is 163 MB.

### Then verify, before building anything else

This is the decisive test. Sign in at https://www.fotoscraft.com/create, open
the console, and run:

```js
const u = (await window.db._client.auth.getUser()).data.user;
const chunk = new Uint8Array(1024 * 1024);
for (const mb of [50, 120, 250]) {
  const f = new File(new Array(mb).fill(chunk), `s${mb}.mov`, { type: "video/quicktime" });
  const r = await window.db._client.storage.from("job-files")
    .upload(`${u.id}/video-input/_sizetest_${mb}`, f.slice(0, f.size, "application/octet-stream"), { upsert: true });
  console.log(mb, r.error ? `${r.error.statusCode} ${r.error.message}` : "OK");
}
```

- **All three OK** → the limit was the plan. Skip §2, go to §3.
- **Still 413 above 50 MiB** → the standard endpoint is the ceiling. Do §2.

(The test objects land in `video-input` and the §5 sweep removes them within
24h. Nothing else to clean up.)

---

## 2. Step 2 — only if §1's test still 413s above 50 MiB

Then the standard upload endpoint is the ceiling and both ends must move to
**resumable (TUS) uploads**.

**Browser side** — `site/db.js`, `uploadVideoInput`. supabase-js exposes
resumable uploads through the TUS protocol rather than `.upload()`. Keep
`asOctetStream()`: the bucket's `allowed_mime_types` allowlist is exactly
`{application/octet-stream}` (migration 018) and the resumable path must send
that same type or it will be refused for the reason described in §6.

**Poller side** — `supabase/functions/video-job-poller/index.ts`,
`uploadResultFile`. This is the ~95 MiB STL, and it is the worse of the two:
see §3.

---

## 3. Step 3 — stop proxying the STL through the edge function

Independent of §1 and §2, and worth doing either way.

`video-job-poller` currently fetches each deliverable from the worker into an
`ArrayBuffer` and re-uploads it to Storage. For the STL that is ~95 MiB
buffered inside a Deno edge function that has a memory ceiling in the low
hundreds of MB. As of 2026-08-04 the STL is fetched alone rather than in a
`Promise.all` with the previews, which took the concurrent peak from ~99 MiB
down to ~95 MiB — but the single 95 MiB buffer is still there and still the
most fragile part of the delivery path.

**The fix is to take the poller out of the data path.** Mint a signed upload URL
for `{userId}/{jobId}/model.stl` and hand it to the worker; the worker PUTs the
STL directly into Storage. The poller then only records paths. That removes the
memory risk, deletes the proxy wart the 08-02 notes flagged, and gives access to
the resumable endpoint in the same change.

Whoever does this must preserve two properties, both load-bearing:

- **`contentType` stays pinned to `application/octet-stream`.** The comment on
  `uploadResultFile` records why: the worker's own response header used to
  decide how Storage would later serve the file, so a `text/html` response
  would have been stored as `text/html` and **rendered** when the maker opened
  the download. It is also what keeps migration 018's one-entry allowlist safe.
- **A failed store must stay terminal.** See §4.

---

## 4. Step 4 — already done, do not undo it

Committed 2026-08-04 (`53e4090`), deployed, smoke-tested.

A run that reconstructed successfully but could not store its STL used to be
invisible: `uploadResultFile` returns `null`, nothing read it, the row was
marked `complete` with `stl_path` null, and "Your 3D model is ready" was sent.
The customer paid $8, waited half an hour, got the mail, and found no printable
file — with a GLB rendering in the viewer to suggest it had worked.

Now a null STL path is terminal: `status = failed`, `error_message` naming the
cause, refund, failure email. Refund before email, matching the `failed` branch,
so a Resend outage cannot leave someone charged for an undelivered model.

**On the current plan this fires on every successful run**, because the STL is
~95 MiB. That is correct behaviour, not a regression — it is the §1 blocker
being surfaced instead of hidden. Expect it until §1 is done.

Previews (GLB, turntable PNG) are deliberately best effort: losing a thumbnail
costs a thumbnail, not the thing paid for. Both log loudly.

---

## 5. What is already proven — do not re-verify

| thing | evidence |
|---|---|
| Worker: video → printable STL | run `fc-36bf96c41e3366115b4eb7f4fb31f9c9`, **100/100 Excellent, 28.5 min**, all three deliverables served over HTTPS with the worker key |
| Modal deployment is the good winding | app `omegaworker-v05` **v7**, deployed 2026-08-03 13:47 EDT from `e91ec87` — the spanning-tree fix, not the reverted 2-colouring |
| Site → worker wiring is real | `video-worker-proxy?action=upload` returned **200 with a live `upload_id`** on 2026-08-04. The proxy reaches the deployed Modal worker. |
| Credit purchase → grant | Stripe `cs_test_a15zLXY…`, $8.00, `paid`/`complete` at 03:46:49Z → `credit_ledger` id 2, `delta +1`, `reason purchase`, **same `stripe_session_id`**, written 03:47:49Z; `generation_credits.balance = 1` at the identical microsecond. Ledger and balance are one transaction. |
| `.mov` upload (the MIME bug) | fixed in `db.js` `asOctetStream()`; the raw `File` still gets `REJECTED: mime type video/quicktime is not supported` while the same file through `uploadVideoInput` stores with `mimetype application/octet-stream` |
| Poller stall/refund path | `job-20260706-225045` now reads **`stalled`** — `giveUpIfStale` reached its terminal branch, not just silenced the 404s |
| Video retention | `prune-video-inputs` deployed; cron **jobid 4, `41 3 * * *`, active**. Dry run: `scanned 4, kept 4, eligible 0` (all under 24h). Deletes videos only — models are protected by a 3-segment + literal `video-input` check applied per key. |

---

## 6. Landmines

**`storage.upload()`'s `contentType` option does nothing for a `Blob`/`File`
body.** supabase-js wraps it in a `FormData` and appends it raw, so the
multipart part carries the Blob's own `.type`, and that is what Storage
validates and stores. `contentType` only applies to non-Blob bodies (the
poller's `ArrayBuffer` is fine). This is why `.mov` upload was broken for the
entire life of the feature while `.stl`/`.glb` worked — those have no MIME the
browser knows, so they defaulted to octet-stream and passed. Any rewrite of an
upload path must re-check this.

**`storage.remove()` returns no error and deletes nothing when it is refused.**
There is no DELETE policy on `storage.objects` at all, so the browser cannot
delete what it uploads and gets a silent success for trying. Never read absence
of an error as proof of deletion — read the returned array. `prune-video-inputs`
logs a mismatch between `eligible` and `removed` for exactly this reason.

**`refundCredit` ignores the RPC's return value.** `refund_generation_credit`
returns `null` when the job never consumed a credit, but the poller logs
"refunded credit" regardless. Harmless today (the guard is what matters, and it
holds), but the log cannot be trusted as proof a refund happened.

**Cache busting.** `site/*.html` pin assets with `?v=N`. Editing
`app.js`/`db.js`/`dashboard.js`/`styles.css` without bumping it in **all eleven**
HTML files is a silent no-op for returning visitors. Current: `db.js?v=8`,
`app.js?v=22`, `supabase.js?v=2.112.0`.

**The weekly `update-supabase-js` action pushes to `main`.** It touches every
HTML file, so a local branch that also touches them will conflict on the script
tags. Resolve by keeping upstream's `supabase.js?v=` and re-applying your own
bump — and re-check the FormData behaviour above against the new bundle before
trusting a fix that depends on it (verified identical in 2.111.0 and 2.112.0).

---

## 7. Step 5 — the end-to-end run, and how to verify it

Only possible after §1. Buy a credit if the balance is 0, then upload a real
walk-around video and let it run (~28 min, ~$0.45 of A100).

Check each of these — none has ever executed:

1. **The debit.** `select * from credit_ledger order by created_at desc limit 3;`
   Expect a `delta -1`, `reason consume` row with `video_job_id` set. Confirm
   `generation_credits.balance` dropped in the same transaction.
2. **The job row.** `select id, status, pct, stage, score, badge from video_jobs order by created_at desc limit 1;`
   Should walk `running` → `complete`, `pct` advancing.
3. **The deliverables landed.**
   `select id, glb_path, stl_path, turntable_path from video_jobs order by created_at desc limit 1;`
   **All three non-null.** A null `stl_path` with `status = failed` means §1 is
   not actually fixed — that is §4 doing its job.
4. **The email.** A "Your 3D model is ready" from `commissions@fotoscraft.com`.
   If nothing arrives, check the poller logs for a Resend error before assuming
   the job failed.
5. **The dashboard.** https://www.fotoscraft.com/dashboard.html — the job listed
   with its score and badge.
6. **The three.js viewer.** Does the GLB actually render? This has never been
   seen working. `site/model-viewer.js`.
7. **The STL downloads and slices.** Download it from the dashboard and open it
   in Bambu Studio. Watertight, one body, sane scale.

### Also still open

- **Does `prune-video-inputs` actually delete?** Its dry run had nothing
  eligible, so `remove()` has never run. After the first 03:41 firing:
  `select status_code, content from net._http_response order by created desc limit 1;`
  Confirm `removed` equals `eligible`. `cron.job_run_details` only proves the
  HTTP request went out, not what the function did. ~60 MB of test objects from
  2026-08-04 will be the first thing it sweeps.
- **Licensing.** `OMEGA_TEST_MODE=1` still bypasses the license audit, and
  **Stripe is still in test mode**. Both must close before real money.
