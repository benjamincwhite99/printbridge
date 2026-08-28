# Full test suite — 2026-08-28

Security, every feature, and the subscription model. Production (`fotoscraft.com`),
Stripe in test mode. All probe data removed; production state restored and asserted.

---

## 0. Bottom line

- **A CRITICAL production outage was found and fixed locally: the dashboard and the
  pricing estimator have been dead since 2026-08-13.** Not a security bug — a
  two-line JavaScript collision that killed both files at parse time. **Not yet
  deployed.** See §1.
- **The armed bid gate was tested for the first time and PASSES**, including the
  anonymous subscription-oracle probe that migration 032 was written to close.
  That was open item #1 in the 08-18 handoff.
- **The clawback's renewal path (`invoice_payments`) RAN and PASSED** — open item
  #2, and previously never executed in production.
- `verify-security.sh`: **48 checks, 47 passed, 1 false critical** (a harness
  defect, now fixed — §3). Re-run after the fix: **30/30 anon, 0 failed.**
- Everything else works. Details in §5.

---

## 1. CRITICAL — the dashboard and pricing estimator are dead in production

**Symptom.** Every signed-in user sees "Loading your commissions…" forever. The
pricing page's live estimator never runs.

```
dashboard.js?v=9  SyntaxError: Identifier 'PLATFORM_FEE_RATE' has already been declared
pricing.js?v=2    SyntaxError: Identifier 'PLATFORM_FEE_RATE' has already been declared
```

**Root cause.** Classic `<script>` files share ONE global lexical scope. A second
top-level `const` of the same name is a SyntaxError, and the browser discards
**that entire file**. Commit `2d0bb47` ("platform fee 12% -> 8%") added
`const PLATFORM_FEE_RATE` to `app.js`, which loads on all 11 pages and always
first. `dashboard.js:21` and `pricing.js:80` already declared it. Both died.

The deployed files are byte-identical to the repo and each parses fine alone —
which is why nothing caught it. The bug only exists in combination.

**Blast radius.** Exactly two pages, and they are the two that matter after the
sale: the buyer cannot see commissions, review bids, or accept a maker; the maker
cannot see their bids. The whole post-commission workflow is unreachable. Live
for ~2 weeks.

**Why eight security audits missed it.** Every prior check tested files in
isolation, or tested HTTP responses. Nothing had ever executed a page's scripts
*together*, which is the only way this is visible.

**Fix (applied locally, NOT deployed).** `app.js` keeps the declaration; the two
page-specific files consume it:

```js
const FEE_RATE = typeof PLATFORM_FEE_RATE === "number" ? PLATFORM_FEE_RATE : 0.08;
```

Cache-bust bumped (`dashboard.js?v=10`, `pricing.js?v=3`) — without that the fix
is a no-op for returning visitors.

**New regression test: `tests/page-scripts.test.js`.** Loads each page's own
scripts into one V8 context in document order, as a browser would. Pinned to the
known-bad case: it FAILS on the pre-fix tree (2 collisions) and passes after.

```
$ node tests/page-scripts.test.js
  PASS  11 pages: no top-level declaration collisions
```

---

## 2. The armed bid gate — PROVEN, first time

Standing instruction had been not to arm it; armed twice under a shell `trap` that
disarms on any exit, and confirmed `false` afterwards.

**The decisive control pair** — same request, only the flag differs:

| | result |
|---|---|
| gate OFF, maker with profile + NO subscription bids | **HTTP 201** — bid created |
| gate ON, *identical request* | **P0001** `a maker subscription is required to bid` |

**The paywall's three branches, all correct:**

| caller | outcome |
|---|---|
| own bid, no maker profile | P0001 `set up a maker profile before bidding` |
| own bid, profile, no subscription | P0001 `a maker subscription is required to bid` |
| own bid, profile + active subscription | **HTTP 201** |

**The anonymous oracle (migration 032) is CLOSED.** Two accounts identical except
for a subscription, probed anonymously with the published key, gate armed:

```
OWNER (profile + ACTIVE sub)  -> 401 42501 "new row violates row-level security policy"
D     (profile + NO sub)      -> 401 42501 "new row violates row-level security policy"
```

