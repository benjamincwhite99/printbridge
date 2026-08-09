# Security audit — 2026-08-08/09

Ninth pass. Five parallel read-only agents, then a serialized fix pass.
**All fixes are DEPLOYED** (commits `6d77f79`, `1ac4206` on `main`).

Full per-agent reports are the other files in this directory. `BRIEFING.md` is the
scoping document they were given — reuse it, it front-loads the known false positives.

---

## The two criticals, and why they compound

Both are about the same thing: **a reconstruction is ~37 min of Modal A100 time and
~$1.20 of real money that cannot be clawed back once spent.**

### ① Test-mode Stripe minted credits that buy real GPU time

Production drove a Stripe **sandbox**. Confirmed against the live account rather than
inferred: the only connected account is `acct_1Tii5AJyxvg6iKfn` "PrintBridge sandbox",
`livemode:false`, and its recent sessions carry
`success_url: https://www.fotoscraft.com/create.html?credits=success` with
`metadata.kind=credits` and `payment_status:"paid"`.
`grep -rn livemode supabase/functions/` returned **zero hits** — no mode gate existed.

So: any visitor signs up → "Buy model credits" on `create.html` → test-mode Checkout →
`4242 4242 4242 4242` → credits in the **production** database → real Modal spend.

**Why eight prior passes missed it.** They didn't. The eighth pass (2026-07-27) explicitly
noted that a test `sk_` makes `4242…` yield `payment_status:"paid"` — and correctly scoped
the consequence to "hires a maker for free", because that was the whole consequence *then*.
Paid credits shipped 2026-08-02 (`4e64483`). The standing note "test mode is deliberate,
do not re-report" then actively suppressed the finding.

> **The transferable lesson: a risk decision is scoped to what the system did when it was
> made. When you change what a payment BUYS, re-derive every decision that referenced
> payments — do not just check whether the decision is still recorded.**

### ② A rejected run refunded its own credit, forever

Three hops, all deliberate individually:

1. Quality gate: `min_score_deliver: 40` (`omegaworker/src/omegaworker/quality.py:67`)
2. Worker reports a completed-but-rejected run as `status: "failed"`
   (`omegaworker/modal_web.py:255`) — its comment says this is on purpose *so the poller
   refunds*
3. Poller refunds every `failed` run (`video-job-poller/index.ts:362`)

Nothing counted failures per account: no consecutive-failure brake, no refund-rate cap, no
per-user daily run cap. Credits were therefore never actually spent. Feed it a dark, glossy
or textureless subject and every $1.20 run refunds itself, bounded only by the 200/day
platform cap (~$240/day, ~$7,200/month) — which also 503s every paying customer once hit.

This was **also the honest-customer exposure**: anyone with a genuinely hard subject
retried free forever. The economics inverted for exactly the users who retry most.

**Neither agent alone could have found this.** Hop 2 lives in a *different repo*
(`~/Documents/Codex/2026-06-12/omegaworker-v05`); the chain is invisible from `printbridge`.

### Compounding

① removes the need to pay. ② removes the need to spend. Together: **$0 → unlimited GPU.**

No external abuse occurred — every Stripe session traces to the owner's own address or the
`+fcbuyer2` / `+fcmaker2` E2E accounts.

---

## Disproven — do not re-derive

**A client cannot request a more expensive run.** `POST /api/jobs` (`modal_web.py:410`)
reads only `input_path` and `run_id`. `tier`, `surface` and everything else in the
forwarded body are ignored, and every cost knob (48 frames, 2M triangles, GPU type,
timeout) is a server-side constant. Run cost is fixed at ~$1.20 —
**the only lever a client has is run COUNT**, which is what ① and ② unlocked.

---

## What shipped

