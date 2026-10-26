# FotosCraft Handoff

Last updated: 2026-06-23.

## Summary

FotosCraft is a live 3D print commissioning marketplace at **fotoscraft.com** (redirects to **www.fotoscraft.com**), deployed on **Cloudflare Pages** (deploy root `site/`, auto-deploys from `main`). Static multi-page site (vanilla JS, no framework) + Supabase backend + local TripoSR worker. The site is fully branded, SEO-ready, security-hardened, and one step from launch.

> **Hosting note (2026-07-30):** the rest of this document still says Vercel in places. It
> moved to Cloudflare Pages; the stale `_vercel` TXT records were deleted (see
> `security-report.md:220`). Treat "Vercel" below as historical.

**Payments are verified working end to end as of 2026-07-30.** The Stripe webhook is
registered and enforcing signatures, and a full sandbox purchase drove the job to
`in_progress` and mailed the maker a signed download link. See
`docs/E2E-VERIFICATION-2026-07-30.md`.

**Remaining user action before real payments work:**
1. Go live in Stripe: set `STRIPE_SECRET_KEY=sk_live_...` on the edge function and
   re-create the webhook destination in live mode with its new `whsec_`.

**Known open bugs found by that run — ALL THREE ARE FIXED (verified 2026-08-30):**
- ~~CSP `connect-src` missing `blob:`~~ — `blob:` is present in `site/_headers`.
- ~~`makers.js` fabricated matched-jobs feed~~ — `makers.js` checks `error` and
  returns `[]`. (`marketplace.js` had the *same* bug through `db.getJobs`'s seed
  fallback until 2026-08-30; both are closed now and `getJobs` no longer returns
  seed rows on an error at all.)
- ~~`dashboard.js` duplicates every card~~ — re-entrancy guard + `replaceChildren()`.

> **Corrections (2026-08-30).** Several claims below are stale; treat these as
> authoritative instead:
> - **The apex is canonical, not www.** `fotoscraft.com` serves 200 directly and
>   does *not* 308 to www. Every canonical tag, `og:url` and sitemap `<loc>` names
>   the apex, and `site/_redirects` now sends `www → apex` 301. All canonical URLs
>   are extensionless (`/create`, not `/create.html`) because that is what
>   Cloudflare Pages actually serves.
> - **There is no preview-before-pay gate.** The `glbPreviewed` flag was set and
>   reset but never read in any condition — dead code, now removed. Video
>   reconstructions emit no GLB at all; they emit a clay turntable render, which
>   is now displayed on `create.html` (it was generated and stored on
>   `video_jobs.turntable_path` and shown nowhere).
> - **The photo/TripoSR worker is gone.** `create.html` offers Video and Model
>   only, and the worker is `omegaworker-v05` on Modal — not `localhost:8787`.
>   Anything below describing a local worker or a "photo path" is historical.
> - **Maker payouts still do not exist.** No Stripe Connect, no transfers, while
>   `terms.html` already promises makers "You receive the full price you quoted."

---

## Project State (as of 2026-06-22)

### What's live on www.fotoscraft.com

- 7-page site: index, create, marketplace, makers, pricing, about, dashboard (+ 404)
- Supabase auth (email/password), cloud DB (jobs, bids, maker_profiles)
- Full commission → file delivery → maker download → delivered → complete loop wired up
- Full FotosCraft rebrand — all copy, OG tags, canonical URLs
- Real SVG brand logo across all 8 pages (horizontal lockup in nav, wordmark in footer)
- Favicon set (favicon.svg + favicon-16.png + favicon-32.png)
- Technical SEO: robots.txt, sitemap.xml, JSON-LD on 4 pages, noindex on dashboard.html

### Pre-launch bug fixes (2026-06-20 session)

A full Playwright visual + functional audit of all 8 pages (desktop + mobile) was run. The following bugs were found and fixed. All three commits are live on www.fotoscraft.com.

**Commit `af94782` — "Pre-launch fixes: DB connection, file upload, bid count, validation, mobile nav"**

1. **Critical: `window.PB_CONFIG` vs `window.FC_CONFIG` mismatch in `db.js` line 3**
   - `db.js` was reading `window.PB_CONFIG` but `config.js` sets `window.FC_CONFIG` — Supabase was never connecting on the live site. Every DB call silently fell back to seed data. Fixed: renamed reference in `db.js` to `window.FC_CONFIG`.

2. **Critical: `uploadJobFile()` missing from `db.js`**
   - `app.js` (~line 829) called `window.db.uploadJobFile()` at commission submit time but the method was never defined in `db.js`. Would throw `TypeError` on every commission that uploaded a file. Fixed: added the method to `db.js`:
     ```javascript
     async uploadJobFile(userId, jobId, file, filename) {
       const path = `${userId}/${jobId}/${filename}`;
       const { error } = await _client.storage.from("job-files").upload(path, file, { upsert: true });
       if (error) { console.warn("[db] uploadJobFile:", error.message); return null; }
       return _client.storage.from("job-files").getPublicUrl(path).data.publicUrl;
     }
     ```

3. **`job.bids` → `job.bids_count` in `marketplace.js` line 160**
   - Detail panel was rendering "undefined bid(s)" because `job.bids` doesn't exist — the DB column is `bids_count`. Fixed field name. The card list already handled it correctly via a null-coalescing fallback; the detail panel did not.

4. **Brief validation missing before checkout in `app.js`**
   - User could click "Submit to makers" with an empty brief and no model file — job would be inserted with no description. Added: if `#idea-text` is empty and no model file present, block submit and show toast "Please describe your commission or upload a model."

5. **Maker profile DB failure was silent in `makers.js`**
   - If Supabase was down, `saveProfile()` would log a warning but show no user-facing error. User would see "Welcome!" but their profile would never persist to the cloud. Added toast: "Couldn't save profile to cloud — please try again."

6. **Mobile nav overflow (75px bleed) in `styles.css`**
   - `.nav-cta` button was bleeding off-screen on 390px mobile. Fixed: `display: none` at the 720px breakpoint. (Hamburger menu is already present on mobile — the CTA button being hidden is correct behavior.)

**Commit `852369e` — "Fix create.html mobile overflow: studio-layout grid and viewer-shell aspect-ratio"**