Byte-identical. Billing state is not observable. Migration 032 can stop being
"verified by inspection only".

**Residual, and why neither is a finding:** an anon probe can still distinguish
*no maker profile* (P0001 profile message) and *recently bid* (throttle message).
Both facts are already world-readable by design — `maker_profiles` and `bids` are
public SELECT. Nothing leaks that a plain `GET` does not already give.

---

## 3. verify-security.sh had a false-critical mode — fixed

The full run reported:

```
FAIL  AN EDGE FUNCTION REFLECTS ANY ORIGIN — mark-shipped returned the attacker's own origin (or *)
```

**It is not true.** 125 follow-up probes (15 targeted, 40 parallel, 10 rounds over
all 7 browser-called functions) all returned the correct closed set. The `*` came
from the **Supabase gateway** answering a preflight instead of the function — rare,
transient, and cleanly distinguishable:

```
function answers:  HTTP 200, vary: Accept-Encoding, Origin   ACAO = closed set
gateway answers:   HTTP 401, vary: Accept-Encoding           ACAO = *
```

Check #43 could not tell them apart — and worse, treated `*` as a **critical** in
the hostile-origin branch while **accepting it as a pass** in the reachability
branch. The same blip could read as either.

**Fixed:** #43 now scores only replies the function itself answered (200 + `Origin`
in `vary`), retries up to 3× while the gateway is answering, and reports
"THIS CHECK PROVED NOTHING" rather than a false critical if it never gets one. `*`
is no longer accepted anywhere.

Control-tested against three local servers — the discipline the check itself
demands:

| server behaviour | verdict |
|---|---|
| correct closed set | PASS |
| reflects any origin | **FAIL — real critical, still caught** |
| gateway-style 401 + `*` | **FAIL — "proved nothing"**, not a false critical |

---

## 4. Subscriptions — full lifecycle exercised live

Test mode. Both charges refunded, both customers deleted, 0 subscriptions remain.

| step | assertion | result |
|---|---|---|
| checkout session (UI) | makers.html button → edge fn → real Stripe Checkout | ✓ `cs_test_a1dTeg…` |
| **negative control** | subscription for a NON-allowlisted account | **no grant**, no credits row, no ledger movement |
| — its delivery | `pending_webhooks=0`, `billing_reason=subscription_create` | ✓ the refusal was real, not a missed delivery |
| **positive control** | subscription for the allowlisted account | balance **1 → 11**, one grant row keyed on `in_1U9VqS…` |
| `customer.subscription.updated` | mirror re-written | `legacy → hobby/active` ✓ |
| **refund → clawback** | balance **11 → 1**, revoke row on the same invoice id | ✓ |
| resend `charge.refunded` ×2 | balance 1, still exactly one revoke row | ✓ idempotent |
| cancel | mirror → `canceled`, `has_active_maker_sub` → **false** | ✓ bid right revoked |

### The renewal clawback path finally ran

The 08-18 handoff's §3 "HONEST LIMIT" was that `session.invoice` always resolved
first, so the `invoice_payments` branch had **never executed**. Creating the
subscription through the **API instead of Checkout** produces exactly the renewal
shape, and this charge had neither link the old code relied on:

```
charge.invoice                        = None      ← the 029 §5 fallback, empty
checkout sessions for its payment_intent = 0      ← nothing to resolve
GET /v1/invoice_payments              -> in_1U9VqSJyxvg6iKfncwj2BRC6   ← the only link
```

The refund clawed the credits back. **Open item #2 is closed** — the Deno fetch
plumbing around that endpoint is now exercised, not just the query by hand.

### Verified as a side effect

`STRIPE_PRICE_HOBBY/SHOP/STUDIO` deployed secrets match the real Stripe prices
($19 / $49 / $149 monthly) — confirmed by digest, previously only assumed.

---

## 5. Everything else

