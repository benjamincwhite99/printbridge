# Wave 2 — client data fetching and payload cost

Scope: `site/db.js`, `site/dashboard.js`, `site/marketplace.js`, with `site/app.js` and
`site/auth.js` read for context and reported where the finding is strong.

Scale I am reasoning at: pre-launch. `jobs` / `public_jobs` / `bids` are in the tens of rows.
Nothing below is a query-plan finding — every cost named is a **round trip on a render path**
or **bytes on the wire**, both of which are scale-independent.

`db.js:171-274` and `getShipments()` are treated as settled per the hard constraint. Nothing
below collapses a scoped read, widens a policy, or drops an `.eq()`/`.in()`. Two findings make
those reads **cheaper** or **fewer-in-count-only-when-provably-empty**; the reasoning is stated
inline.

## CRITICAL: None found

## HIGH: None found

---

## MEDIUM: The dashboard's three independent loads are serialized — 5 network waits deep where 2 suffice

**File:** `site/dashboard.js:663`, `site/dashboard.js:681`, `site/dashboard.js:699`

**Cost:** `loadOnce()` awaits three calls in a row that share no data:

```js
const { data: jobs }      = await window.db.getMyJobs(user.id);       // :663
const { data: bids }      = await window.db.getBidsByBidder(user.id); // :681
const { data: videoJobs } = await window.db.getMyVideoJobs(user.id);  // :699
```

Each has its own internal depth:

| call | internal round trips | depth |
|---|---|---|
| `getMyJobs` | `jobs` + `bids` embed (db.js:198), then `getShipments` (db.js:209) | 2 serial |
| `getBidsByBidder` | `bids` (db.js:233), then `Promise.all` of 3 (db.js:246) | 2 serial |
| `getMyVideoJobs` | `video_jobs` (db.js:443) | 1 |

Serial depth today = **2 + 2 + 1 = 5 network waits** for a user with at least one commission
and one bid; **3 waits** for a brand-new user (the shipments call short-circuits on an empty id
list at db.js:183). Under `Promise.all` the depth is `max(2,2,1) = 2` and `max(1,1,1) = 1`
respectively. **Three round trips removed from dashboard first paint**, and the request *count*
is unchanged at six — so this is purely scheduling, not fewer queries.

Derivation of the wall-clock figure: 3 saved round trips × one Supabase REST RTT. I cannot
measure RTT from here; at a typical 100–150 ms that is ~300–450 ms. This is the page the buyer
lands on immediately after the Stripe redirect (`dashboard.js:586` handles
`?payment=success`), so it is the worst place in the product to spend it.

**Fix:**

```js
const [
  { data: jobs,      error: jobErr },
  { data: bids,      error: bidErr },
  { data: videoJobs, error: videoJobErr },
] = await Promise.all([
  window.db.getMyJobs(user.id),
  window.db.getBidsByBidder(user.id),
  window.db.getMyVideoJobs(user.id),
]);
```

then the three existing render blocks unchanged below it. Each block already writes only its own
grid (`commissions-grid` / `bids-grid` / `video-jobs-grid`) and its own empty/loading element, so
no ordering is load-bearing. Keep the three `*-loading` hides where they are — they run before
the await either way.

Cache-bust cost: `dashboard.js` edit ⇒ `?v=7` → `?v=8` in **all 11 HTML files**. Three round
trips off the post-payment landing page justifies that cycle; bundle it with the next finding,
which is in `db.js` and needs the same bump.

**Security check:** No data-access change. The same three functions are called with the same
argument and each keeps its own column list and `.eq("owner_id", …)` / `.eq("bidder_id", …)`
filter untouched. `Promise.all` changes only when the requests are issued, not what they may
read. The three reads inside `getBidsByBidder` stay three reads.

**Confidence:** CONFIRMED

---

## MEDIUM: `getMyJobs` pays a serialized round trip to `job_shipments` for jobs that cannot have a shipment row

**File:** `site/db.js:209`

**Cost:** `getMyJobs` unconditionally calls `getShipments()` with **every** job id it just
fetched:

```js
const shipments = await db.getShipments((result.data || []).map((j) => j.id));
```

This is the second half of `getMyJobs`'s 2-deep chain — it cannot start until the `jobs` read
returns, so it sits directly on dashboard first paint.

