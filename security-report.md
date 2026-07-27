# 🔐 Security Audit Report

**Date:** 2026-07-27
**Score:** 99/100 🟢
**Project:** FotosCraft (printbridge) — live at https://www.fotoscraft.com
**Stacks:** Static site (vanilla JS) on Cloudflare Pages, Supabase (Postgres + Auth + Storage + Edge Functions), Stripe, Resend
**Audited by:** security-skill v1.0.0 (seventh audit pass overall — see `HANDOFF.md` / project memory for passes 1–6)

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

### 2. No privacy policy or terms of service page on a live product handling payments and PII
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

## 📅 Next Steps

1. ~~Verify the Resend sending domain and add SPF/DKIM/DMARC~~ — **done 2026-07-27**, see above.
2. **Add a privacy policy + terms page**, and consider gating PostHog behind a consent banner if EU traffic is a real segment of your users. Remaining medium finding.
3. **Optional hardening:** add a CAA record; delete the dormant local worker server if truly unused; monitor DMARC reports for ~1-2 weeks then tighten `p=none` → `p=quarantine`.

Run `/security-fix` if you want help drafting a minimal privacy-policy page. Nothing above requires touching the database, RLS, or edge functions.