**Security — `verify-security.sh` 48 checks, two accounts, write probes enabled.**
47 passed; the 1 failure was §3's harness defect, not a product defect. Covers
storage enumeration, `public_jobs` column leakage and read-only-ness, bid/job/profile
bounds and throttles, shipping-address RLS (SELECT-only, no write privilege for
anon or authenticated), `mark-shipped` authz, webhook signature gating, the
subscription RPCs' default-deny, security headers and CSP. `#36` SKIPped — no
`in_progress` job to probe against.

**Frontend.** All 11 pages 200; real 404 status on an unknown path; `dashboard`,
`privacy`, `terms` `noindex`; no broken images; no CSP violations on any page;
`create.html` import map, uploader, brief field and viewer shell all intact.
`makers.js` now serves **real** commissions — the fabricated matched-jobs feed
noted in HANDOFF is fixed. Supabase is vendored (2.112.3) and connecting.

**Open, lower severity:**

1. **`robots.txt` blocks a page the sitemap advertises.** `Disallow: /create.html`,
   but `create.html` is in `sitemap.xml`, has a canonical, and is not `noindex`.
   It is the primary conversion page and currently cannot be crawled. Every other
   signal says index it; only robots.txt says no.
2. **`nulld` on the public marketplace.** `marketplace.js:82`
   `${safeText(String(job.timeline_days))}d` renders the literal `nulld` when the
   column is null, and `:177` renders `null days` in the detail panel.
   `dashboard.js` already guards this. The column is nullable and only the UI
   hard-codes `6`, so it is reachable by any direct API insert.
3. **`privacy.html` / `terms.html` are `noindex`.** Unusual — these are normally
   indexable trust pages.
4. **`config.js` has no `?v=` cache-buster** and is served
   `max-age=14400, must-revalidate`, so an edit can be up to 4h stale. Its
   `stripeKey` is **read by nothing** in the JS — dead config that has repeatedly
   cost audit time. Consider deleting the key rather than versioning the file.
5. **Type errors** (deploy fine, platform does not typecheck): `video-job-poller`
   2× TS2345 (supabase-js generic variance, cosmetic), `video-worker-proxy` 3×
   TS18047 `'user' is possibly null` — **confirmed false positives**: `runId` is
   only set inside a block where `user` is already narrowed, so `refundStart`'s
   guard makes them unreachable. Narrowing is just lost across the closure.

---

## 6. State after this run

| | |
|---|---|
| `platform_flags.bid_requires_subscription` | **false** (asserted in the cleanup migration) |
| `generation_credits` balance | **1** (baseline) |
| `credit_ledger` | 9 rows; new ids 12 (+10 grant) and 13 (−10 revoke) net to zero, kept as audit trail |
| `sum(delta) == balance` | 1 == 1 ✓ |
| `maker_subscriptions` | `legacy` / `active`, sentinel customer, nulls — restored |
| jobs / bids / maker_profiles / auth.users | 2 / 0 / 1 / 5 — all back to baseline |
| Stripe | 0 subscriptions, both test charges refunded, both customers deleted |

Cleanup migration: `supabase/migrations/20260828200000_cleanup_full_test_suite_2026_08_28.sql`.
It asserts the gate is disarmed and that the ledger still sums to the balance,
and raises if either is wrong.

---

## 7. Still open

1. **Deploy the §1 fix.** The dashboard is broken in production right now.
2. Billing dunning: `has_active_maker_sub()` still lets `past_due` bid; "if all
   retries fail" must be cancel-or-mark-unpaid (dashboard setting, no API write).
3. Three separate Stripe **products** for self-serve plan switching — the portal
   rejects three monthly prices on one product. Cheap now at zero subscribers.
4. Before arming the gate for real: re-run migration 030's backfill. Never
   grandfather by a `created_at` cutoff — `maker_profiles.created_at` is
   client-writable.
5. Launch steps unchanged: `STRIPE_SECRET_KEY=sk_live_…`, re-create the webhook
   destination in live mode (all seven events), `supabase secrets unset
   TEST_MODE_ALLOW_EMAILS`.

## 8. Do not re-flag

Stripe test mode pre-launch; world-readable bids; security-definer lints on
`RETURNS TRIGGER` functions; the static CORS origin as a reflection vulnerability
(#43 now proves continuously that it is not one, and no longer cries wolf about it).