A shipment row only ever exists after payment: `stripe-webhook:359` upserts `job_shipments` and
`stripe-webhook:393-402` moves the job to `in_progress` in the same invocation, and
`db.updateJobStatus` (db.js:295) only permits `delivered` / `complete` after that. So a job in
`needs_quote`, `needs_cleanup`, `ready_to_print` or `routing` provably has no row. Independently,
`buildJobCard` **already discards** any shipment it gets for such a job — `dashboard.js:289`
gates the render on `HIRED_STATUSES.includes(job.status)`.

Concrete cost: **one guaranteed-empty round trip, serialized, on every dashboard load by a buyer
with no paid commission** — i.e. every buyer before their first purchase, which pre-launch is all
of them. For a buyer with a mix, the call is still made with the ids of the pre-payment jobs,
widening the `in_(…)` list for no result.

**Fix:** filter the id list at the call site to the statuses that can have a row. `getShipments`
already returns an empty `Map` without a request when the list is empty (db.js:183), so the whole
round trip disappears in the common case:

```js
// Only a paid, post-payment job can have a shipment row (stripe-webhook writes
// the address and moves the job to in_progress in one invocation), and
// buildJobCard only renders one for those statuses anyway. Asking about a job
// in `routing` is a round trip whose answer is discarded either way.
const HIRED = ["in_progress", "shipped", "delivered", "complete"];
const shipmentIds = (result.data || [])
  .filter((j) => HIRED.includes(j.status))
  .map((j) => j.id);
const shipments = await db.getShipments(shipmentIds);
```

`HIRED_STATUSES` already exists at `dashboard.js:178`; db.js cannot see it, so either duplicate
the array in db.js with a comment pointing at the other copy, or move the constant into `app.js`
(loaded before both). Duplicating is the smaller change and app.js is already carrying a
three-copies-of-`PLATFORM_FEE_RATE` note, so a fourth cross-reference comment is the cheaper
option.

**Security check:** This **narrows** a scoped read and cannot widen it. It removes ids from an
`.in()` list; it does not remove the `.in()`, does not touch a column list, and does not touch
migration 024's two SELECT policies. RLS is still the authority on every id that remains — the
filter is a client-side request narrowing on top of it, and if it were ever wrong in the
permissive direction the database still returns nothing. The one behavioural edge is the window
where `stripe-webhook` wrote the shipment but the `jobs` update at :393 failed and Stripe has not
yet retried: the row exists while the status is still pre-payment. In that window the fetch is
skipped — but `dashboard.js:289` renders nothing for that status regardless, so the screen is
identical. Note this is a status filter, **not** the `HIRED_STATUSES`-shaped list in the
`job_shipments` policy being relaxed; the policy is untouched.

**Confidence:** CONFIRMED

---

## MEDIUM: Every marketplace filter click blanks the grid and refetches the whole table — 10 pills = 10 full-table round trips

**File:** `site/marketplace.js:91-97` (with `site/marketplace.js:26-40`, `site/db.js:98-104`)

**Cost:** `renderJobs(false)` empties the grid *before* it goes to the network:

```js
grid.innerHTML = "";          // :94  — grid is now blank
if (!animate) await loadJobs(); // :97  — full network round trip
```

and `initFilterBar` (`:296-317`) wires `renderJobs(false)` to every control:
**5 status pills + 5 material pills + 3 sort options** (`marketplace.html:60-64` and the ten
`.filter-pill` elements). A visitor who tries the filter bar — the intended interaction on a
browse page — issues **one full `public_jobs` fetch per click**, each with `select("*")` and
**no `.limit()`** (`db.js:98`), and stares at an empty grid for the whole round trip. Ten clicks
of exploration = ten full-table downloads and ten visible empty-grid flashes.

The round trips are also redundant: `db.getJobs` pushes `status` / `material` / `sort` to
PostgREST (`db.js:99-103`), and then `filteredJobs()` (`marketplace.js:26-40`) applies **the same
three filters and the same sort again** over the result. The client already has everything it
needs to filter locally; it just isn't holding the unfiltered set.

