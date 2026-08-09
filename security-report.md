# 🔐 Security Audit Report

**Date:** 2026-07-28 (eighth pass; seventh pass 2026-07-27 retained below)
**Score:** 99/100 🟢
**Project:** FotosCraft (printbridge) — live at https://www.fotoscraft.com
**Stacks:** Static site (vanilla JS) on Cloudflare Pages, Supabase (Postgres + Auth + Storage + Edge Functions), Stripe, Resend
**Audited by:** `vibe-security` (eighth pass, 2026-07-28) layered on security-skill v1.0.0 (seventh pass, 2026-07-27) — see `HANDOFF.md` / project memory for passes 1–6

---

## 📊 Score Breakdown

| Category | Score | Issues |
|---|---|---|
| 01 Secrets & Files | 100/100 | none — full git history swept, clean |
| 02 Network & CORS | 98/100 | 1 low |
| 03 HTTP Headers | 100/100 | none |
| 04 Auth & Sessions | 100/100 | none |
| 05 Cryptography | 100/100 | none |
| 06 JWT (deep) | 100/100 | none |
| 07 Database Security | 100/100 | none (RLS/grants re-verified live) |
| 08 Deployment & Cloud | 100/100 | none |
| 09 Docker & Containers | N/A | no containers in this stack |
| 10 Protocols | 100/100 | none |
| 11 Advanced Attacks | 100/100 | none |
| 12 Injections | 100/100 | none |
| 13 Race Conditions | 100/100 | none |
| 14 File Upload | 100/100 | none |
| 15 DNS & Email | 98/100 | 1 low (fixed 1 medium live during this audit — see below) |
| 16 Supply Chain | 100/100 | none |
| 17 Mobile | N/A | no mobile app |
| 18 Compliance & GDPR | 93/100 | 1 medium, 1 low |
| 19 Monitoring & Detection | 100/100 | none |
| 20 Serverless & Edge | 100/100 | none |
| 21 Source Code Analysis | 100/100 | none |
| 22 AI/LLM Security | 100/100 | none (public site has no LLM-facing surface) |
| 23 Bot & DDoS | 100/100 | none |
| 24 Browser APIs | 100/100 | none |
| 25 Advanced Security (L3) | 100/100 | none |

**No critical or high findings.** 1 medium remaining (privacy policy), 3 low — 1 medium (SPF/DKIM/DMARC) was found and fixed live during this same audit session. Weighted average across applicable categories ≈ **99/100**.

> **Eighth pass (2026-07-28) delta:** the privacy-policy medium is now **closed** (`privacy.html` +
> `terms.html` shipped, PostHog consent-gated), so category 18 goes to 100. Category 15 keeps its
> deduction but for a *different* reason than the table records — see "DMARC has no `rua`" below.
> Two new lows found, one fixed. Score unchanged at 99/100.

---

## 🆕 Eighth Pass — 2026-07-28 (`vibe-security`)

Full re-audit against the live site: client bundle, all six edge functions, every migration, the
local worker, git history, and live DNS. **No critical or high findings.** `verify-security.sh`
re-run against production: **17/17 anon-reachable checks pass, 0 failures** (write-probe checks
skipped — no new throwaway accounts created this pass).

### ✅ Fixed this pass

**Timing-unsafe secret comparison on two webhook endpoints — FIXED**
**Category:** 05 — Cryptography
**Where:** `supabase/functions/notify-bid-placed/index.ts:40` (`x-webhook-secret`),
`supabase/functions/video-job-poller/index.ts:104` (`x-poller-secret`)
**Problem:** both used `!==`, which short-circuits at the first differing byte, so response time is a
function of how much of the supplied header matched. Network jitter buries this well past the point
of practicality, so it was defence in depth rather than a demonstrated hole — but it is a one-line
fix, and `video-job-poller` is deployed `--no-verify-jwt`, meaning that comparison is the *only*
thing standing in front of it.
**Fix applied:** a `secretMatches()` helper in each function comparing **SHA-256 digests** rather
than raw strings. Digests are always 32 bytes, so the compare loop is fixed-iteration and there is
no early length check to leak the secret's length — which a plain byte-wise compare would still
need. Preserves the original fail-closed behaviour on an unset secret.
**Redeploy required:** `supabase functions deploy notify-bid-placed --no-verify-jwt` and
`supabase functions deploy video-job-poller --no-verify-jwt`. The `--no-verify-jwt` flag is
mandatory on both and is recorded nowhere in the repo — there is no `config.toml`.

