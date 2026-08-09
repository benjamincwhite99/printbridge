# Wave 1 — Edge Function Authorization Boundaries

Scope: who is allowed to call what, and on whose behalf, across all 9 functions in
`supabase/functions/`. Owned files: `notify-bid-placed`, `notify-bid-accepted`,
`mark-shipped`, `create-checkout-session` (auth aspects). Cross-cutting review of the
other five.

**CRITICAL: None found.**
**HIGH: None found.**

Headline: the auth boundary is in good shape. Every browser-facing function authenticates
with `supa.auth.getUser(token)` and then re-authorises against the database rather than
against the request. `mark-shipped` in particular — the function the brief flagged as
newest and least-audited — is the most tightly guarded of the set and I could not break it
(trace in §Negative Results). The findings below are one real authorization gap and a set
of disclosure/integrity issues.

---

## MEDIUM: `notify-bid-accepted` never checks the bid was accepted — a buyer can tell every losing maker they were hired

**File:** `supabase/functions/notify-bid-accepted/index.ts:96-125`

**Attack:** The attacker is any signed-in buyer (signup auto-confirms; see migration 010's
note). They post a commission and wait for bids — bids are public and open bidding is the
product, so makers arrive on their own. For each bid on their job they POST:

```
POST /functions/v1/notify-bid-accepted
Authorization: Bearer <their own valid JWT>
{"jobId":"<their job>","bidId":"<any bid on it>"}
```

The function performs exactly two authorization checks:

- `index.ts:107` — `if (job.owner_id !== user.id) return 403` — caller owns the job. ✅
- `index.ts:113-118` — `.eq("id", bidId).eq("job_id", jobId)` — the bid is on that job. ✅

It never reads `jobs.accepted_bid_id`, and it never reads `jobs.paid_at`. Nothing in the
request or the database state is required to be *accepted*. Each losing maker then receives,
from `commissions@fotoscraft.com` (SPF/DKIM/DMARC-verified per the project's own
2026-07-27 mail work):

> **Your bid was selected!** … Agreed price: $X · Timeline: Y days …
> The buyer is completing payment now. Once payment clears you'll receive a second email
> with the print files and full job details.

Rate limit is 1/user/minute (`index.ts:40-49`), so 20 bidders = 20 minutes, unattended.
`accepted_bid_id` stays NULL, `paid_at` stays NULL, and no Stripe session exists.

Note the real client calls this *after* `acceptBid()` (`site/dashboard.js:135-148`), so
"reserved but unpaid" is a legitimate product state — which is exactly why the maker has no
way to tell a genuine notification from a forged one, and why the email's own text
("completing payment now") makes the lie plausible for as long as the maker is willing to
wait.

Secondary: the subject line is `Your bid was selected — ${job.title}`
(`index.ts:154`). `job.title` is 120 chars of buyer-chosen text (migration 013 cap), so
this also lets a buyer put arbitrary text into a subject line sent under the platform's
verified sending domain, to any maker who bids on their job.

**Impact:** Makers start printing jobs they were not hired for and will never be paid for —
each wasted print is real filament and machine hours. Marketplace trust damage is the
larger cost: the platform's own "you got the job" email becomes unreliable, which is the
one email in the paid path that actually matters (migration 010 makes the same argument
about sender reputation). Resend quota/reputation burn is the third-order effect. Cost is
bounded only by the number of bids the attacker can attract, at 1/min.

**Fix:** Add the acceptance check. One extra column and one comparison:

```ts
const { data: job } = await supa
  .from("jobs")
  .select("title, owner_id, accepted_bid_id")   // + accepted_bid_id
  .eq("id", jobId)
  .single();

// ...existing owner check...

// A notification that a bid was ACCEPTED must be gated on the bid actually
// being accepted. Owning the job is not the same fact.
if (job.accepted_bid_id !== bidId) {
  return new Response(JSON.stringify({ error: "Forbidden" }), {
    status: 403, headers: { ...CORS, "Content-Type": "application/json" },
  });
}
```