One detail that is load-bearing before anyone touches this: `marketplace.js:35` sorts on
`b.bids - a.bids`, and `public_jobs` has **no `bids` column** — its projection is
`… large, bids_count, accepted_bid_id, created_at` (`supabase-migration-006a.sql:26-33`). Both
operands are `undefined`, the comparator returns `NaN`, and V8 treats that as 0, so the "Most
bids" sort is a no-op that currently produces the right answer **only** because `db.js:102`
already ordered by `bids_count` server-side. Remove the server sort without fixing the key and
"Most bids" silently stops sorting.

**Fix — minimal, no query change (kills the flash, keeps the round trips):** move the clear to
after the await.

```js
if (!animate) await loadJobs();
const grid = document.getElementById("job-grid");
if (!grid) return;
grid.replaceChildren();
```

**Fix — removes the round trips as well:** fetch once unfiltered on load and let `filteredJobs()`
do the filtering it is already doing, plus repair the sort key:

```js
// marketplace.js:35
list = list.sort((a, b) => (b.bids_count ?? b.bids ?? 0) - (a.bids_count ?? a.bids ?? 0));

// marketplace.js:296-317 — filter clicks re-render from memory, no network
activeFilter = btn.dataset.status; renderJobs(true /* no refetch */);
```

with `loadJobs()` called only from the `DOMContentLoaded` path (`:325`) and after a successful
bid (`:284`). That takes the browse interaction from N round trips to 1. Add `.limit(200)` in
`db.js:98` to bound the one fetch that remains, since it is now unfiltered — at today's row count
that limit never binds; at a thousand rows it is the difference between a bounded page and the
whole table.

Recommendation: ship the minimal fix; the round-trip fix is worth it too but it changes what the
grid holds, so it wants a Wave 3 look at the `?highlight=` deep-link path (`:346-348`), which
does `jobs.find()` against the in-memory set and would start working for *more* ids, not fewer.

Cache-bust cost: `marketplace.js` is pinned `?v=3` in `marketplace.html` only — a one-file bump,
not the 11-file cycle. If the `.limit()` in `db.js` goes with it, that is the 11-file bump, so
land it alongside the two `db.js`/`dashboard.js` findings above.

**Security check:** The minimal fix is DOM ordering only — no data-access change. The
round-trip fix drops `.eq("status", …)` and `.contains("materials", …)` from a read of
`public_jobs`, which is **not** an ownership filter: `public_jobs` is a fixed projection with no
`file_url`, no `owner_id` and no ids beyond `id` (`supabase-migration-006a.sql:26-33`), granted
`SELECT` to `anon` and `authenticated` by design (`20260727120000_public_jobs_read_only.sql:76`),
and every row in it is already world-readable because open bidding is the product. The two
predicates removed are display filters over a deliberately public projection — the same rows a
visitor reaches by clicking "All". No RLS policy, no column list, and no scoped read is touched,
and the `.limit()` can only reduce what is returned.

**Confidence:** CONFIRMED

---

## LOW: `auth._emit` fires twice per page load, so every listener's read is issued twice

**File:** `site/auth.js:310-316`

**Cost:** `auth.js` restores the session and emits, then registers `onAuthStateChange`:

```js
const { data } = await client.auth.getSession();
if (data?.session?.user) _emit(data.session.user);   // :311  emit #1
client.auth.onAuthStateChange((_event, session) => {
  _emit(session?.user || null);                       // :315  emit #2 (INITIAL_SESSION)
});
```

supabase-js v2 delivers an `INITIAL_SESSION` event to a listener at registration, so a signed-in
visitor gets two `_emit(user)` calls with the same user, and every registered listener runs
twice. Measured in requests per signed-in page load:

- **marketplace.html:** `marketplace.js:331` → `refreshMakerProfile()` → **2 identical
  `maker_profiles` selects** where 1 is needed. (The direct call at `marketplace.js:335` is
  *not* a third: at that point `getSession()` has not resolved, `window.auth.getUser()` is still
  `null`, and `refreshMakerProfile` returns without a query — a genuine no-op, not a duplicate.)
- **create.html:** `app.js:1174` → `refreshCreditBalance()` → **2 duplicate round trips**
  (`auth.getUser()` plus a `generation_credits` select — see the next finding for why that pair
  is two requests, not one).
- **dashboard.html:** 0 duplicates, because `dashboard.js:626-633`'s `loading` flag already
  absorbs them. That flag exists to paper over exactly this, and its own comment says so.