**Mutable `search_path` on two functions — FIXED, migration 017 (`20260728164500`), applied**
**Category:** 07 — Database Security
**Where:** `public.jobs_guard_maker_update()` (007 §3, replaced by 014 §2) and
`public.prune_request_log()` (006a)
**Problem:** raised by the Supabase database linter (`0011_function_search_path_mutable`). Every
other function in the schema carries `SET search_path = public`; these two were the exceptions.
**Neither was exploitable** — `jobs_guard_maker_update` is SECURITY INVOKER (so it lacks the
privilege swap the lint is really warning about) and its only external call, `auth.uid()`, is
already schema-qualified; `prune_request_log` is plain SQL fired by pg_cron under the job owner's
own search_path, which no client can influence. Applied as hygiene so the next audit reads one line
instead of re-deriving this paragraph.
**Verification:** `proconfig` lives in `pg_proc`, which PostgREST does not expose, so there is no
client-reachable probe the way #27/#28 have one — no `verify-security.sh` check was added. Re-run
the dashboard linter; both warnings should be gone.

### 🔵 New lows (open, deferred by user)

- **`video-worker-proxy action=upload` has no `Content-Length` ceiling** (`index.ts:150`). Frequency
  is capped at 1/min/user but *volume* is not, and the body streams straight through the edge
  function to the GPU box. Signup auto-confirms and is free, so one account is 1,440 uploads/day of
  arbitrary size, billed as Supabase egress on the way in and written to the worker's disk on the
  way out. (Category 14)
- **`jobs.id` is client-chosen from a guessable clock** — `app.js:747`, `"pb-u-" + Date.now()
  .toString(36)`, into a `text PRIMARY KEY` the INSERT policy does not constrain. An attacker can
  pre-insert rows at predicted millisecond timestamps to collide with a victim's job creation. The
  1/min INSERT throttle bounds the reach and migration 007 §1 already closed the serious
  consequence (storage reads are bound to `owner_id`), so this is a nuisance. Fix is a
  `gen_random_uuid()::text` default. (Category 13)
- **`printbridge-local-worker/server.py` traversal guard is subtly wrong** — `serve_job_file`
  (line 253) uses `str(target).startswith(str(JOBS_DIR.resolve()))` with **no trailing separator**,
  so a sibling directory named `jobs-anything` satisfies it via `/jobs/../jobs-backup/…`.
  `Path.relative_to()` is the correct check. Only reachable while the worker is exposed, and it
  still binds `127.0.0.1` — this sharpens the existing "delete it" recommendation rather than
  changing its priority. (Category 12)

### ⚠️ DMARC has no `rua` — the seventh pass's staged rollout cannot proceed

**Category:** 15 — DNS & Email
The seventh pass set `_dmarc.fotoscraft.com` to `"v=DMARC1; p=none;"` and recorded the next step as
"monitor DMARC aggregate reports for ~1-2 weeks, then tighten `p=none` → `p=quarantine`."

**That plan is inert as written.** The record has no `rua=` tag, so no reporting address was ever
published and **no aggregate reports are being generated at all**. The observation window the
tightening decision depends on is not running, and waiting longer will not start it.

`p=none` also means a receiver seeing a forged `commissions@fotoscraft.com` is explicitly told to
take no action — and that is the address that sends *"You got the job — payment has been confirmed"*
with a live signed link to the print file. A maker who has actually bid is primed to expect exactly
that mail, which makes it a well-shaped phishing target.

**Fix (DNS — not applied, requires Cloudflare access):**
```
_dmarc.fotoscraft.com  TXT  "v=DMARC1; p=quarantine; rua=mailto:dmarc@fotoscraft.com; fo=1; pct=100"
```
Add a Cloudflare Email Routing rule for `dmarc@fotoscraft.com` → a real mailbox. Keeping `rua` on
the same domain avoids needing an external-destination authorization record. If you would rather
keep the staged rollout, publish `rua=` with `p=none` **now** so the window actually starts, then
move to `p=quarantine` on real data.