| Fix | Where |
|---|---|
| Per-account test-mode allowlist (replaced a global boolean) | `stripe-webhook` + `TEST_MODE_ALLOW_EMAILS` |
| Automatic refunds capped at 5 / 24h | migration `20260808000000` |
| `DAILY_USER_JOB_CAP = 6` started runs per account | `video-worker-proxy` |
| Chargeback / dispute clawback | migration `20260808010000` + webhook branch |
| `checkout.session.async_payment_succeeded` handled | `stripe-webhook` |
| Blind SSRF: `input_path` origin pinned; `{...parsed}` → 3-key allowlist | `video-worker-proxy` |
| `tier` whitelisted (a bad value disarmed the daily cap) | `video-worker-proxy` |
| `status` / `file` actions rate-limited | `video-worker-proxy` |
| Worker tunnel URL no longer returned in 502s | `video-worker-proxy` |
| `notify-bid-accepted` requires `accepted_bid_id === bidId` | `notify-bid-accepted` |
| Double-checkout claimed via `stripe_session_id` (+ `bidId` equality test) | `create-checkout-session` |
| Raw Stripe exceptions no longer returned to clients | `create-checkout-session` |
| `price` / `days_estimate` coerced, not interpolated | `notify-bid-placed` |
| 12% platform fee actually charged, and shown in the accept modal | `create-checkout-session`, `dashboard.js` |

**The fee was promised by `terms.html:73` and charged by nothing** — every commission ran
at a negative take rate (0% take, minus Stripe's 2.9% + $0.30). It is now a second line
item computed server-side from `bid.price`, and the accept modal shows the breakdown so the
buyer sees it where they decide rather than only on the Stripe page.

### One bug found while fixing another

`refundCredit` in the poller checked only `error` and ignored the RPC's **return value**, so
a refused refund logged success *and* emailed "your model credit has been returned". It now
returns a boolean and all three email sites branch on it.

That is the **fifth** instance in this repo of the same shape — a write that succeeded
without checking what it did (see also: `bids_count` never incrementing, `maker_profiles`
never saving, the webhook double-charge, the `paid_at` zero-row match).
**When a call's effect matters, check the effect, not the absence of an error.**

---

## A false positive worth studying

An agent reported HIGH: "`jobs.file_url` is owner-writable and `stripe-webhook` signs it
with the service role → signed URL to any object." **Void** — `stripe-webhook:338-346`
requires `rawPath.startsWith(owner_id + "/")` *and* no `..` path segment, under a 24-line
comment naming that exact attack. Shipped in the 2026-07-27 pass.

The agent's own diagnosis when challenged: *"I audited the column and the sink but never
opened the line joining them."*

> **Generalisable: many controls in this codebase live in the EDGE FUNCTIONS, not in SQL.
> A migrations-only RLS audit will manufacture false positives. Before reporting a missing
> control, open the code that would contain it.**

---

## Still open

1. **Subscribe the reversal events** on endpoint `we_1Tz3QPJyxvg6iKfnuW8EbFCr`:
   `charge.refunded`, `charge.dispute.created`, `checkout.session.async_payment_succeeded`.
   The clawback code is deployed but Stripe does not deliver these — **it never runs and
   never errors, so it looks healthy while doing nothing.**
2. **The new poller failure path is unobserved.** A real job started cleanly after deploy
   (so the SSRF prefix check accepts genuine signed URLs), but `refundCredit`'s boolean
   return and the reworded emails only exercise when a run fails or is quality-rejected.
3. **Deferred, both LOW:** forward-only `jobs.status` (belongs inside
   `jobs_guard_maker_update`, delicate), and revoking default `anon`/`authenticated` TABLE
   grants — explicitly **not** exploitable (RLS holds on all nine tables), and migration 015
   caused an outage doing exactly this. `public_jobs` SELECT must survive any such change.

## Environment facts

- `supabase db push`, `secrets set`, and `secrets unset` are **hard-blocked by the Claude
  Code auto-mode classifier** and do not clear on retry. Hand them to the user.
- Deno is not installed; syntax-check edge functions with
  `node --experimental-strip-types --check <file>`.
- `stripe-webhook`, `notify-bid-placed`, `video-job-poller` **must** deploy with
  `--no-verify-jwt` or they start 401ing.