**Fix:** de-duplicate at the source rather than in each consumer — one guard fixes all three
pages and lets the dashboard's flag stop carrying that job:

```js
let _lastEmittedId = undefined;   // undefined = never emitted; null = signed out
function _emit(user) {
  const id = user?.id ?? null;
  const unchanged = _lastEmittedId !== undefined && id === _lastEmittedId;
  _lastEmittedId = id;
  _currentUser = user;
  _updateHeader(user);            // always — cheap and idempotent
  if (unchanged) return;         // listeners only on an actual identity change
  _changeListeners.forEach((fn) => fn(user));
}
```

Two things this must keep doing: emit on **every** transition to `null` (sign-out must reach
listeners — see the last finding), and keep `_currentUser` and the header in sync on the
suppressed call, since `requireAuth` reads `_currentUser` synchronously.

Cache-bust cost: `auth.js?v=5` is pinned in all 11 HTML files, so this is a full bump cycle for
2–3 saved round trips across two pages. **On its own it is not worth the cycle.** Land it only
alongside the `db.js` / `dashboard.js` bump the first two findings already require.

**Security check:** No data-access change. This alters *when* listeners are invoked, never what
any query selects or which rows it may reach; every read still runs under the same session and
the same policies. The one hazard is suppressing a sign-out emit, which would leave signed-in UI
on screen — the `_lastEmittedId !== undefined` seed and the `id === _lastEmittedId` comparison
(not a truthiness test) are what prevent that: `user → null` is always a change.

**Confidence:** CONFIRMED for the double emit and the two duplicate reads. The exact count on
`create.html` is PLAUSIBLE — `TOKEN_REFRESHED` can add a third emit if the stored token is near
expiry at load.

---

## LOW: `refreshCreditBalance` uses `auth.getUser()` — a network call — where the in-memory session user is already available; the credits poll multiplies it by 10

**File:** `site/app.js:601`, `site/app.js:1159-1169` (also `site/app.js:565`, `:657`,
`site/db.js:124`)

**Cost:** `_client.auth.getUser()` in supabase-js v2 is a **request to `/auth/v1/user`**, not a
local read — that is the documented difference from `getSession()`, which reads the stored
session. So `refreshCreditBalance()` costs **two round trips**, not one:

```js
const { data: { user } } = (await window.db._client.auth.getUser()) || { data: {} }; // :601 network
const balance = await window.db.getCreditBalance(user.id);                            // :603 network
```

and they are serial, because the second needs `user.id`. Multiplied out:

- **create.html first paint:** called at `:1154` and again from the `onAuthStateChange` listener
  at `:1174` (see previous finding) = **4 round trips** where 1 would do.
- **`?credits=success` return from Stripe** (`:1159-1169`): 10 attempts × 1.5 s, each a
  `refreshCreditBalance()` = **up to 20 requests over 15 seconds**, on the page a customer has
  just paid on. The loop is bounded and does not survive the page, so this is not a runaway
  poller — but half of it is the same identity re-verified 10 times.

For completeness on the polling question: **there is no `setInterval` anywhere in `site/`.** This
bounded loop is the only repeated-request path in the client, and no page polls job status —
`app.js:636-640` documents that deliberately (the server-side `video-job-poller` owns it).

**Fix:** read the identity from the session that `auth.js` has already restored, and hoist it out
of the loop:

```js
async function refreshCreditBalance() {
  if (!refs.creditBar || !window.db?._client) return 0;
  const user = window.auth?.getUser();            // in-memory, zero requests
  if (!user) { refs.creditBar.hidden = true; return 0; }
  const balance = await window.db.getCreditBalance(user.id);
  …
}
```

`window.auth.getUser()` is the user `auth.js:311` already emitted, so this is 1 round trip
instead of 2 — 2 instead of 4 on first paint, 10 instead of 20 in the poll.