Do NOT additionally require `paid_at` — `dashboard.js:135-148` deliberately fires this
before the Stripe redirect, so a `paid_at` requirement would break the real flow.

**Confidence:** CONFIRMED — traced through `notify-bid-accepted/index.ts`,
`site/dashboard.js:113-150`, and the `Owner update` policy in `supabase-setup.sql:65`.

---

## MEDIUM: `video-worker-proxy` returns the GPU worker's tunnel URL to any authenticated caller

**File:** `supabase/functions/video-worker-proxy/index.ts:261-265`

```ts
} catch (err: unknown) {
  const msg = err instanceof Error ? err.message : String(err);
  await refundStart("worker unreachable");
  return jsonError(502, `Worker unreachable: ${msg}`);   // ← msg goes to the browser
}
```

**Attack:** Any signed-in user calls `?action=status&job=<their own video job>` (or any
other action) at a moment when the tunnel is not answering — an ngrok free tunnel rotating,
the Modal box between deploys, a DNS blip. Deno's `fetch` rejection message embeds the full
request URL:

```
TypeError: error sending request for url (https://<subdomain>.ngrok-free.app/api/jobs/…):
client error (Connect): tcp connect error
```

The function forwards that string verbatim in the 502 body. The attacker needs no
privilege beyond a free account and does not need to own any job for the `start`/`upload`
branches, which reach the fetch with no `ownsJob` check at all.

Adjacent, same file: `index.ts:289` returns the worker's raw response body on a failed
`start`, and `index.ts:315` pipes `workerResp.body` straight through for every other
action. Any stack trace or internal path the worker emits on error reaches the browser.

**Impact:** `WORKER_BASE_URL` is architecturally a server-side-only value — the brief states
"the browser NEVER talks to it — only `video-worker-proxy` does". This hands the ingress
hostname to any account holder. `X-Worker-Key` still gates the worker itself, so this is
not directly a free-GPU path, but it converts a hidden endpoint into a targetable one:
direct connection floods against the GPU box, tunnel-quota exhaustion on ngrok's free tier
(which knocks the whole reconstruction pipeline offline and therefore every credit already
sold), and a foothold for probing the worker's auth. It also defeats the boundary that
makes the `WORKER_FILES` allowlist and the proxy's rate limiters meaningful at all.

**Fix:** Log the detail, return a constant.

```ts
} catch (err: unknown) {
  const msg = err instanceof Error ? err.message : String(err);
  // Deno's fetch error text embeds the request URL. That is WORKER_BASE_URL,
  // which is the one thing this function exists to keep out of the browser.
  console.error(`[video-worker-proxy] worker fetch failed: ${msg}`);
  await refundStart("worker unreachable");
  return jsonError(502, "The reconstruction worker is unreachable — please try again");
}
```

And for the pass-through paths, gate the body on `workerResp.ok` — return the worker's
body on success, a constant on failure — rather than relaying whatever it emitted.

**Confidence:** CONFIRMED for the disclosure of `err.message` to an unprivileged caller
(plain code path). PLAUSIBLE on the exact string containing the hostname — that is Deno's
documented `fetch` error format but I could not execute it here per the no-network rule.
The fix is correct either way.

*Overlaps the GPU/Modal agent's file; reported here because error/log leakage is this
wave's item 7 and the boundary being crossed is an auth boundary.*

---

## LOW: `create-checkout-session` returns the raw Stripe exception to the client and logs nothing

**File:** `supabase/functions/create-checkout-session/index.ts:189-194`

```ts
} catch (err: unknown) {
  const msg = err instanceof Error ? err.message : String(err);
  return new Response(JSON.stringify({ error: msg }), {
    status: 500, headers: { ...CORS, "Content-Type": "application/json" },
  });
}
```

**Attack:** A buyer needs any Stripe API failure. The cheapest one is reachable through the
product itself: `bids.price` is `numeric(10,2)` with only
`CHECK (price >= 1)` (`supabase/migrations/20260727020000_bid_rate_limit.sql:85`) — there is
no upper bound. A maker bids `99999999.99`; `index.ts:172` computes
`Math.round(bid.price * 100)` = `9999999999`, past Stripe's per-currency `unit_amount`
ceiling, and `sessions.create` throws. The buyer clicking "pay" gets Stripe's own message
back. Stripe's error text carries request ids, account-level constraint wording, and — on
an auth failure — the partially-redacted key (`Invalid API Key provided: sk_test_51****…`),
which discloses the key's mode and last four.