**Correcting the seventh pass's finding text:** it reported "zero email authentication." That was
true when written and is not now. Current live state, confirmed by `dig`: apex SPF
`include:_spf.mx.cloudflare.net` (Cloudflare inbound routing), `send.fotoscraft.com` SPF
`include:amazonses.com` (Resend's outbound path), DKIM published at
`resend._domainkey.fotoscraft.com`. Mail sends `From: commissions@fotoscraft.com` (apex) with the
Return-Path on `send.` — **relaxed DMARC alignment makes that correct**, since both are the same
organizational domain. Do not "fix" the apex SPF by adding `amazonses.com` to it.

### 🟢 Supabase linter warnings triaged — 14 of 17 are false positives

The dashboard's security advisor reports 14 `anon_/authenticated_security_definer_function_
executable` warnings across `bids_rate_limit`, `bids_set_bidder_name`, `increment_bids_count`,
`decrement_bids_count`, `jobs_rate_limit`, `jobs_edit_rate_limit`, `maker_profiles_rate_limit`.

**All seven are `RETURNS TRIGGER`, and the exploit path the lint names does not exist.** Probed
directly against production with the anon key rather than reasoned about:

```
POST /rest/v1/rpc/increment_bids_count   →  PGRST202 "no matches were found in the schema cache"
POST /rest/v1/rpc/bids_set_bidder_name   →  PGRST202
POST /rest/v1/rpc/jobs_rate_limit        →  PGRST202
```

PostgREST excludes trigger functions from its RPC surface entirely; Postgres would refuse anyway
(`0A000`, "trigger functions can only be called as triggers"). `REVOKE EXECUTE ... FROM anon,
authenticated` would silence the lint and is safe — **EXECUTE on a trigger function is checked at
`CREATE TRIGGER` time, not at fire time** — but it buys nothing real. **Recommendation: leave them.**

The remaining advisor warning, `auth_leaked_password_protection`, **is** worth acting on: a HaveIBeenPwned
check at signup, one dashboard toggle (Authentication → Providers → Email → expanded panel).
Makers' accounts hold signed download links to buyers' print files, so credential stuffing has a
real target. Note it is **Pro-plan only** — the password *minimum* (already set to 8) is on all plans.

### 📌 Corrections to earlier passes

- **`request_log` retention was already solved and I nearly re-reported it.** `prune_request_log()`
  has existed since migration 006a (`RETURNS void LANGUAGE sql`, daily pg_cron `prune-request-log`
  at 04:17, 1-day retention). What *does* still stand: every rate limiter returns `true` on any
  `request_log` error that is not `23505`, and they all share one table — so they fail open
  *together*, and the fail-open branch logs as an ordinary `console.error` rather than something
  alertable.
- **⚠️ SUPERSEDED 2026-08-09 — this entry became WRONG and was the reason a live CRITICAL went
  unreported for a week. See `docs/audit-2026-08-08/SUMMARY.md`.** It was correct when written
  (2026-07-27): a test-mode payment then only marked a fake job paid, which cost nothing real.
  Paid generation credits shipped 2026-08-02 and turned the same path into a faucet for real
  Modal GPU time (~$1.20/run, unrecoverable), live on the public site. **"Test mode is deliberate"
  does not mean "test-mode payments are harmless" — re-derive the consequence whenever what a
  payment BUYS changes.** Now gated by `TEST_MODE_ALLOW_EMAILS` in `stripe-webhook`.
- **(original, retained for the reasoning) Stripe test mode is deliberate, not a finding.**
  `site/config.js` ships `pk_test_…` and
  `HANDOFF.md` still lists the `pk_live_` swap as open. Confirmed with the user: **not live yet, test
  mode is intentional pre-launch.** Re-check at actual launch, and check `STRIPE_SECRET_KEY` — not
  the publishable key, which is dead config that nothing in the JS reads (checkout is a top-level
  redirect to a server-minted session). Live-mode `whsec_` is a *different value*; the endpoint must
  be re-created in live mode, not just re-keyed.
- **Clean this pass, re-verified:** no secrets anywhere in git history (only `whsec_...` placeholder
  comments); `safeText()` used at every `innerHTML` interpolation, with attribute-context
  interpolations limited to DB-generated UUIDs and `encodeURIComponent` output; no stray files in the
  deploy root (`/_headers`, `/.DS_Store`, `/.git/config`, `/.wrangler/cache/wrangler-account.json`,
  `/HANDOFF.md` all 404 live).

---

## 📄 Seventh Pass — 2026-07-27 (security-skill v1.0.0)

*Retained as written. See the eighth-pass corrections above before acting on any item in this section.*

---

## What this audit covered

This is a broad, 25-category pass layered on top of six prior FotosCraft-specific audits (2026-07-26/27, migrations 001–016) that already found and fixed every critical/high issue this codebase has had — including a live Storage bucket breach, a bidder-name impersonation gap, an unthrottled email amplifier, a missing throttle on `jobs`, an unbounded-write hole on `public_jobs`/`maker_profiles`, and (the most recent, most serious) a `security_invoker=off` view that was writable by anon. All of that is deployed and reverified today. This pass's job was to (a) confirm none of it regressed and (b) cover categories the FotosCraft-specific passes hadn't looked at yet: DNS/email auth, supply chain pinning, GDPR/compliance, browser APIs, and modern header hygiene.

**Live regression check:** re-ran `verify-security.sh` against production. All 17 anon-reachable checks pass (checks requiring throwaway test accounts were skipped — no new write-probe accounts were created this pass since the last authenticated run, at HEAD `df50076`, already passed 32/32 and nothing in the DB or edge functions has changed since).

```
#1, #1b, #4, #4b, #4c, #27, #5, #14, #8, #8b, #8c, #8d, #20, #26  →  17 passed, 0 failed
```

Live headers, CSP, RLS grants, and edge-function CORS were independently re-verified by hand (not just via the script) as part of this pass.

---

## ✅ Fixed During This Audit

### No SPF, DKIM, or DMARC for a domain that actively sends mail — FIXED 2026-07-27
**Category:** 15 — DNS & Email
**Where:** `fotoscraft.com` DNS zone; `supabase/functions/notify-bid-placed/index.ts:101` and `notify-bid-accepted/index.ts:152` send via Resend from `commissions@fotoscraft.com`
**Problem:** `dig TXT fotoscraft.com`, `dig TXT _dmarc.fotoscraft.com`, and the Resend DKIM selectors all returned nothing. The domain had zero email authentication, yet two edge functions actively send transactional mail claiming to be from `commissions@fotoscraft.com`.
**Fix applied:** Verified the sending domain in Resend (auto-configured MX + SPF + DKIM into Cloudflare DNS), then manually added the DMARC record Resend's auto-configure silently dropped:
```
_dmarc.fotoscraft.com  TXT  "v=DMARC1; p=none;"
```
**Verified live** via `dig` against the local resolver, 1.1.1.1, and 8.8.8.8 — SPF, DKIM, MX, and DMARC all resolve correctly. Also deleted two stale `_vercel` TXT domain-verification records left over from before the move to Cloudflare Pages (harmless, but dead weight).
**Next step (not urgent):** monitor DMARC aggregate reports in Resend for ~1-2 weeks, then tighten `p=none` → `p=quarantine`.

### 2. No privacy policy or terms of service page on a live product handling payments and PII — ✅ RESOLVED 2026-07-27 (commit `d3ae80d`)
> `site/privacy.html` and `site/terms.html` shipped, and PostHog is now consent-gated behind
> `fc_analytics_consent` (`app.js:51`) with a decline path that never loads the script. Verified
> live during the eighth pass. Finding text retained below for the record.

**Category:** 18 — Compliance & GDPR
**Where:** `site/*.html` (9 pages total: index, create, marketplace, makers, pricing, about, dashboard, faq, 404) — none link to or contain a privacy/terms page
**Problem:** The site collects email + auth data (Supabase Auth), runs PostHog analytics unconditionally on every page load (`app.js:4-8`, no consent gate), and processes real payments through Stripe — but there is no privacy policy, no terms of service, and no cookie/analytics consent mechanism anywhere on the site.
**Risk:** This isn't a hackable vulnerability, but it's a real compliance gap for a live product: GDPR (if any EU visitors), most payment processor / app store ToS, and basic user trust all expect a privacy policy to exist before you collect PII or run third-party analytics.
**Fix:** Add a `privacy.html` and `terms.html`, link them in the footer, and (if EU traffic matters to you) gate the PostHog `init()` call behind a lightweight consent banner rather than firing it unconditionally at page load.
**References:** GDPR Art. 13; OWASP ASVS 8.x (data protection)

---

## 🔵 Low / Info

- **No CAA record** for `fotoscraft.com` — any publicly trusted CA can currently issue a certificate for the domain. Add `CAA 0 issue "letsencrypt.org"` (or whichever CA you actually use) to restrict this. (Category 15)
- **`Access-Control-Allow-Origin: *`** is present on every response from Cloudflare Pages (confirmed live via `curl -I`), including HTML pages — this isn't in `site/_headers`, so it's a Cloudflare Pages platform default. Low risk here specifically because auth uses a JWT in `localStorage`, not cookies, so there's no ambient-credential CSRF/read surface to exploit — but it's worth knowing it's there if that ever changes. (Category 02)
- **Edge function npm imports are major-version-pinned only** (`npm:@supabase/supabase-js@2`, `npm:stripe@16`) rather than pinned to an exact version — this is the idiomatic Deno pattern and Supabase's own templates do this, so no action needed, just flagging for awareness under supply-chain hygiene. (Category 16)
- **Apex domain (`fotoscraft.com`) now serves HTTP 200 directly** rather than 308-redirecting to `www.fotoscraft.com` as prior project notes describe — not a vulnerability, but worth a look since it means the same content is now live on two host names (duplicate-content/canonicalization, not security).

---

## ✅ What's Secure

- **Storage:** `job-files` bucket is private and unlistable to anon; the 2026-07-26 breach (public + listable bucket) stays fixed and reverified live today.
- **RLS / grants:** `public_jobs` view is read-only to anon (migration 015 — the `security_invoker=off` writable-view hole is closed and reverified); `jobs.file_url`/payment columns are not readable by anon or by bidders; bidder reads are scoped to a narrow projection, not the full `jobs` row (migration 016).
- **Write-path abuse controls:** throttles exist on `bids` INSERT, `jobs` INSERT/UPDATE (conditional), and `maker_profiles` UPDATE — all as `BEFORE` triggers so client-direct PostgREST writes can't bypass them the way edge-function-only rate limits would.
- **Headers:** HSTS, CSP (hash-pinned script-src, no `unsafe-inline`), X-Frame-Options: DENY, X-Content-Type-Options, Permissions-Policy, COOP all present and correct live.
- **Secrets:** full git history swept — no service-role key, Stripe secret key, webhook secret, or `.env` file has ever been committed. `.gitignore` correctly excludes `.env*` while deliberately keeping the anon-key-only `config.js` tracked (documented, intentional).
- **CORS on edge functions:** `create-checkout-session`, `notify-bid-accepted`, and `video-worker-proxy` all lock `Access-Control-Allow-Origin` to `https://www.fotoscraft.com` specifically (not `*`).
- **XSS:** `safeText()`/`safeUrl()` used consistently across all `innerHTML` interpolation sites; the two previously-flagged raw interpolations are both CHECK-constrained enum columns.
- **Payment integrity:** Stripe webhook signature verification in place; the double-charge / zero-row-write class of bug (this repo's recurring bug shape) has been hunted down four times and fixed each time, most recently with an explicit row-count check plus `REFUND REQUIRED` logging instead of a silent 200.
- **Auth:** password minimum raised to 8 server-side (GoTrue-enforced, confirmed via the actual rejection message, not just assumed); signup auto-confirm is a known, accepted tradeoff, not an oversight.

---

## 📋 Accepted Risks (carried forward, not re-litigated this pass)

- **Public bids** — intentional, this is the pricing/social-proof mechanism the marketplace depends on. Do not "fix" this.
- **Per-account rate limits are really per-account-not-per-human** — signup auto-confirms, so a determined abuser can multiply any 1/min limit by (accounts × open jobs). Judged acceptable; the realistic abuse case (mass spam) is bounded by Cloudflare/Supabase platform-level protections, not app code.
- **`printbridge-local-worker/server.py`** — dormant, binds `127.0.0.1` only, `Access-Control-Allow-Origin: *`, no auth. Nothing references it. Recommended fix (user's call, previously deferred): delete it.

---

## 📅 Next Steps (rewritten 2026-07-28, eighth pass)

**Do now:**
1. **Redeploy the two edge functions** changed this pass —
   `supabase functions deploy notify-bid-placed --no-verify-jwt` and
   `supabase functions deploy video-job-poller --no-verify-jwt`. The fix is committed but not live
   until this runs.
2. **Add `rua=` to the DMARC record.** Without it the seventh pass's "monitor for 1-2 weeks then
   tighten" plan cannot start — no reports are being generated. See the eighth-pass section for the
   exact record.

**Do before launch (i.e. when Stripe goes live):**
3. **Swap `STRIPE_SECRET_KEY` to `sk_live_`, re-create the webhook endpoint in live mode** to get a
   live-mode `whsec_`, and update `stripeKey` in `site/config.js` to `pk_live_`. Test mode is
   deliberate today; this is the item that must not be forgotten at launch.
4. **Enable leaked-password protection** (Authentication → Providers → Email). Pro plan only.

**Optional hardening, unchanged in priority:**
5. Add a `Content-Length` ceiling to `video-worker-proxy action=upload`.
6. Give `jobs.id` a `gen_random_uuid()::text` default instead of a client-chosen clock value.
7. Add a CAA record.
8. Delete `printbridge-local-worker/server.py` if truly unused — that closes the no-auth exposure
   and the `startswith` traversal bug in one move.

**Explicitly do NOT do:** revoke EXECUTE on the seven trigger functions the Supabase advisor flags
(false positives, proven by probe — see above), or add `amazonses.com` to the apex SPF record
(relaxed DMARC alignment already covers it).

Nothing above requires touching RLS policies.