**Security check:** No data-access change, and worth being explicit about why the weaker identity
source is fine **here specifically**: `getCreditBalance` (`db.js:430`) filters
`.eq("user_id", userId)` and reads through RLS, so a wrong or forged id returns nothing — the id
is a query narrowing, not an authorization decision, and this value is only ever used to render a
balance. `getUser()`'s server round trip buys an authenticity guarantee that matters when the
identity **authorizes** something; the two places that hold are `app.js:565`
(`uploadVideoInput` — the path segment a Storage policy matches on) and `db.js:124` (`insertJob`
stamping `owner_id`). **Leave both of those as `getUser()`.** Nothing here proposes changing the
`start`/`upload` path, where the credit is actually debited — that authorization lives in
`video-worker-proxy` under the JWT, entirely server-side.

**Confidence:** CONFIRMED for the call structure and the multiplier. PLAUSIBLE that the
`/auth/v1/user` request is not served from a client-side cache in supabase-js 2.112 — the
saving is 2× rather than 2× only if it truly hits the network each time; the four-vs-two count on
first paint holds either way.

---

## LOW: one path still moves ~190 MiB of STL through the browser, reachable only when the server-side copy is refused

**File:** `site/app.js:1079-1094`

**Cost:** `doRoute()` asks Storage to duplicate the reconstruction STL server-side
(`app.js:1077` → `db.copyJobFile`, `db.js:381`), and falls back to pulling it into the tab and
pushing it back up:

```js
const res = await fetch(stlUrl);              // :1089  ~95 MiB down
const blob = await res.blob();                // :1092  ~95 MiB resident in the tab
job.file_url = await window.db.uploadJobFile(job.owner_id, id, blob, "model.stl"); // ~95 MiB up
```

95 MiB is not a guess — `video-job-poller:300-302` records the delivered run's STL at
100,000,084 bytes. So this is **~190 MiB on a button click over a home connection, with the whole
file resident in memory in between**, and there is no size guard.

How reachable: `currentStlUrl` is assigned at exactly one place (`app.js:725`) immediately after
`currentStlPath` (`:724`), and both are cleared together (`:824-825`). So `currentStlUrl` truthy
implies `currentStlPath` truthy, which means the `if (!job.file_url && currentStlUrl)` branch
runs **only when `copyJobFile` returned `null`**. And the copy should not fail: source is
`{uid}/{videoJobId}/model.stl` (`video-job-poller:171`), destination is `{uid}/{jobId}/model.stl`
(`db.js:383`), and both segment-1 values are the caller's own uid, which satisfies both "Owner
read job files" and "Owners can upload job files" (`supabase-migration-006b.sql:38-69`). The
fallback is therefore genuinely a fallback — I am reporting it because the brief asked for any
remaining large-bytes path, not because it is on a live route.

Also note the fallback cannot rescue the failure mode most likely to have caused it: if the copy
was refused by the destination `INSERT` policy, `uploadJobFile` goes through the same policy and
fails too — after spending the 190 MiB.

**Fix:** no code change recommended for Wave 2 — the primary path is correct and this costs
nothing while it holds. If it is touched, make the fallback conditional on the copy having failed
for a reason an upload could survive, and cap it:

```js
// Only worth 190 MiB if the copy failed for a reason `upload` can get past.
// A destination-policy refusal is not one of those — the upload uses the same
// policy and will fail after the transfer.
const MAX_BROWSER_ROUNDTRIP = 32 * 1024 * 1024;
```

and have `copyJobFile` return the error rather than `null` so the caller can tell a policy
refusal from a transient one. Do not add a retry.

**Security check:** No data-access change. `copyJobFile` and `uploadJobFile` both write under the
caller's own `{uid}/…` prefix and are gated by the same `storage.objects` INSERT policy; a size
cap and an error-code check only make the client attempt **less**. The `contentType` pin at
`db.js:365` must stay — migration 018 pins the bucket to
`{application/octet-stream}` and both halves have to agree.

**Confidence:** CONFIRMED that the branch exists and its cost is ~190 MiB. CONFIRMED that it is
unreachable unless `copyJobFile` fails.

---

## LOW: the maker's download button is rendered for `status = 'shipped'`, which the storage policy does not cover — every click is a guaranteed-failing signed-URL round trip

**File:** `site/dashboard.js:378` (render), `site/dashboard.js:435` (sign)