Note the branch has **no `console.error`**. `create-credit-checkout/index.ts:135` does log
before returning, so the two diverge; this one fails completely silently server-side while
being maximally verbose client-side, which is backwards.

**Impact:** Internal configuration disclosure to any authenticated buyer, plus a blind spot
in operations — a Stripe misconfiguration in this function produces no log line at all.
Small, but free to fix.

**Fix:**

```ts
} catch (err: unknown) {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(`[create-checkout-session] stripe failed job=${jobId} bid=${bidId}: ${msg}`);
  return new Response(JSON.stringify({ error: "Could not start checkout" }), {
    status: 500, headers: { ...CORS, "Content-Type": "application/json" },
  });
}
```

Separately worth an upper bound on `bids.price` (`CHECK (price >= 1 AND price <= 100000)`),
though the payment-semantics agent owns that call.

**Confidence:** CONFIRMED.

---

## LOW: `notify-bid-placed` builds the email from the POST body, not from the database — `price` and `days_estimate` are interpolated unescaped

**File:** `supabase/functions/notify-bid-placed/index.ts:84-118` (specifically 108, 113, 118)

Every other value in this email goes through `esc()` — `bidder_name` (109), `job.title`
(116), `note` (117). Two do not:

```ts
const priceText = bid.price ? `$${bid.price}` : "a price";              // :108  raw
…<strong>${priceText}</strong>…                                         // :113
<p>Timeline: ${bid.days_estimate ? `${bid.days_estimate} days` : "TBD"}</p>  // :118  raw
```

Those two are unescaped because `bids.price` is `numeric(10,2)` and `bids.days_estimate` is
`integer` (`supabase-setup.sql:44-45`), so a DB-sourced value can only ever be a number.
**But this function never reads the bid row.** `bid = record` (`:85`) is the POST body
verbatim; the only DB read is `jobs` by `record.job_id` (`:90-94`), for the title and the
owner. The column type is not in the code path at all.