7. **`create.html` studio-layout grid overflow (51px) in `styles.css`**
   - `.studio-layout` used plain `1fr` in `grid-template-columns`. In CSS, plain `1fr` sets the minimum to `auto`, allowing content to expand past the container. Fixed: `minmax(0, 1fr)` hard-caps each column at container width.

8. **`create.html` viewer-shell aspect-ratio overflow in `styles.css`**
   - Even after the grid fix, `aspect-ratio: 1.34` + `min-height: 300px` caused the shell to widen to 300 × 1.34 = ~402px on mobile (390px viewport). When `min-height` is the controlling dimension, the browser expands width to maintain the ratio. Fixed: set `aspect-ratio: auto; width: 100%; min-height: 260px` on `.viewer-shell` at the 720px breakpoint so width is bounded by the container, not derived from height.

**Commit `0ab68db` — "Fix motion-canvas overlapping hero text on makers page"**

9. **`makers.html` hero canvas overlapping H1 in `styles.css`**
   - The `<canvas class="motion-canvas">` was `position: absolute; z-index: auto` inside `.page-hero`. In CSS paint order, `position: absolute` elements with `z-index: auto` paint *after* static in-flow block/inline content (steps 3 and 5 vs. step 8 of the stacking algorithm). So the canvas painted on top of the H1, making the headline unreadable under the teal animation fill.
   - Root cause: `.page-hero` had `position: relative` but no `z-index`, so it was NOT a stacking context. Adding `z-index: -1` to the canvas alone would have sent it behind the page body background (invisible).
   - Fix: `isolation: isolate` on `.hero, .page-hero, .create-hero` (creates stacking context without z-index side-effects) + `z-index: -1` on `.hero .motion-canvas, .page-hero .motion-canvas, .create-hero .motion-canvas`. Canvas is now behind all in-flow content but visible within the hero's isolated stacking context.

---

### Growth, analytics, and FAQ (2026-06-23 session)

**Commits `cfb9de2`, `cbc0bea` — FAQ page, PostHog analytics, preview gate, share card, FAQ redesign**

Four features from STRATEGY.md implemented and pushed to production:

**1. FAQ page (`site/faq.html`) — new page**
- 16 Q&As across 4 sections: How it works, Pricing & payment, Quality & trust, For makers
- FAQPage JSON-LD schema (7 key Q&As for Google rich results)
- Added to `sitemap.xml` with priority 0.8
- FAQ teaser strip (3 Q&As + "See all FAQs →") added to `index.html` between pipeline and proof-band
- FAQ callout (3 pricing Q&As + "Read our FAQ →") added to `pricing.html` after split-section
- FAQ link added to footer across all 8 pages (index, pricing, about, marketplace, makers, create, dashboard, 404)
- Page redesigned in same session: removed oversized `.page-hero` hero, replaced with tight `.faq-hero` + `.faq-body` document layout using `gap` instead of per-section padding — eliminates ~20rem of accumulated whitespace from the original design

**2. PostHog analytics (`app.js`, `marketplace.js`, `dashboard.js`)**
- IIFE script loader at top of `app.js` — dynamic inject, covers all pages, no HTML edits needed
- API key: `phc_ApHrXMm8qLz9dyWobCpX9vCqwLLoSHYyUJYUcttkVKgd` (project: FotosCraft on PostHog)
- Events instrumented: `commission_submitted` (app.js after job insert), `bid_placed` (marketplace.js after bid insert), `checkout_started` (dashboard.js before Stripe redirect), `delivery_confirmed` (dashboard.js after complete transition)
- All calls use `window.posthog?.capture()` — safe no-op if script hasn't loaded yet

**3. Preview-before-pay gate (`app.js`)**
- `let glbPreviewed = false;` module-level flag
- Set to `true` inside `setGeneratedPreview()` after `viewer.load(modelUrl)` resolves
- Reset to `false` in fileInput change handler when new photo selected
- Gate at top of checkout click handler: blocks with toast if `currentMode === "photo" && !glbPreviewed`
- Model-upload tab is NOT gated (user uploaded their own file — no preview needed)

**4. Share card on completed orders (`dashboard.js`, `styles.css`)**
- `buildShareCard(job)` function returns a card with "Show it off" label, "Copy link" button (clipboard → `marketplace?highlight={job.id}`), and "Post on X" link (pre-written tweet)
- Injected on `complete` status transition: replaces "Confirm delivery" button
- Also rendered on page load for jobs already at `complete` status
- CSS: `.dash-share-card` (flex, gap, wrap) + `.dash-share-label` (small muted text)

**Bug fix found during session:**
- `dashboard.js startCheckout()` was reading `window.PB_CONFIG` — the old variable name (bug). Fixed to `window.FC_CONFIG || window.PB_CONFIG || {}` as a safe fallback (the `window.PB_CONFIG` fallback can be removed once confirmed not needed).

**Claude Code context reduction (local tooling, no commit):**
- Superpowers plugin (`superpowers@superpowers-marketplace` + `superpowers@claude-plugins-official`) already disabled in settings but hooks were still firing from cache. Fixed by emptying both cached `hooks.json` files at `~/.claude/plugins/cache/*/hooks/hooks.json`.
- Vercel plugin (`vercel@claude-plugins-official`) disabled in `~/.claude/settings.json` — was running 3 SessionStart hooks (seen-skills, profiler, inject-claude-md) with no benefit for this project since Vercel auto-deploys from git pushes.

---

### Security audit, nav fixes, and infra cleanup (2026-06-22 session)

**Commit `f97502b` — "Fix nav chip layout at tablet and mobile breakpoints"**

The logged-in nav state had layout bugs at tablet and mobile:

1. **Tablet (≤980px): menu button left-aligned correctly but user chip missing**
   - Root cause: `.nav-toggle` had `justify-self: start` which is dead in a flex context (no grid). Fixed with `margin-right: auto` which correctly pushes the chip and sign-out button to the far right.
   - Added `white-space: nowrap` globally on `.nav-account, .nav-signout` to prevent text wrapping.

2. **Mobile (≤720px): user chip overflowing viewport**
   - `.nav-user-label` (the full email/name text) caused overflow. Fixed: hidden at 720px. Chip gap, padding, and font-size tightened so avatar + sign-out button fit cleanly.

**Commits `57db1d1` and `a6baba5` — API security audit + fixes**

A full 8-question security checklist was run against all endpoints (edge functions + frontend DB layer). All critical findings fixed:

- **`notify-bid-placed` was completely unauthenticated** — any public caller could hit it. Fixed: added `DB_WEBHOOK_SECRET` check via `x-webhook-secret` header. All user content (`bid.note`, `bidder_name`, `job.title`) now HTML-escaped with `esc()`. Removed wildcard CORS. Logging added.

- **`notify-bid-accepted` was dead code** — the function existed but required `INTERNAL_API_KEY` which could never be sent from a browser; it was never called. Fixed: rewired to JWT auth (caller's Supabase Bearer token) + owner verification. CORS locked to `https://www.fotoscraft.com`. Email copy updated ("Your bid was selected! Payment pending"). Now called from `dashboard.js` after `acceptBid()` succeeds, before redirecting to Stripe.

- **RLS tightened (`supabase-migration-004.sql`, now run):**
  - `jobs` INSERT policy now uses `WITH CHECK (auth.uid() = owner_id)` — prevents inserting a job with someone else's `owner_id`
  - `bids` INSERT policy now uses `WITH CHECK (auth.uid() = bidder_id)` — same protection
  - New "Maker mark delivered" UPDATE policy: `USING (auth.uid() = accepted_maker_id AND status = 'in_progress') WITH CHECK (status = 'delivered')` — makers can only transition `in_progress → delivered`, nothing else

- **`db.js updateJobStatus` input validation** — added server-side guard: only `"delivered"` and `"complete"` are allowed. Rejects anything else before the DB call.

- **`dashboard.js` duplicate variable bug** — `startCheckout()` had `const cfg` declared twice in the same scope (would throw `SyntaxError` at runtime). Fixed by removing the second redundant declaration.

**DB webhook setup (no commit — Supabase infra)**

- Secret `DB_WEBHOOK_SECRET` set in Supabase (note: `SUPABASE_` prefix is reserved by CLI — must use a different prefix)
- DB webhook trigger created via SQL (`supabase_functions.http_request()`) — fires on every INSERT into `bids`, calls `notify-bid-placed` with `x-webhook-secret` header

**Vercel duplicate project removed (no commit — Vercel infra)**

- Two Vercel projects existed: `printbridge` (no domain) and `printbridge-5tvj` (has `www.fotoscraft.com`)
- `printbridge` was deleted. Only `printbridge-5tvj` remains — this is the live production project

**Claude Code token optimization (no commit — local tooling)**

- Disabled `claude-mem@thedotmack` and `superpowers@superpowers-marketplace` / `superpowers@claude-plugins-official` startup hooks in `~/.claude/settings.json` to stop heavy context injection on every session start. The auto-memory system (`MEMORY.md` + project memory files) still works — that's a Claude Code built-in, not the plugin.

---

### Security hardening (completed 2026-06-19)

All critical and high findings from a full-stack security audit have been fixed:

**Edge Functions (server-side):**
- `create-checkout-session` — requires Bearer token, validates auth, fetches bid price from DB (never trusts client-supplied price), CORS locked to `https://www.fotoscraft.com`, `success_url` hardcoded
- `stripe-webhook` — verifies Stripe signature via `stripe.webhooks.constructEventAsync()`, handles `checkout.session.completed`, sends maker email with file download link
- `notify-bid-accepted` — JWT auth (Supabase Bearer token) + owner verification; CORS locked to `https://www.fotoscraft.com`; emails maker "Your bid was selected! Payment pending"; called from `dashboard.js` at bid-accept time (fire-and-forget before Stripe redirect)
- `notify-bid-placed` — DB webhook only (no public callers); requires `x-webhook-secret: $DB_WEBHOOK_SECRET`; all user content HTML-escaped; POST only
- `mark-shipped` — JWT auth; verifies the caller is `accepted_maker_id` on a **paid, in-progress** job before writing carrier/tracking and moving it to `shipped`; emails the buyer. Writes under the service role deliberately: `job_shipments` has SELECT policies and no write policy at all, so the maker holds no privilege that could rewrite the buyer's address. Rate-limited 1/min via `request_log`.

**Frontend (site/):**
- `safeText()` and `safeUrl()` helpers applied to all user-data `innerHTML` injections across dashboard.js, marketplace.js, makers.js — XSS fully mitigated
- `site/config.js` added to `.gitignore` — credentials can no longer be accidentally committed
- `acceptBid()` in db.js has `.is("accepted_bid_id", null)` guard — prevents double-accept race condition

**Secrets set in Supabase:**
- `INTERNAL_API_KEY` — set (random 32-byte hex)
- `STRIPE_WEBHOOK_SECRET` — **PENDING** (user must register webhook first — see checklist)

### Database (migrations run)

- `supabase-setup.sql` — initial schema (jobs, bids, maker_profiles, RLS, 8 seed jobs)
- `supabase-migration-001.sql` — adds `accepted_bid_id`, `accepted_maker_id` to jobs
- `supabase-migration-002.sql` — adds `file_url`, `delivered` status, accepted-maker RLS, `job-files` Storage bucket
- `supabase-migration-003.sql` — security hardening + performance:
- `supabase-migration-004.sql` — RLS tightening: owner-only job INSERT, bidder-only bid INSERT, maker mark-delivered restricted to `in_progress → delivered` only
  - `CHECK (price > 0)` and `CHECK (days_estimate > 0)` on bids
  - `UNIQUE (job_id, bidder_id)` — one bid per maker per job
  - Self-bid prevention RLS (job owner cannot bid on own job)
  - Accepted maker update policy restricted to `status = 'delivered'` only
  - 5 performance indexes: `idx_bids_job_id`, `idx_bids_bidder_id`, `idx_jobs_owner_id`, `idx_jobs_status`, `idx_jobs_created_at`
  - `decrement_bids_count()` trigger on bid DELETE

### Commission flow (end-to-end as built)

```
Buyer: create.html
→ Upload photo OR model file
→ (Photo tab) Worker generates STL at localhost:8787
→ Click "Submit to makers"
→ requireAuth gates the submit
→ app.js fetches STL from worker / takes uploaded File object
→ uploads to Supabase Storage → gets public URL
→ inserts job row with file_url set
→ job visible in marketplace

Maker: marketplace.html
→ sees job matching their materials/type
→ places bid (bidder_name, price, days_estimate, specialty, note)
→ notify-bid-placed emails buyer

Buyer: dashboard.html → My Commissions
→ expands job, sees bids
→ clicks "Accept bid" → startCheckout modal
→ accepts bid in DB (status → in_progress, accepted_bid_id/maker set)
→ notify-bid-accepted emails maker "Your bid was selected! Payment pending" (fire-and-forget)
→ redirected to Stripe checkout
→ Stripe collects the SHIPPING ADDRESS + phone (physical bids only — a
  'model' specialty bid delivers a file and is never asked)
→ stripe-webhook fires on checkout.session.completed
→ stripe-webhook writes job_shipments (address) then records the payment
→ stripe-webhook emails maker with file download link

Maker: dashboard.html → My Bids
→ sees "Your bid accepted" badge
→ "Download print files" button (signed URL, minted at click time)
→ sees the "Ship to" block: recipient name, address, phone
→ prints and posts it

  PHYSICAL (job_shipments row exists):
  → enters carrier + tracking → mark-shipped → status → shipped
  → mark-shipped emails the buyer the tracking number

  DIGITAL (no job_shipments row):
  → clicks "Mark as delivered" → status → delivered

Buyer: dashboard.html → My Commissions
→ sees "Shipped" (with carrier + tracking) or "Delivered"
→ clicks "Confirm delivery & close job" → status → complete
```

### Job status labels (plain language in dashboard)

`needs_quote` → "Awaiting quotes" · `needs_cleanup` → "Needs modeling" · `ready_to_print` → "Print-ready" · `routing` → "Open for bids" · `in_progress` → "In progress" · `shipped` → "Shipped" · `delivered` → "Delivered" · `complete` → "Complete"

`shipped` and `delivered` are parallel, not sequential: `shipped` is the physical path (maker posted it, tracking attached), `delivered` the digital one (modeler handed over a file). Both are terminal for the maker and both close to `complete` through the buyer's confirm button.

---

## Launch Checklist

- [x] Vercel deploy live at fotoscraft.com / www.fotoscraft.com (duplicate project removed — only `printbridge-5tvj` remains)
- [x] DNS pointed to Vercel
- [x] Supabase migration-001 through 004 run
- [x] All 4 Edge Functions deployed and secured
- [x] `DB_WEBHOOK_SECRET` secret set; DB webhook trigger created on bids INSERT
- [x] `notify-bid-accepted` wired to JWT auth + called from dashboard.js on bid accept
- [x] File delivery: STL uploads to Supabase Storage on commission submit
- [x] Maker download button + Mark as Delivered flow
- [x] Buyer Confirm Complete flow
- [x] Share card on completed orders (buildShareCard — copy link + Post on X)
- [ ] ~~Preview-before-pay gate (glbPreviewed flag)~~ — **this was never enforced.**
      The flag was written and never read; removed 2026-08-30. What ships instead is
      the clay turntable render on `create.html`, plus the quality score/badge.
- [x] PostHog analytics wired (commission_submitted, bid_placed, checkout_started, delivery_confirmed)
- [x] FAQ page live (faq.html — 16 Q&As, FAQPage JSON-LD, in sitemap, linked from all footers + homepage + pricing)
- [x] XSS mitigated across all pages
- [x] config.js excluded from git
- [x] Supabase DB connection fixed (`FC_CONFIG` mismatch resolved)
- [x] `uploadJobFile()` implemented in db.js
- [x] Marketplace bid count field fixed (`bids_count`)
- [x] Commission brief validation added
- [x] Mobile nav overflow fixed (nav-cta hidden at 720px)
- [x] Nav logged-in state chip fixed at tablet (margin-right: auto) + mobile (user label hidden, chip tightened)
- [x] create.html mobile overflow fixed (grid `minmax` + viewer-shell aspect-ratio)
- [x] makers.html hero canvas layering fixed (`isolation: isolate` + `z-index: -1`)
- [x] **Register Stripe webhook** — DONE. Endpoint `we_1Tz3QPJyxvg6iKfnuW8EbFCr` is registered
      and enabled on `https://upzezsbapkcdpaezrmox.supabase.co/functions/v1/stripe-webhook`
      for `checkout.session.completed`. `STRIPE_WEBHOOK_SECRET` is set and the signature is
      enforced (a bogus signature gets 400, not 503/401). Verified live on 2026-07-30 —
      a real sandbox payment drove `paid_at`, `stripe_session_id`, `accepted_maker_id`
      and `status=in_progress`. Any earlier note saying this was never registered is stale.
- [ ] **Remove the test-mode allowlist at launch** — `TEST_MODE_ALLOW_EMAILS` (added 2026-08-09)
      lets the owner's own accounts receive value from *test-mode* Stripe payments so pre-launch
      E2E works. In live mode `event.livemode` is true and the allowlist is never consulted, so
      leaving it set is harmless — but `supabase secrets unset TEST_MODE_ALLOW_EMAILS` once live,
      because a test-mode endpoint left registered alongside the live one would reopen the path.
      Background: `docs/audit-2026-08-08/SUMMARY.md`.
- [ ] **Subscribe the reversal events** — `charge.refunded`, `charge.dispute.created`,
      `checkout.session.async_payment_succeeded` on endpoint `we_1Tz3QPJyxvg6iKfnuW8EbFCr`.
      The clawback code is DEPLOYED but Stripe does not deliver these, so it never runs and
      never errors — it looks healthy while doing nothing. Without it, a customer can buy
      credits, spend them on GPU time, and charge back with no control at all.
- [ ] **Go live in Stripe — ONE ATOMIC STEP, not one key.** A live secret key with
      test price ids gives 503 at checkout and 500s on `invoice.paid`, so these land
      together or not at all:
      1. `supabase secrets set STRIPE_SECRET_KEY=sk_live_...`
      2. Create **live-mode Price objects** and re-point `STRIPE_PRICE_HOBBY`,
         `STRIPE_PRICE_SHOP`, `STRIPE_PRICE_STUDIO`. These three are missing from the
         "Secrets required" table below (it predates subscriptions) and from
         `.gitignore`'s "all eight edge-function secrets" comment — rotating from
         either list alone misses four secrets.
      3. Create the **live webhook endpoint** — a separate object that inherits
         nothing — with all seven events, plus the Connect events once payouts ship.
         Set the new `STRIPE_WEBHOOK_SECRET`.
      4. Create the **live-mode billing portal configuration** (Dashboard → Settings
         → Billing → Customer portal, saved once *per mode*). Without it,
         `billingPortal.sessions.create` 500s for every subscriber. Previously on no
         checklist anywhere.
      5. Set Billing → **"If all retries fail"** to *cancel* or *mark unpaid*.
         `has_active_maker_sub()` admits `past_due`, so on the default setting a maker
         whose card dies keeps bidding forever. Dashboard-only, no API write.
      6. Split the three plans into **three Stripe products** — the portal rejects
         three monthly prices on one product, so self-serve plan switching is broken
         until this is done. Free now at zero subscribers.
      7. Delete `stripeKey` from `site/config.js` rather than swapping it: it is read
         by nothing (checkout is a top-level redirect; Stripe.js is never loaded) and
         has repeatedly cost audit time.
- [x] End-to-end test — DONE 2026-07-30. Full loop driven in a real browser with two
      accounts: commission → bid → accept → Stripe checkout (sandbox 4242) → webhook →
      `in_progress` → maker downloads signed file → `delivered` → `complete`. All three
      transactional emails delivered and rendered. See `docs/E2E-VERIFICATION-2026-07-30.md`
      for the phase-by-phase record and the findings it turned up.
- [x] **Stripe Connect / maker payouts** — BUILT 2026-08-30 (separate charges +
      transfers, escrow released on buyer confirm, 14-day auto-release). Schema
      migrations 034/035, functions `create-connect-onboarding` + `release-payout`,
      payout bar at `dashboard#payouts`, terms rewritten to match. Remaining
      OPERATOR steps before it can carry money:
      1. **Enable Connect on the platform account** (Stripe → Connect → Get started)
         and complete the platform profile. Nothing in the repo can do this, and
         without it `accounts.create` fails and the only symptom is a 500.
      2. **TEST MODE DONE 2026-10-25:** Connect endpoint `we_1UUcFoJyxvg6iKfnulBmCaXJ`
         (account.updated, connect=true), secret set, stripe-webhook deployed; proven with a
         control (404 URL -> pending 1, real URL -> pending 0). **Live mode needs its own.**
         **`account.updated` needs its OWN endpoint with `connect=true`** (corrected
         2026-10-25 — the original instruction here was wrong). Makers are Express
         accounts, so their account.updated is a connected-account event, and
         Stripe never delivers those to the platform endpoint: subscribing it there
         is accepted and silently never fires. Create a second endpoint, same URL,
         `connect=true`, event `account.updated`, and put its whsec_ in
         `STRIPE_CONNECT_WEBHOOK_SECRET` (stripe-webhook tries both secrets).
         Without it a maker whose payouts get disabled keeps passing the bid gate.
      3. ~~Schedule the auto-release sweep~~ **DONE 2026-10-25** in production
         (`release-payout-sweep`, 02:23 daily; secret copied server-side from the
         video-job-poller job; proof call returned 200 `{"due":0,"released":0}`).
         Original instructions: run `supabase/cron/release-payout-sweep.sql`
         BY HAND in the SQL editor with the real `POLLER_SECRET`. It is deliberately
         not a migration — a `db push` would schedule a job posting the literal
         placeholder, take a 401, and fail silently forever while cron history
         shows it running. Without the sweep, escrow is a one-way door.
      4. **Arm the gate LAST**, after makers are actually onboarded:
         `update platform_flags set bid_requires_payout_account = true where id = 1;`
         Arming it with zero connected accounts stops every bid.
      5. Test the KYC friction yourself end to end before depending on it for supply.
- [ ] **Supply** — production holds 1 maker profile, 0 bids and 5 users, all owner
      test accounts (checked 2026-08-30). A public marketplace launched into this
      returns zero bids on every commission. Longest-lead item; start now.
- [x] **Video path ran end to end from the live site 2026-10-25** — job `fc-2a959c46…`, phoenix orbit, 100/100 Excellent, STL + turntable, ~18 min. The run's page exposed a layout bug (sticky brief covering the required description field on `?videoJob=`), fixed in figure-sheet.css v31, deployed 2026-10-25. Still need a success RATE over 10–20 varied objects. Original note:
      **Run the video path end to end** — `VIDEO-FLOW-HANDOFF.md §7`'s seven checks
      have still never executed, and the last production attempt (2026-08-09) failed.
- [x] **DONE 2026-10-25** — zone Redirect Rule `www to apex (canonical host)`: `https://www.fotoscraft.com/*` -> 301 `https://fotoscraft.com/${1}`, query string preserved; verified with curl (path + query survive, apex still 200). Original note:
      **Redirect www -> apex (Cloudflare dashboard, ~2 min).** Both hostnames
      currently serve 200, so the whole site exists twice with no canonical signal.
      This CANNOT be done in `site/_redirects` — Pages matches on path, not host, so
      a full-URL source is silently inert (tried and verified inert 2026-08-30; see
      the comment in that file). Do it at the zone level:
      Rules -> Redirect Rules -> If hostname equals `www.fotoscraft.com`, then
      301 to `concat("https://fotoscraft.com", http.request.uri.path)`, preserve
      query string. Leave www as a Pages custom domain so existing links 301 rather
      than break. **Do this before Google Search Console below.**
- [x] **DONE 2026-10-25** — Cloudflare DMARC Management enabled; record is now `v=DMARC1; p=none; rua=mailto:…@dmarc-reports.cloudflare.net;` (reports in dash → Email → DMARC Management). Original note:
      **DMARC `rua=`.** `_dmarc.fotoscraft.com` is `v=DMARC1; p=none;` with no
      reporting address, so the staged p=none -> p=quarantine rollout has never had
      any data to act on. One TXT record change.
- [ ] Google Search Console — verify domain (DNS TXT), submit sitemap, request indexing per page. Do LAST.
      (`robots.txt` no longer Disallows `/create`, and the sitemap now lists
      extensionless apex URLs plus `/privacy` and `/terms` — fixed 2026-08-30, so the
      sitemap and robots no longer contradict each other.)

---

## Post-Launch Marketing Roadmap (zero budget)

Technical SEO is deployed. Next content priorities:
1. ~~FAQ page (`site/faq.html`)~~ — **DONE** (live, 16 Q&As, FAQPage schema, in sitemap)
2. Blog article 1: "How to Get Something 3D Printed From a Photo" → `/site/blog/`
3. Reddit community warm-up: r/3Dprinting_for_sale, r/PrintedMinis, r/3Dprinting (lurk 2-3 weeks first)
4. Month 2: Show HN launch (requires visible real jobs in marketplace)

Full plan: see memory file `project_seo_marketing.md` in Claude memory.

---

## Project Location

Workspace root:
```
/Users/benjaminwhite/Documents/Codex/2026-06-12/looking-to-make-this-how-would
```

Folder structure:
```
outputs/
  printbridge/              ← deploy repo (GitHub → Vercel) — edit everything here
  printbridge-local-worker/ ← local ML worker (server.py + jobs/)
  start-printbridge-worker.sh
work/
  TripoSR/                  ← ML model + printbridge_pipeline.py
  triposr-venv/             ← Python 3.12 venv
  hf-cache/                 ← HuggingFace model weights (stabilityai/TripoSR)
  rembg-cache/              ← rembg model (isnet-general-use)
  mesh-refiners/            ← refiner plugin hook scripts
```

Brand assets: `/Users/benjaminwhite/Desktop/fotoscraft-logo/` (full brand kit — SVG lockups, icons, favicons, PNGs)

### GitHub / Vercel

- Repo: https://github.com/benjamincwhite99/printbridge (name not yet renamed — cosmetic, non-blocking)
- Vercel root directory: `site`
- Auto-deploys on every push to `main`
- **Note:** `fotoscraft.com` 308-redirects to `www.fotoscraft.com` — always test on www
- **Latest commit:** `7a053b2` — Swap the live site to the figure sheet (2026-07-25)
- **The site you will find in `site/` is not the site described elsewhere in this
  file.** On 2026-07-25 the figure-sheet redesign (patent-draftsmanship world:
  ink line on cool sheet stock, blueline `#1d4ed8`, Barlow Semi Condensed
  lettering, FIG. numbering) replaced the emerald/slate site wholesale. It was
  developed in a `site option 2/` folder, which was then `git mv`'d onto `site/`
  because Vercel's root directory is `site/` and nothing else ships. That folder
  is gone; the emerald site exists only in history before `7a053b2`.
  `styles.css` is the retired sheet, still loaded and still overridden by
  `figure-sheet.css` — see `site/DESIGN.md`.
- **Previous notable commits:**
  - `bed3e60` — Header cut from 72px to 52px, driven by `--bar`; anything
    clearing the bar reads that token now, so don't reintroduce hardcoded
    sticky offsets
  - `26c9d31` — Migrate all pages to the figure-sheet redesign
  - `cfb9de2` — FAQ page, PostHog analytics, preview gate, share card, FAQ links across site
  - `a6baba5` — Rename webhook secret env var to DB_WEBHOOK_SECRET
  - `57db1d1` — Fix API security gaps and dead notify-bid-accepted function
  - `f97502b` — Fix nav chip layout at tablet and mobile breakpoints
  - `0ab68db` — Fix motion-canvas overlapping hero text on makers page
  - `af94782` — Pre-launch fixes: DB connection, file upload, bid count, validation, mobile nav

---

## Run Commands

Start the local site (for development):
```bash
cd /Users/benjaminwhite/Documents/Codex/2026-06-12/looking-to-make-this-how-would/outputs/printbridge/site
python3 -m http.server 8080
```
Open: http://127.0.0.1:8080

Start the worker:
```bash
cd /Users/benjaminwhite/Documents/Codex/2026-06-12/looking-to-make-this-how-would/outputs/printbridge-local-worker
/Users/benjaminwhite/Documents/Codex/2026-06-12/looking-to-make-this-how-would/work/triposr-venv/bin/python server.py --port 8787
```
Worker URL: http://127.0.0.1:8787/generate

Health check:
```bash
curl http://127.0.0.1:8787/health
```

Kill all dev ports if needed:
```bash
lsof -iTCP -sTCP:LISTEN -P -n | awk 'NR>1 {print $1, $2, $9}' | grep -i python
# then: kill <PID>
```

Deploy Edge Functions (run from `outputs/printbridge/`):
```bash
supabase functions deploy <function-name> --project-ref upzezsbapkcdpaezrmox
```

---

## Site Structure

```
site/
  index.html          Homepage
  create.html         Commission creation (Photo + Model tabs, live pricing calc, Three.js GLB viewer)
  marketplace.html    Open jobs feed with filter/sort and bid form
  makers.html         Maker onboarding + matched job feed
  pricing.html        Transparent pricing calculator
  about.html          About page
  dashboard.html      My Commissions + My Bids tabs (noindex)
  404.html            404 page
  app.js              Main app logic + shared utils (safeText, safeUrl, daysAgo, showToast, STATUS_LABEL/CLASS)
  db.js               Supabase DB layer — exposes window.SEED_JOBS, window.db
  auth.js             Auth modal + session management
  dashboard.js        Dashboard logic — delivery handshake, download buttons, status labels
  makers.js           Maker onboarding + matched job feed logic
  marketplace.js      Marketplace feed + bid logic
  pricing.js          Pricing calculator logic
  model-viewer.js     Three.js GLB viewer
  config.js           PB_CONFIG — Supabase URL/key + Stripe publishable key (gitignored)
  styles.css          All styles
  robots.txt          Disallows dashboard.html + create.html
  sitemap.xml         5 public pages
  og-image.png        Social link preview image
  favicon.svg / favicon-16.png / favicon-32.png
  assets/
    hero-print-studio.png
    logo-horizontal.svg   Nav logo
    logo-wordmark.svg     Footer logo
  vendor/
    three/            Three.js + GLTFLoader
    utils/            BufferGeometryUtils
```

**Important:** Shared utilities (`safeText`, `safeUrl`, `daysAgo`, `showToast`, `STATUS_LABEL`, `STATUS_CLASS`) live in `app.js` which loads on every page. `SEED_JOBS` is exposed as `window.SEED_JOBS` from `db.js`. Do not re-declare these in page-specific scripts.

---

## Supabase

Project ID: `upzezsbapkcdpaezrmox`
Dashboard: https://supabase.com/dashboard/project/upzezsbapkcdpaezrmox

**Edge Functions** (in `outputs/printbridge/supabase/functions/`):
- `create-checkout-session` — auth-gated Stripe checkout; fetches price from DB server-side; CORS locked to fotoscraft.com
- `stripe-webhook` — verifies Stripe signature; handles `checkout.session.completed`; emails maker with file download link
- `notify-bid-placed` — emails buyer when bid arrives; triggered by DB webhook on bids INSERT; requires `x-webhook-secret: $DB_WEBHOOK_SECRET`
- `notify-bid-accepted` — JWT auth + owner verification; emails maker "bid selected, payment pending"; called from dashboard.js at bid-accept time; CORS for fotoscraft.com

**Secrets required:**
- `SUPABASE_SERVICE_ROLE_KEY` — set
- `STRIPE_SECRET_KEY` — set
- `RESEND_API_KEY` — set
- `DB_WEBHOOK_SECRET` — set (do NOT use `SUPABASE_` prefix — reserved by CLI)
- `STRIPE_WEBHOOK_SECRET` — **PENDING** (set after registering webhook in Stripe Dashboard)
- `SUCCESS_URL` — set to `https://www.fotoscraft.com/dashboard.html?payment=success`

**Storage:** `job-files` bucket (public read, authenticated upload to own folder)
- Paths: `{userId}/{jobId}/model.stl` or `{userId}/{jobId}/model.{ext}`

---

## config.js Structure

```javascript
window.FC_CONFIG = {
  supabaseUrl: "https://upzezsbapkcdpaezrmox.supabase.co",
  supabaseKey: "sb_publishable_...",
  stripeKey: "pk_test_...",  // ← REPLACE WITH pk_live_... before launch
};
```

Note: config.js is gitignored. Never commit it. `db.js` reads `window.FC_CONFIG` — the variable name must match exactly. Use `config.js` as the live file; keep no example file (key names are obvious).

---

## Worker — Architecture Deep Dive

This is the core engine. Understanding it is required for the cloud deployment endgame.

### Two files, two responsibilities

**`outputs/printbridge-local-worker/server.py`** — HTTP wrapper
- `ThreadingHTTPServer` on port 8787
- Handles: `GET /health`, `POST /preflight`, `POST /generate`, `GET /jobs/<path>`
- Saves multipart image to a temp job dir, runs preflight, then shells out to `printbridge_pipeline.py` as a subprocess
- Returns JSON with `glb_url`, `print_ready_stl_url`, `mesh_stats`, `printability`, `texture_status`

**`work/TripoSR/printbridge_pipeline.py`** — ML pipeline (724 lines)
- The actual TripoSR inference + mesh processing code
- Run directly by server.py as a subprocess, NOT imported as a library

### The 8-step pipeline (printbridge_pipeline.py)

1. **Image prep + cutout** — rembg (AI background removal) or border flood-fill BFS or none; crops to object bbox, centers on grey canvas
2. **Load TripoSR** — `stabilityai/TripoSR` from HuggingFace (cached in `work/hf-cache`)
3. **Image-to-3D inference** — TripoSR forward pass produces scene codes
4. **Mesh extraction** — marching cubes at `mc-resolution`; **MPS moves to CPU first** (Apple GPU can't do marching cubes at sufficient resolution)
5. **Basic mesh repair** — fix normals/winding, fill holes via trimesh; drop garbage components
6. **Optional: mesh refiner** — external command hook (cloud integration point)
7. **Enhanced geometry cleanup** — pymeshlab: remove small components, repair non-manifold edges, close holes, Taubin smoothing; optional face decimation via fast-simplification
8. **Export** — `mesh-enhanced.glb` (Three.js preview) + `mesh-enhanced.stl` (print-ready)

### CLI flags

```
--host             bind address (default 127.0.0.1; use 0.0.0.0 for remote access)
--public-host      host embedded in returned file URLs (critical for cloud)
--port             default 8787
--resolution       marching cubes resolution (default 384, max 768)
--cutout           rembg | border | none (default rembg)
--chunk-size       TripoSR chunk size (default 8192)
--input-size       image resize before inference (default 768)
--foreground-ratio object fill ratio on canvas (default 0.82)
--device           auto | cuda:0 | mps | cpu  (auto picks best)
--no-enhanced-cleanup   skip pymeshlab pass
--cleanup-target-faces  decimate to N faces (0 = off)
--mesh-refiner-command  plugin hook (see below)
--mesh-refiner-timeout  default 900s
--job-retention-hours   auto-delete old jobs (default 24h)
--timeout          per-job wall-clock timeout (default 600s)
```

### The mesh refiner hook — endgame integration point

`--mesh-refiner-command` is a shell template with three placeholders:
```
{input}   = path to input GLB (clean manifold mesh from step 5)
{output}  = expected output GLB path
{image}   = path to original input image
```

Runs between step 5 (basic repair) and step 7 (enhanced cleanup). Designed for future higher-quality models (InstantMesh, TripoSG, Rodin) or cloud-side refiners.

Output validation: if refiner removes >92% of faces or shrinks the model >65%, it's rejected and unrefined mesh is used.

### Device detection

```python
cuda:0  → if torch.cuda.is_available()
mps     → if torch.backends.mps.is_built() (Mac)
cpu     → fallback
```

**MPS special case:** TripoSR inference runs on MPS, but marching cubes mesh extraction moves to CPU. Apple GPU hits memory limits at useful resolutions. CUDA doesn't have this issue.

### Preflight system (image quality gate, no GPU)

`image_preflight()` in server.py runs before any GPU work:
- Min size 256px, no extreme aspect ratios, object coverage check
- Estimates background via border flood-fill or alpha channel
- Foreground/background contrast check
- Returns `status: pass | warn | fail` + score/100 + issue list
- `fail` blocks generation entirely

The browser calls `/preflight` before the user can submit — they see the score live in create.html.

### HTTP API

`POST /preflight` — multipart: `image=<file>` — fast, CPU only, returns quality score

`POST /generate` — multipart fields:
```
image=<jpg/png/webp>
resolution=256|384|512|640|768
cutout=rembg|border|none
```

`GET /jobs/<path>` — serve output files

Response JSON:
```json
{
  "glb_url": "http://127.0.0.1:8787/jobs/<id>/0/mesh-enhanced.glb",
  "print_ready_stl_url": "http://127.0.0.1:8787/jobs/<id>/0/mesh-enhanced.stl",
  "mesh_stats": { "vertices": N, "faces": N },
  "printability": "good|warn|fail",
  "texture_status": "none|baked"
}
```

### Hardcoded paths — the cloud migration blocker

`server.py` lines 20–23:
```python
WORKSPACE = Path(__file__).resolve().parents[2]
PYTHON    = WORKSPACE / "work" / "triposr-venv" / "bin" / "python"
PIPELINE  = WORKSPACE / "work" / "TripoSR" / "printbridge_pipeline.py"
JOBS_DIR  = WORKSPACE / "outputs" / "printbridge-local-worker" / "jobs"
```

The env var `PRINTBRIDGE_ENGINE_ROOT` is referenced in older docs but NOT implemented. Must be added before cloud deploy.

### Python dependencies (frozen, working 2026-06-19)

```
Python 3.12.13
torch==2.7.0
trimesh, rembg (isnet-general-use), xatlas
pymeshlab==2025.7.post1
manifold3d==3.5.1
fast-simplification==0.1.13
torchmcubes @ git+...@3381600ddc3d2e4d74222f8495866be5fafbace4
Pillow, numpy
```

HuggingFace: `stabilityai/TripoSR` in `work/hf-cache`
rembg model: `isnet-general-use` in `work/rembg-cache`

### Cloud deployment endgame

**Option A — Modal (recommended):**
- `printbridge_pipeline.py` becomes a `@modal.function(gpu="A10G")` with TripoSR cached in `modal.Volume`
- No Docker needed; Modal handles the container
- Cold start ~15–30s; warm job ~30–90s; cost ~$0.30–0.80/job

**Option B — Replicate:**
- Build `cog.yaml` wrapping the pipeline; async prediction model; browser polls for result

**Option C — ngrok bridge (quickest path to remote buyers, no rewrite):**
- `ngrok http 8787` makes localhost:8787 public
- Pass tunnel URL as worker URL in create.html config
- Tied to Mac uptime — viable bridge until revenue justifies GPU

**What must change in codebase for cloud:**
1. `server.py` — replace hardcoded WORKSPACE with `os.environ.get("PRINTBRIDGE_ENGINE_ROOT", ...)`; make `--public-host` configurable via env
2. `printbridge_pipeline.py` — make importable as module (not just `__main__`) for Modal
3. `config.js` — add `workerUrl` key so cloud endpoint is set without code changes
4. `app.js` — read `PB_CONFIG.workerUrl` instead of hardcoded `127.0.0.1:8787`

**Known technical debt:**
- `server.py` uses deprecated `cgi.FieldStorage` — replace with `email.message` or `multipart` library before Python 3.13+

**DO NOT TOUCH THE WORKER FILES until production GPU hardware is ready.**

---

## Known Issues and Gaps

1. `worker/server.py` uses deprecated `cgi.FieldStorage` — works now, replace before Python 3.13+
2. `DEFAULT_ENGINE_ROOT` is hardcoded — distribution requires `PRINTBRIDGE_ENGINE_ROOT` env var
3. Model upload mode (STL/OBJ/3MF) uploads to Storage fine but no mesh inspection from actual geometry
4. No automated browser regression tests
5. GitHub repo name is still `printbridge` — cosmetic only, Vercel is already linked
6. `fotoscraft.com` 308-redirects to `www.fotoscraft.com` — both work but www is canonical
7. Client-side `filteredJobs()` in marketplace.js re-filters what Supabase already filtered — harmless but redundant; remove when confident in live path

---

## Tooling

**Ponytail skill installed** (ponytail@ponytail via plugin marketplace):
- "Lazy senior dev mode" — YAGNI, stdlib first, no unrequested abstractions
- Runs in `full` mode by default on every session
- Commands: `/ponytail lite|full|ultra`, `/ponytail-review`, `/ponytail-audit`, `/ponytail-debt`
- Install: `/plugin marketplace add https://github.com/DietrichGebert/ponytail` then `/plugin install ponytail@ponytail`
- Source: https://github.com/DietrichGebert/ponytail

**Supabase CLI:** v2.106.0, linked to project `upzezsbapkcdpaezrmox` via `supabase/.temp/`

---

## Safe Continuation Prompt

```
Continue work on FotosCraft — a live 3D print commissioning marketplace at fotoscraft.com (www.fotoscraft.com).

Read HANDOFF.md first. The site is deployed on Vercel (repo: benjamincwhite99/printbridge, root dir: site/).

Current state (as of 2026-06-23):
- All code bugs are fixed and live
- Security hardening complete: auth on all edge functions, XSS mitigated, webhook signature
  verification, DB_WEBHOOK_SECRET on notify-bid-placed, RLS tightened (migrations 001–004 run)
- Full commission → bid → accept → pay → deliver → confirm loop wired up
- PostHog analytics live (commission_submitted, bid_placed, checkout_started, delivery_confirmed)
- Preview-before-pay gate active on photo tab (glbPreviewed flag)
- Share card on completed orders (copy link + Post on X)
- FAQ page live at /faq.html (16 Q&As, FAQPage JSON-LD schema, in sitemap, linked from all footers)
- Figure-sheet redesign LIVE on all pages since 2026-07-25 (`7a053b2`) — `site/`
  is now the redesign, not the emerald site this file's older sections describe
- Latest commits: 7a053b2 (live swap), bed3e60 (52px header), cbc0bea (FAQ redesign)

Two remaining USER actions (not code changes) before payments work end-to-end:
1. Register Stripe webhook at Stripe Dashboard:
   URL: https://upzezsbapkcdpaezrmox.supabase.co/functions/v1/stripe-webhook
   Event: checkout.session.completed
   Then: supabase secrets set STRIPE_WEBHOOK_SECRET=whsec_... --project-ref upzezsbapkcdpaezrmox
2. Swap Stripe live key: get pk_live_... from Stripe Dashboard → update stripeKey in
   site/config.js (window.FC_CONFIG) → push to main → Vercel auto-deploys

Working repo:
  /Users/benjaminwhite/Documents/Codex/2026-06-12/looking-to-make-this-how-would/outputs/printbridge

If repo doesn't exist (fresh machine):
  git clone https://github.com/benjamincwhite99/printbridge <path above>

IMPORTANT: config.js uses window.FC_CONFIG (not window.PB_CONFIG — that was a bug, now fixed).
Do NOT modify the worker (outputs/printbridge-local-worker/server.py or
work/TripoSR/printbridge_pipeline.py) — intentionally local-only until production GPU hardware.
```