**Cost:** the button is gated on `isAccepted && job.file_url` with **no status test**, so it
renders for every hired status including `shipped`. `dashboard.js:435` then signs at click time.
But `supabase/migrations/20260726203000_security_audit_007.sql:31` restricts "Accepted maker read
job files" to `status IN ('in_progress','delivered','complete')` — `shipped` is absent, and no
later migration touches that policy (it is the only file in `supabase/migrations/` mentioning it).
Migration 024 added `shipped` to the `job_shipments` policy; the storage policy did not follow.

`createSignedUrl` requires `objects.select` on the path, so once a maker has used the tracking
form (`dashboard.js:441`) their own print file stops signing: `db.signedUrl` returns `null`
(db.js:397) and they get "Download not available yet" (`dashboard.js:437`). One wasted round trip
per click, and a maker who is mid-print loses the file.

**Cost is not really the point** — this is a correctness gap I hit while tracing the signed-URL
question, and I am reporting it because the perf-shaped symptom (a request whose answer is always
an error) is what surfaced it.

**Fix:** not mine to propose. Adding `'shipped'` to the storage policy's status list **widens an
RLS policy**, which Wave 2 is not allowed to do. Flagging it for **Wave 3 sign-off** with the
exact projection named: the change would be `status IN ('in_progress','shipped','delivered',
'complete')` in "Accepted maker read job files", matching the list migration 024 already uses for
`job_shipments` and the `HIRED_STATUSES` constant at `dashboard.js:178`. The argument that it does
not widen the *set of makers* is that `accepted_maker_id = auth.uid()`, `owner_id`-folder binding
and the `jobs.id`-folder binding all stay — it adds one status to a maker who already had access
one status earlier and gets it back one status later. The purely-client alternative, gating the
button on `HIRED_STATUSES` minus `shipped`, removes the failing round trip but also removes a
capability the maker should have.

**Security check:** Yes — this touches an RLS policy on `storage.objects` and I am **not**
proposing the change, only routing it to Wave 3. No client fix is proposed either, because the
cheap one (hide the button) degrades the product.

**Confidence:** CONFIRMED for the policy gap and the render gate. PLAUSIBLE for the runtime
symptom — it rests on `createSignedUrl` enforcing `objects.select`, which is the documented
Storage contract but is the one link I cannot exercise from here without the network. This is
exactly the join Wave 1's false positive missed, so: the two ends are
`20260726203000_security_audit_007.sql:31` and `db.js:396`, and the line joining them is
Storage's `POST /object/sign` permission check, which is not code in this repo.

---

## LOW: dashboard content survives sign-out — the invalidation gap any future cache would inherit

**File:** `site/dashboard.js:716`

**Cost:** zero bytes, zero round trips. Included because the brief requires every caching
proposal to state its behaviour across auth transitions, and this is the existing hole a cache
would be built on top of.

```js
window.auth.onAuthChange((u) => { if (u) load(); });
```

`if (u)` means the sign-out emit is dropped. `auth.signOut()` (`auth.js:37-41`) calls
`_emit(null)`, the header flips to signed-out, and the three grids keep rendering the previous
user's commissions — including, for a hired maker, the buyer's `recipient_name`, street address
and phone from `buildShipBlock` (`dashboard.js:196-227`). It is DOM the server already authorized
for that session, on a device where someone has just pressed "Sign out". A navigation clears it;
staying on the page does not.

**Fix:**

```js
window.auth.onAuthChange((u) => {
  if (u) { load(); return; }
  ["commissions-grid", "bids-grid", "video-jobs-grid"]
    .forEach((id) => document.getElementById(id)?.replaceChildren());
  setSignedOutState();
});
```

`replaceChildren()` and `setSignedOutState()` are both already defined in this scope
(`dashboard.js:600`, `:652`).

**Invalidation statement, for the record — no cache is proposed anywhere in this report.** If one
is ever added for `getBidsByBidder` or `getMyJobs`, it must clear on: (a) `insertBid` success
(`marketplace.js:253`), or a maker's own new bid is invisible on their dashboard; (b) `acceptBid`
and the Stripe return (`dashboard.js:586`), or a just-paid commission still reads as `routing`;
(c) `markShipped` / `updateJobStatus` success; and (d) **every** `_emit` where the user id changes
**including to `null`** — a bid list or a shipping address that outlives sign-out is a data leak,
not a stale read. Given the request counts in this report are 1–6 per page load, the honest
recommendation is: **do not add a cache.** There is nothing here worth that invalidation surface.