**Attack:** Requires `DB_WEBHOOK_SECRET`. With it — and the function is deployed
`--no-verify-jwt` (`security-report.md:72`, asserted by `verify-security.sh` #30), so it is
directly internet-reachable and that secret is the *entire* gate:

```
POST https://<ref>.supabase.co/functions/v1/notify-bid-placed
x-webhook-secret: <secret>
{"record":{"job_id":"<any id from public_jobs>",
           "price":"<a href=\"https://evil/\">Confirm your payout details</a>",
           "bidder_name":"FotosCraft Payments"}}
```

Arbitrary HTML, delivered to that job's owner, from `commissions@fotoscraft.com` with
valid SPF/DKIM/DMARC. `job_id` is not a secret — `public_jobs` is anon-readable by design
and `marketplace.html?highlight=<id>` publishes ids — so "any job owner" is the reachable
recipient set. No bid row needs to exist.

**Impact:** Zero without the secret; the gate itself is sound (SHA-256 digest compare,
fixed 32-byte loop, fails closed on unset — `:50-62`, and I confirmed there is no path that
reaches the body before it). This is a blast-radius finding: it makes one leaked env var
the difference between "an attacker can spoof bid notifications" and "an attacker can send
arbitrary DKIM-signed phishing from the owner's domain to the entire user base." Every
other mailer in this codebase reads its authoritative values from the DB; this one is the
outlier.

**Fix:** Two lines. Re-read the bid, and coerce rather than escape the numerics (the
posture `video-job-poller/index.ts:104-108` already argues for):

```ts
const { data: bid } = await supa
  .from("bids").select("price, days_estimate, bidder_name, note")
  .eq("id", record.id).eq("job_id", record.job_id).single();
if (!bid) return new Response("Bid not found", { status: 404 });

const price = Number(bid.price);
const priceText = Number.isFinite(price) ? `$${price.toFixed(2)}` : "a price";
const days = Number(bid.days_estimate);
const daysText = Number.isFinite(days) ? `${Math.round(days)} days` : "TBD";
```

**Confidence:** CONFIRMED (code path traced; exploitation contingent on the shared secret).

---

## LOW: `jobs.status` has no forward-only enforcement — a buyer can move a shipped job back to `in_progress` and re-arm `mark-shipped`

**File:** `supabase-setup.sql:65` (`Owner update` policy) + `supabase/functions/mark-shipped/index.ts:122,139-147`

`Owner update` is `FOR UPDATE USING (auth.uid() = owner_id)` with no `WITH CHECK` clause
constraining `status`, and `jobs_guard_maker_update()`
(`supabase/migrations/20260727100000_derived_columns_and_profile_limits.sql:98-111`) guards
only `paid_at`, `stripe_session_id`, `accepted_maker_id`, `owner_id`, `created_at`,
`bids_count` for the owner. `status` is deliberately left writable — `updateJobStatus` needs
it — but nothing bounds the direction.

**Attack:** The buyer of a job already at `shipped` / `delivered` / `complete` sends:

```
PATCH /rest/v1/jobs?id=eq.<their job>
Authorization: Bearer <their JWT>
{"status":"in_progress"}
```

`jobs_status_check` (migration 024) permits the value; `jobs_edit_rate_limit()`
(`20260727130000:98-100`) explicitly returns early when title/description are unchanged, so
status PATCHes are unthrottled. The job is now back in the exact state
`mark-shipped/index.ts:122` gates on. The hired maker can submit tracking again, and
`index.ts:139-147` updates `job_shipments` with **no `shipped_at IS NULL` guard** —
`carrier`, `tracking_number` and `shipped_at` are overwritten — then `index.ts:161-166`
moves the job to `shipped` again and a second "Your print is on its way" email is sent.

**Impact:** Fulfilment-record integrity. `job_shipments.tracking_number` is the only
evidence in the system that a parcel was ever posted, and it is rewritable after the fact.
No privilege is gained: `paid_at` and `accepted_maker_id` remain unforgeable by the owner,
so this opens no path to a free print, no path to the buyer's address, and no second
payment. The second email requires the hired maker to cooperate.

**Fix:** Cheapest, edge-local — make the shipment write once-only, matching the atomicity
the status update already has:

```ts
const { data: shipRows, error: shipErr } = await supa
  .from("job_shipments")
  .update({ carrier, tracking_number: trackingNumber,
            shipped_at: new Date().toISOString(),
            updated_at: new Date().toISOString() })
  .eq("job_id", jobId)
  .is("shipped_at", null)      // a parcel is posted once
  .select("job_id");
if (!shipErr && !shipRows?.length) {
  return json({ error: "Tracking is already recorded for this commission" }, 409);
}
```

Structural alternative (better, larger): give `Owner update` a `WITH CHECK` that pins the
legal transitions, or move the status column behind a guard trigger the way the payment
columns already are.

**Confidence:** CONFIRMED statically from the policy and trigger definitions. The PATCH
itself is unverified against prod (no DB access per the brief).

---

## LOW: verified email addresses written to retained function logs

**Files:**
- `supabase/functions/notify-bid-placed/index.ts:142` — `` `Sent to owner=${ownerEmail} …` ``
- `supabase/functions/notify-bid-accepted/index.ts:164` — `` `Sent to maker=${makerEmail} …` ``
- `supabase/functions/stripe-webhook/index.ts:392` — `` `Processed: … maker=${makerEmail}` ``

**Attack:** Not a remote exploit — a disclosure surface. Supabase edge function logs are
retained and readable by anyone with project dashboard access, and are the first thing an
attacker reads after any credential compromise. These three lines assemble a
job-id-to-email-address mapping for every commission the platform has ever processed.
`stripe-webhook` is the worst of the three because it correlates an email with a Stripe
session id and a price.

Every one of these lines already logs a stable user/bid id alongside the address, so the
address adds no operational value that the id does not.

**Impact:** PII (GDPR personal data) accumulating in a log store with a wider access
boundary than the database it came from, where `auth.users` is service-role-only.

**Fix:** Drop the address, keep the id.

```ts
console.log(`[notify-bid-placed] Sent to owner=${job.owner_id} job=${bid.job_id}`);
console.log(`[notify-bid-accepted] Sent to maker=${bid.bidder_id} job=${jobId} bid=${bidId}`);
console.log(`[stripe-webhook] Processed: job=${jobId} bid=${bidId} maker=${bid.bidder_id}`);
```

**Confidence:** CONFIRMED.

---

## LOW: `notify-bid-placed`'s own deploy comment omits `--no-verify-jwt` — the exact trap that broke `stripe-webhook` on 2026-08-03

**File:** `supabase/functions/notify-bid-placed/index.ts:3`

```ts
// Deploy:  supabase functions deploy notify-bid-placed
```

The function is in fact deployed `--no-verify-jwt` — `verify-security.sh` #30 asserts it,
and `security-report.md:72` records the redeploy. The DB webhook sends no Authorization
header, so redeploying per this comment flips `verify_jwt` back on and the platform gateway
401s every delivery *before* the function runs. Nothing errors visibly: the webhook keeps
firing, the function shows ACTIVE, and buyers simply stop being told they have bids.

`stripe-webhook/index.ts:3-10` documents this failure at length ("THE FLAG IS NOT
OPTIONAL") because following its own comment broke production on 2026-08-03.
`video-job-poller/index.ts:7` and `prune-video-inputs/index.ts:5` both carry the flag.
This file is the only `--no-verify-jwt` function whose comment omits it.

**Impact:** Availability, not confidentiality — it fails closed. Included because it is a
one-line documentation fix on a known, already-realised failure mode.

**Fix:**
```ts
// Deploy:  supabase functions deploy notify-bid-placed --no-verify-jwt
//          THE FLAG IS NOT OPTIONAL — the DB webhook sends no Authorization
//          header, so without it every delivery is 401'd at the gateway and
//          buyers silently stop being told they have bids. See stripe-webhook.
```

**Confidence:** CONFIRMED.

---

# Negative results — things I checked that are clean

These are recorded so the next pass does not re-derive them.

### 1. IDOR — None found

**`mark-shipped` is the tightest function in the codebase.** The brief's three questions,
answered by trace:

- *Can a maker who was NOT hired mark someone else's job shipped?* **No.**
  `index.ts:107-120` fetches the job under the service role, then
  `job.accepted_maker_id !== user.id` → 403. `accepted_maker_id` is unforgeable by any
  client: `Auth insert` (migration 007 §2) requires it NULL at insert,
  `jobs_guard_maker_update()` raises on any owner-side change to it, and only
  `stripe-webhook` (service role, `auth.uid()` NULL) ever writes it.
  Null-safety holds too — `null !== "<uuid>"` is `true`, so an unhired job 403s rather
  than matching.
- *Can a buyer?* **No.** Same check. The buyer is `owner_id`, not `accepted_maker_id`, and
  self-bids are blocked (migration `20260726234500_restore_self_bid_prevention.sql`) so the
  two can never be the same account.
- *Can any authenticated user?* **No.** Same check. And the 403 is deliberately shared
  between the "not the maker" and "not paid" cases (`:115-120`) so it cannot be used to
  probe which jobs are paid or who was hired.

Additional branches on that path, all covered: `!job.paid_at` → 403 (`:115`);
`status !== "in_progress"` → 409 (`:122`, and correctly ordered *after* the ownership check
so the status is not disclosed to a stranger); missing shipment row → 409 (`:135`).

**`create-checkout-session`:** `job.owner_id !== user.id` → 403 (`:115`); bid scoped
`.eq("id", bidId).eq("job_id", jobId)` (`:134-139`) so a bid from another job can never set
`accepted_maker_id`; price and `specialty` read from the DB, never from the body (`:130-154`);
`paid_at` non-null → 409 (`:124`). The client sends only `{jobId, bidId}`
(`site/dashboard.js:122`).

**`video-worker-proxy`:** `ownsJob()` (`:42-50`) filters `video_jobs` on both `id` and
`user_id` and is applied to both id-taking actions, `status` (`:165`) and `file` (`:171`).
`start`/`upload` take no id. `WORKER_FILES` is a `Set` membership test, not a prefix or
regex test, so `file` cannot traverse.

**`notify-bid-accepted`:** owner check present, bid correctly scoped to the job — the gap is
the missing *acceptance* check reported above, which is a state-machine failure rather than
an IDOR.

### 2. Service-role blast radius — None found

Every service-role query in all 9 functions, and the filter that constrains it:

| File:line | Query | Ownership filter |
|---|---|---|
| create-checkout-session:45-47 | `request_log` insert | `user_id: user.id` (server-derived) ✅ |
| create-checkout-session:103-107 | `jobs` select `.eq(id)` | unfiltered read, ownership enforced at `:115` before any use ✅ |
| create-checkout-session:134-139 | `bids` select `.eq(id).eq(job_id)` | scoped to the owned job; `bids` is public-read anyway ✅ |
| create-credit-checkout:51-53 | `request_log` insert | `user_id: user.id` ✅ |
| mark-shipped:54-56 | `request_log` insert | `user_id: user.id` ✅ |
| mark-shipped:107-111 | `jobs` select `.eq(id)` | ownership enforced at `:115` before any use ✅ |
| mark-shipped:129-133 | `job_shipments` select `.eq(job_id)` | after ownership check ✅ |
| mark-shipped:139-147 | `job_shipments` update `.eq(job_id)` | after ownership check ✅ (missing `shipped_at IS NULL` — see LOW above) |
| mark-shipped:161-166 | `jobs` update `.eq(id).eq(status)` | after ownership check; status predicate makes it atomic ✅ |
| mark-shipped:189 | `auth.admin.getUserById(job.owner_id)` | id from the verified row, email never returned to client ✅ |
| notify-bid-accepted:42-44 | `request_log` insert | `user_id: user.id` ✅ |
| notify-bid-accepted:96-100 | `jobs` select `.eq(id)` | ownership enforced at `:107` ✅ |
| notify-bid-accepted:113-118 | `bids` select `.eq(id).eq(job_id)` | scoped ✅ |
| notify-bid-accepted:127 | `auth.admin.getUserById(bid.bidder_id)` | id from the scoped bid row ✅ |
| notify-bid-placed:90-94 | `jobs` select `.eq(id)` | no user context (webhook); recipient derived from `owner_id`, not supplied ✅ |
| notify-bid-placed:101 | `auth.admin.getUserById(job.owner_id)` | ✅ |
| stripe-webhook:150-154 | `rpc grant_generation_credits` | `userId` from session metadata written server-side by create-credit-checkout `:121-125`, signature-verified ✅ |
| stripe-webhook:179-182 | `bids`/`jobs` select | bid scoped `.eq(id).eq(job_id)` ✅ |
| stripe-webhook:220-232 | `job_shipments` upsert `.eq(job_id)` | `ignoreDuplicates` prevents address overwrite ✅ |
| stripe-webhook:253-265 | `jobs` update `.eq(id).is(paid_at,null)` | atomic first-payment-wins ✅ |
| stripe-webhook:297-299 | `processed_stripe_events` insert | idempotency on event id ✅ |
| stripe-webhook:339-346 | `storage.createSignedUrl` | `rawPath.startsWith(owner_id + "/")` **and** segment-wise `..` rejection ✅ — the only place the service role signs a client-writable path, and it is correctly confined |
| video-worker-proxy:100 | `request_log` insert | `user_id: userId` (= `user.id`) ✅ |
| video-worker-proxy:76-79 | `video_jobs` count | intentionally unfiltered — platform-wide cap, head-only, no rows returned ✅ |
| video-worker-proxy:44-48 | `video_jobs` select | `.eq(id).eq(user_id)` ✅ |
| video-worker-proxy:215-218, 242-243 | credit RPCs | `p_user_id: user.id` ✅ |
| video-worker-proxy:300-302 | `video_jobs` insert | `user_id: user.id` ✅ |
| video-job-poller:193-196 | `video_jobs` select `.eq(status,'running')` | no user context (cron), secret-gated ✅ |
| video-job-poller:155-168 | storage upload | path built as `${userId}/${jobId}/…` from the row's own `user_id`, `contentType` pinned ✅ |
| prune-video-inputs:96-148 | storage list/remove | `isDeletableVideo()` (`:67-72`) re-checks segment count, literal `video-input` middle segment and `..` on every key immediately before `remove()`, rather than trusting the listing ✅ |

No service-role query is missing a filter it needs. The consistent pattern is *fetch
unfiltered by primary key, then authorise in application code* — correct, and correctly
applied everywhere, though structurally more fragile than pushing `user_id` into the
`.eq()` chain. Worth knowing but not a finding.

### 3. State-machine enforcement — one gap, reported above

`mark-shipped` **cannot** be called twice on the same job: the second call hits
`status !== "in_progress"` → 409 (`:122`), and the status update is additionally guarded by
`.eq("status", "in_progress").select("id")` with an explicit zero-row branch (`:161-178`) —
two concurrent tabs produce one transition and one email. It **cannot** be called on an
unpaid job: `!job.paid_at` → 403. Skipping states forward is impossible: `in_progress` is
the only entry condition.

The only movement available is backwards, by the *buyer*, via the unbounded `status` column
on `Owner update` — reported as LOW above. `stripe-webhook`'s `.is("paid_at", null)` makes
the paid transition non-repeatable regardless.

### 4. `notify-bid-placed` webhook auth — clean

- **Timing-safe?** Yes. `secretMatches()` (`:50-62`) hashes both sides to SHA-256 first, so
  the compare loop runs a fixed 32 iterations with no length short-circuit — the
  length-leak a naïve byte compare would have is gone.
- **Required on every path?** Yes. `Deno.serve` → method check → secret check
  (`:65-72`). There is no OPTIONS branch, no early return, and nothing reads the body
  before the gate.
- **Fails closed on an unset secret?** Yes — `if (!expected) return false` (`:51`), so a
  deploy without `DB_WEBHOOK_SECRET` rejects everything rather than accepting an empty
  header.
- **Callable from the internet to send arbitrary email?** Reachable (deployed
  `--no-verify-jwt`), but not without the secret. `verify-security.sh` #30 already asserts
  an unauthenticated call returns 401 and specifically distinguishes "gateway locked out"
  from "our own check refused".
- **Recipient attacker-controlled?** No. `to:` is resolved from `jobs.owner_id` →
  `auth.admin.getUserById` (`:90-106`); the request cannot name a recipient. **Body**
  content is body-derived — see the LOW finding.

### 5. Email header injection — None found

Every `subject:` in the codebase passes through `mailSubject()`, which strips `\r`, `\n` and
`\t` (the folded-header continuation character) and caps at 150:
`notify-bid-placed:132`, `notify-bid-accepted:154`, `mark-shipped:217`,
`stripe-webhook:382`. `video-job-poller` uses only constant subjects.

Every `to:` is a single address resolved from `auth.users` via the service role — never from
a request body, never concatenated, never an array. There is no `Reply-To`, `Cc` or `Bcc`
anywhere. Resend is called with a JSON body, so the MIME assembly is Resend's, not string
concatenation.

HTML bodies: `esc()` covers `& < > "`. It does **not** escape `'`, which I checked
specifically — every attribute in every template in all five mailers uses double quotes
(`grep "='\${"` returns nothing), so single quotes cannot break out. `mark-shipped`
additionally strips CR/LF/tab from `carrier` and `trackingNumber` at ingress via `clean()`
(`:44-46`) before they reach either the body or the DB CHECKs.

The only unescaped interpolations are `bid.price` / `bid.days_estimate`
(`notify-bid-accepted:141`, `stripe-webhook:354`, `notify-bid-placed:108,118`). In the first
two the value is read from the `bids` table, where the columns are `numeric(10,2)` and
`integer` — a string cannot be stored, so those are safe by column type. In
`notify-bid-placed` the value comes from the request body instead, which is the LOW finding
above.

### 6. CORS — None found; consistent across all 9

| Function | `Access-Control-Allow-Origin` |
|---|---|
| create-checkout-session:13 | `https://www.fotoscraft.com` |
| create-credit-checkout:21 | `https://www.fotoscraft.com` |
| mark-shipped:22 | `https://www.fotoscraft.com` |
| notify-bid-accepted:8 | `https://www.fotoscraft.com` |
| video-worker-proxy:17 | `https://www.fotoscraft.com` |
| notify-bid-placed | none — not browser-reachable by design |
| stripe-webhook | none — not browser-reachable |
| video-job-poller | none — cron only |
| prune-video-inputs | none — cron only |

No wildcard, and nothing anywhere reflects the `Origin` request header (`grep -n "origin"`
across all nine returns only these constants and unrelated prose). `Allow-Headers` is
`Content-Type, Authorization` throughout; no `Allow-Credentials: true`, which is correct
since auth is a bearer token rather than a cookie.

**Confirmed: CORS is not load-bearing anywhere.** Each browser-facing function's real gate
is `supa.auth.getUser(token)` followed by a database ownership check, both of which run
identically for a `curl` with no `Origin` header at all. The two non-browser gates are the
`x-webhook-secret` / `x-poller-secret` digest compares and Stripe's
`constructEventAsync`. Nothing in the set would become exploitable if every CORS header
were deleted — which is the correct posture and worth recording as an intentional property
rather than an accident.

### 7. Error and log leakage — three findings above; nothing worse

No function logs a JWT, the service-role key, the Resend key, `WORKER_API_KEY`, or a full
row. The "not set" branches log the *name* of the missing env var, never a value
(`mark-shipped:185`, `notify-bid-accepted:83`, `stripe-webhook:96,319`,
`video-job-poller:80`). `stripe-webhook:104` logs the `constructEventAsync` error object but
returns only `"Invalid signature"` to the caller — correct split. Database error messages
are logged, not returned, everywhere except the three cases reported above
(`create-checkout-session:191`, `create-credit-checkout:136`, `video-worker-proxy:264`).

### 8. Input validation — nothing exploitable beyond the price bound noted above

`create-credit-checkout` is the model: `Object.prototype.hasOwnProperty.call(PACKS, name)`
(`:92`) rather than a bare lookup, which correctly blocks `pack: "constructor"` /
`"__proto__"`. Prices live server-side in `PACKS` and are never accepted from the client.

`mark-shipped` bounds both free-text fields at ingress — `clean(carrier, 60)`,
`clean(trackingNumber, 100)` (`:95-96`) — matching migration 024's column CHECKs exactly,
so the DB constraint is a backstop rather than the only bound, and both are `esc()`'d into
the email.

`jobId` / `bidId` are not type-checked in `mark-shipped:94`,
`create-checkout-session:95` or `notify-bid-accepted:89`. I traced this and it is not
exploitable: postgrest-js renders `.eq(col, value)` as a `URLSearchParams` entry, so a
non-string coerces to `"[object Object]"` or a comma-joined list and simply matches no row →
404. Adding `typeof jobId !== "string"` guards would be tidier but closes no hole.

Malformed-JSON handling is present everywhere it matters (`try`/`catch` around
`req.json()`), including `notify-bid-accepted:88-92` where the destructuring of a `null`
body throws *inside* the `try` and is caught. `notify-bid-placed:84` is the one uncaught
`req.json()` — a bad body from a caller who already holds the webhook secret yields a 500
rather than a 400. Cosmetic.

The one genuinely unbounded numeric reaching a money context is `bids.price`
(`CHECK (price >= 1)`, no ceiling) → `Math.round(bid.price * 100)` →
Stripe `unit_amount`. Referred to the payment-semantics agent; noted here because it is the
trigger for the `create-checkout-session` error-disclosure finding.
