# FotosCraft end-to-end verification — 2026-07-30

First full end-to-end run of the marketplace loop against production, driven in a real
browser with two real accounts. This closes the launch-checklist item that had been open
since June (`HANDOFF.md` "End-to-end test", `STRATEGY.md` task #12).

**Verdict: the money path works. The paths around it had three real bugs — all three are
now fixed, deployed and re-verified on production (commit `4df8a88`).**

- Environment: production — `www.fotoscraft.com` (Cloudflare Pages) + Supabase
  `upzezsbapkcdpaezrmox` + Stripe sandbox `acct_1Tii5AJyxvg6iKfn`.
- Accounts: `benjamincwhite99+fcbuyer@gmail.com` (buyer) and
  `+fcmaker@gmail.com` (maker). Both deleted afterwards.
- Test artifact: `pb-u-ms86ah6k`, a 1.6 MB GLB commission, $65 bid, paid in sandbox.
- All test rows, the two accounts and the uploaded Storage object have been removed
  (migration `20260731010000_cleanup_e2e_verification_run.sql` + `supabase storage rm`).
  Marketplace and `bids` verified empty afterwards.

---

## What was verified working

| # | Step | Evidence |
|---|---|---|
| 1 | All 10 pages render, desktop + 390px mobile | no console errors, no CSP violations, every asset 200 |
| 2 | `/dashboard` gated when signed out | shows "Sign in to see this." + auth modal |
| 3 | Marketplace reads real data | `public_jobs` 200, honest empty state — **not** the `SEED_JOBS` fallback |
| 4 | Signup auto-confirms | both accounts usable immediately, no inbox round-trip |
| 5 | Commission created | `jobs` row correct: `ready_to_print` (Approve draft honoured), band $57–$77 = quote ×0.85/×1.15 |
| 6 | Print file uploaded | `file_url = {uid}/pb-u-ms86ah6k/model.glb` in the private `job-files` bucket |
| 7 | Maker profile gates bidding | bidding with no profile is refused by trigger: `P0001 set up a maker profile before bidding` |
| 8 | Bid placed | `bidder_name` **derived from the profile by trigger**, not from client input |
| 9 | `bids_count` increments | card flipped to "1 BID"; `public_jobs.bids_count = 1` (this trigger was broken once — it works) |
| 10 | Duplicate bid refused | `23505 bids_job_id_bidder_id_key` |
| 11 | **Checkout price is server-side** | session `amount_total = 6500` read from the DB bid; client sends only `{jobId, bidId}` |
| 12 | Accept reserves without hiring | `accepted_bid_id` set, `accepted_maker_id` still null, status still `ready_to_print` — abandoning checkout hires nobody |
| 13 | **Payment → webhook → hire** | after paying: `paid_at`, `stripe_session_id`, `accepted_maker_id`, `status=in_progress` — all four only the webhook can set |
| 14 | Signed file delivery | maker mints a signed URL returning 206 + `application/octet-stream`, magic bytes `glTF` — the real uploaded file |
| 15 | Deliver | maker "Mark as delivered" → `status=delivered` |
| 16 | Close | buyer "Confirm delivery & close job" → `status=complete`, share card renders |
| 17 | All 3 emails delivered | see below |
| 18 | Security suite | `verify-security.sh` **36 passed, 0 failed** with both accounts and `FC_ALLOW_WRITE_PROBES=1` |

### Emails (all arrived, all rendered)

| Trigger | To | Subject |
|---|---|---|
| `notify-bid-placed` | buyer | "New bid on 'E2E test commission - please ignore'" |
| `notify-bid-accepted` | maker | "Your bid was selected — …" (8:04 PM) |
| `stripe-webhook` | maker | "You got the job — …" (8:08 PM), $65 / 5 days, **signed** `/storage/v1/object/sign/...?token=` link, 7-day expiry note |

### Stale documentation corrected

`d173fd5`'s claim that the Stripe webhook "has never been registered … nothing has ever
been sent to this endpoint" is **wrong**. Endpoint `we_1Tz3QPJyxvg6iKfnuW8EbFCr` is
registered and enabled, `STRIPE_WEBHOOK_SECRET` is set, a bogus signature is refused with
400, and this run drove a real event through it. `HANDOFF.md` has been updated (that plus
the Vercel → Cloudflare Pages correction).

---

## Findings

### F1 — MAJOR — CSP blocks `blob:`, so the uploaded-model 3D preview never renders

`site/_headers`, `connect-src`.

Uploading a `.glb` on `/create` in Model mode shows **"Preview unavailable"** and an empty
viewer. Every viewer asset loads fine (`model-viewer.js`, `three.module.js`,
`GLTFLoader.js`, `BufferGeometryUtils.js` — all 200). The failure is GLTFLoader fetching
the `blob:` object URL created at `app.js:640`. Proven in-page:

```js
fetch(URL.createObjectURL(file))         // -> "Failed to fetch"
// securitypolicyviolation event:
{ violatedDirective: "connect-src", blockedURI: "blob" }
```

`img-src` and `worker-src` already list `blob:`; `connect-src` was missed.

Video mode is unaffected — `setGeneratedPreview()` there receives a signed
`https://…supabase.co` URL (`app.js:610-611`), which is allow-listed.

**Fix:** add `blob:` to `connect-src` in `site/_headers`. One token.

**Status: FIXED and verified on production** (commit `4df8a88`). The model now renders and
the badge reads "Drag to inspect GLB".

**Correction to an earlier reading of this finding:** during the run I attributed the
job's `mesh_stats` being a bare filename to this bug. It is not. `app.js:636` sets
`meshStats.textContent = file.name` unconditionally for model uploads and nothing ever
replaces it with geometry, so the MESH field shows a filename whether or not the preview
renders — confirmed after the fix landed. That is the separate, already-known
"model-upload path does no geometry inspection" gap (`HANDOFF.md` Known Issues #3), not a
knock-on. Video mode is unaffected: it shows `Score N/100 (badge)` from the worker
(`app.js:604`).

It is still worth closing: a maker bidding on an uploaded model sees "model.glb" where they
expect triangle and vertex counts. The viewer already has the parsed geometry once the
preview loads, so the counts are available to write there now that the preview works.

### F2 — MAJOR — `makers.html` matched-jobs feed is fabricated and hides real jobs

`site/makers.js:48-54`:

```js
const jobs = [...(window.SEED_JOBS || [])];
const stored = JSON.parse(localStorage.getItem("pb_jobs") || "[]");
return [...stored, ...jobs];
```

It never calls `window.db.getJobs()`. After saving a `print_shop` / PLA / North America
profile the page said **"2 jobs match your profile as a print shop working with PLA"** and
listed two fabricated commissions (48 and 49 days old), each with a live "BID ON THIS"
button. The real commission — `ready_to_print`, PLA, North America, a textbook match —
**did not appear**.

So the one thing maker onboarding promises is a feed of jobs that do not exist, while
hiding the ones that do. `marketplace.html` is unaffected (it reads `public_jobs`).

**Fix:** make `loadJobs()` async and source it from `await window.db.getJobs()`, the same
call `marketplace.js` uses. Drop the `SEED_JOBS`/localStorage fallback or gate it behind
`?demo=1`.

**Status: FIXED and verified on production** (commit `4df8a88`). The same
`print_shop` / PLA profile that previously reported "2 jobs match" with two fabricated
cards now reports "0 jobs match" against the empty database, with the real empty state.
On error it renders an empty feed rather than falling back to seeds a maker could waste a
bid on.

### F3 — MAJOR — dashboard duplicates every card when you sign in from the dashboard

`site/dashboard.js:466-546`. Signing in through the modal on `/dashboard` rendered the
single commission **three times**; by the end of the session the maker's My Bids tab
rendered one bid **ten times**, each with its own live "Mark as delivered" button.

Confirmed a render bug, not data — `jobs` select returned 1 row while
`#commissions-grid` had 3 children.

Two causes compound:
1. `load()` appends and never clears — `commissionsGrid.appendChild(card)` (`:492`),
   same for `bids-grid` (`:510`) and `video-jobs-grid` (`:528`).
2. When signed out, `load()` is wired up **twice**: `onAuthChange((u) => { if (u) load(); })`
   (`:538`) *and* `requireAuth(load)` in the 400 ms fallback (`:544`). Signing in fires
   both, and Supabase emits more than one auth event, so `load()` runs repeatedly and
   appends a full set each time.

A fresh page load with an already-restored session renders once — which is why this was
easy to miss.

**Impact:** the buyer's account page shows duplicate commissions on the screen where they
are about to pay.

**Fix:** `grid.replaceChildren()` at the top of `load()`, plus a re-entrancy guard so
overlapping calls collapse into one round of queries. Both registrations were kept
deliberately — either one alone has a path where the tabs never leave their loading copy.

**Status: FIXED and verified on production** (commit `4df8a88`). Through the same modal
sign-in path that previously rendered 3 cards for 1 row: 1 DB row → 1 card, and the count
held at 1 across three consecutive sign-out/sign-in cycles.

### F4 — MINOR — the preview failure is swallowed silently

`app.js:486-492` — `catch { refs.viewerBadge.textContent = "Preview unavailable"; }` with no
`console.error`. This is why the console stays completely clean while the feature is
broken, and it is why F1 survived previous checks. Log the error in the catch.

### F5 — MINOR — buyer is invited to bid on their own commission

Opening your own job in the marketplace shows the full "PLACE A BID" panel with a "Set up
maker profile →" CTA. `marketplace.js` never compares `job.owner_id` to the signed-in user.
The DB does stop it, but only after the buyer has gone and made a maker profile. Show
"This is your commission" instead.

### F6 — MINOR — Cloudflare RUM runs after analytics consent is declined

Declining the banner correctly suppresses PostHog, but
`static.cloudflareinsights.com/beacon.min.js` still loads and `POST /cdn-cgi/rum` still
fires (204). The banner says "We use analytics to understand how FotosCraft is used", so
either declining should stop this too, or the copy should scope itself to PostHog.

### F7 — MINOR — auth modal heading doesn't follow the active tab

Heading stays "SIGN IN TO FOTOSCRAFT" after switching to the "Create account" tab.

### F8 — MINOR — empty marketplace blames filters that aren't set

With zero jobs and no filters applied it says "No jobs match the current filters."
Needs a distinct genuinely-empty state.

### F9 — MINOR — bid form's specialty ignores the maker profile

Profile is `print_shop`; the bid form's SPECIALTY select still defaults to "Model cleanup".
Default it from `maker_profiles.type`.

### F10 — MINOR — transactional emails are off-brand

The webhook email is green-themed; the site has been the blue/black figure-sheet design
since 2026-07-25. The redesign never reached the email templates.

---

## Not covered

- **Video → 3D reconstruction.** The local GPU worker on `127.0.0.1:8787` was down, and a
  run takes ~1.5 h. The whole video path — upload, `video-worker-proxy`, `video_jobs`,
  the My Video Jobs tab, and the `glbPreviewed` gate that blocks "Route to makers" in
  video mode — is untested. Worth noting F1 does *not* affect it.
- **Live-mode Stripe.** Everything here was sandbox.
- **Maker payouts.** There are none — no Connect, no escrow. Money lands in the platform
  account and payout is out-of-band, as `STRATEGY.md` already says.