**Security check:** No data-access change — this only discards DOM the current session already
received. It cannot widen access; it narrows what stays on screen.

**Confidence:** CONFIRMED

---

## Checked and explicitly not findings

Recording these because "I looked and it is fine" is more useful here than silence.

- **`setInterval` polling: none exists.** Zero occurrences in `site/*.js`. The only repeated
  request path is the bounded `?credits=success` loop (`app.js:1159`, covered above). No page
  polls job status; `app.js:636-640` documents that as deliberate — `video-job-poller` owns it
  server-side. So there is no per-minute-per-tab cost to quantify.
- **`getShipments` is never called per job.** Both call sites batch — `db.js:209` passes every
  job id at once, `db.js:256` passes every distinct bid `job_id` at once (`db.js:243`
  de-duplicates with a `Set` first). No N+1.
- **Signed-URL churn: none.** `db.js:391` is called from exactly three places.
  `dashboard.js:435` signs **at click**, once per click, and the comment at `:376-377` explains
  why that is the correct time. `app.js:725` signs once per page load on the delivered-model
  path. `app.js:1087` re-signs once inside the fallback, deliberately, because the load-time URL
  can be an hour stale by the time the brief is written. Nothing signs on a timer, nothing
  re-signs on a re-render, and no path signs the same object twice in one render.
- **`select("*")` on `jobs` and `public_jobs` is justified, not over-fetching.** `jobs` is
  `public_jobs`' 16 columns plus `owner_id`, `file_url`, `accepted_maker_id`, `paid_at`,
  `stripe_session_id`, `updated_at` — all small scalars, no blob or text-heavy column beyond
  `description` (`supabase-migration-006a.sql:26-33`, `-001.sql:4-5`, `-002.sql:6`, `-006a.sql:46-47`).
  On the marketplace, columns the *card* does not read (`complexity`, `region`, `mesh_stats`,
  `printability`) are all read by `populateDetail` (`marketplace.js:158-182`) off the same
  in-memory row, so naming a narrower list would just force a second fetch on every detail open.
  Nothing to save here.
- **The `bids(*)` embed in `getMyJobs` (`db.js:199`) is not worth narrowing.** Bids are fetched
  eagerly and rendered lazily (`dashboard.js:330` only builds rows on expand), so in principle
  they could move to the click — but that trades a few hundred bytes for a round trip per
  expansion, which is the wrong direction. This is an embed on the **owner's own** rows, so it
  carries none of the `getBidsByBidder` column-boundary problem.
- **No layout thrash and no always-on animation on the two assigned pages.** The obvious
  candidate — `initMotionCanvases` (`app.js:249-353`), an uncancellable `requestAnimationFrame`
  loop doing an O(36²) = 630-pair link pass plus a `clientWidth`/`clientHeight` layout read per
  frame per canvas — **never starts** on `dashboard.html` or `marketplace.html`.
  `figure-sheet.css:917` sets `.fs canvas.motion-canvas { display: none !important }`, `class="fs"`
  is static in the HTML on all 11 pages (not added by the deferred `figure-sheet.js`), and
  `app.js:250` filters on computed `display` before building the loop, so `canvases.length === 0`
  and `:251` returns. Had `.fs` been applied by script, this would have been the largest finding
  in the report.
- **`innerHTML` use is per-card, not wholesale.** `buildJobCard` / `buildMakerBidCard` /
  `jobCard` each set `innerHTML` once on a detached element before insertion, so there is no
  reparse of the grid per row. `marketplace.js:94`'s `grid.innerHTML = ""` is a clear, not a
  rebuild — its problem is *when* it runs, which is the third finding.
- **Nothing below the fold loads eagerly.** The one large image is
  `assets/hero-print-studio.webp` at 121 KiB with `loading="lazy" decoding="async"`
  (`index.html:428`). No model-viewer asset loads on `dashboard.html` or `marketplace.html`; the
  create page lazy-builds its viewer behind `ensureModelViewer()` (`app.js:498-509`).
  Housekeeping note, not a client cost: `assets/hero-print-studio.png` (1.9 MB) is referenced by
  no HTML or CSS and `site/home-motion.js` (300 lines) is loaded by no page — both are deployed
  weight on Cloudflare Pages that no browser ever fetches.
