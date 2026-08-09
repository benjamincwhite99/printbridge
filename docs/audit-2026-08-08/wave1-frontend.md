# Wave 1 — Frontend / `site/` Security Audit

Scope: everything in `site/` (the Cloudflare Pages deploy root). Read-only, no network,
no live DB. Cross-referenced against `supabase/migrations/` and the loose
`supabase-migration-00N.sql` files only to confirm what RLS actually enforces where a
client-side call depends on it — the edge functions and DB themselves are another
agent's territory.

No CRITICAL, HIGH, or MEDIUM findings. One LOW / hygiene item. Everything else in the
brief traces clean, with the reasoning shown below so it doesn't have to be re-derived.

---

## LOW: `safeUrl()` is defined but never called — dead code, not currently a hole
**File:** site/app.js:86-91
**Attack:** No exploit path exists today — every `href=` built from interpolated data in
the codebase uses `encodeURIComponent()` on a server-generated UUID (`job.id`), which
neutralizes both URL- and HTML-attribute-context injection. Checked every hit:
`site/dashboard.js:98` (static Twitter intent text), `:523` (`encodeURIComponent(job.id)`),
`site/makers.js:155` (`encodeURIComponent(job.id)`). The one raw `href` assignment,
`site/app.js:788` (`link.href = currentStlUrl`), is a Supabase Storage signed URL minted
by `db.signedUrl()`, not attacker-reachable data.
**Impact:** None currently. Risk is latent: `safeUrl()` exists specifically to validate a
URL is `https:` before it's trusted as an href (see its body — it round-trips through the
`URL` constructor and rejects anything that isn't `https:`), which reads like it was
written for a spot that either got refactored away or was never wired up. If a future
change puts a user- or maker-supplied string into an `href` (a portfolio link, a maker
website field, anything like that) and the author reasonably assumes `safeUrl()` is
already in use somewhere as precedent, they may skip calling it.
**Fix:** Either delete `safeUrl()` if there's no near-term use, or grep for it before
adding any new href built from non-UUID data and wire it in then. No code change needed
today.
**Confidence:** CONFIRMED (grepped every `href=` construction site-wide).

---

## Checklist walkthrough (items 1-8, per briefing)

### 1. Secret sweep — None found
- `site/config.js` decoded: the Supabase key's JWT payload is
  `{"iss":"supabase","ref":"upzezsbapkcdpaezrmox","role":"anon","iat":...,"exp":...}` —
  `role` is `anon`, confirmed by decoding, not assumed. The Stripe key is `pk_test_...`
  (publishable). Both are the two values the briefing says are correct.
- `git log --follow -p -- site/config.js`: full history has three prior states — a
  `PB_CONFIG` rebrand, an `sb_publishable_...` key (also a public-by-design key format),
  and the current anon JWT. No `service_role`, no `sk_live`/`sk_test` secret key, no
  `SUPABASE_SERVICE_ROLE_KEY` ever appears in that file's history.
- `git log --all -p -- site/` grepped for `sk_live`, `service_role`, `X-Worker-Key`,
  `ngrok`, `resend_`/`re_<token>` across the *entire* history of everything under
  `site/`: only comments *talking about* these concepts (e.g. "the worker's shared
  secret", "never reach the browser") — no actual secret value.
- Grepped current `site/` tree for `AKIA...`, `AIza...`, bearer tokens, API keys: the
  only `Bearer ${token}` usages are the caller's own live Supabase session token
  (`site/app.js:544`, `site/dashboard.js:121,144`, `site/db.js:334`) — that's the
  intended auth pattern, not a leak.
- The PostHog key (`phc_ApHrXMm8qLz9dyWobCpX9vCqwLLoSHYyUJYUcttkVKgd`, `site/app.js:10`)
  is a PostHog *project* key, which is designed to be public/client-side by PostHog's own
  model (it can only write events, not read data) — not a finding.

### 2. XSS — None found
- `safeText()` (`site/app.js:80-84`) is correct: it round-trips the string through a
  detached `<div>`'s `.textContent`/`.innerHTML`, which is the standard safe escape
  pattern (browser does the entity-encoding, not hand-rolled regex).
- Grepped every `innerHTML`/`outerHTML`/`insertAdjacentHTML`/`document.write` in
  `site/*.js` (auth.js, dashboard.js, app.js, makers.js, marketplace.js, home-motion.js)
  and traced each one:
  - `site/dashboard.js` (bid rows, job cards, maker bid cards, video job cards, shipment
    blocks): every interpolated field — `bid.bidder_name`, `bid.note`, `job.title`,
    `shipment.*` (buyer address / maker-typed tracking info, both explicitly called out
    in the code's own comment at line 168-170 as needing escaping since they come from a
    third party or another user) — goes through `safeText()`.
  - `site/marketplace.js` / `site/makers.js`: job titles, descriptions, materials,
    region, complexity — all through `safeText()`. The one place data is set via
    `.textContent` directly (`populateDetail()`, marketplace.js:158-178) is inherently
    safe regardless.
  - `site/auth.js`, `site/app.js` (consent banner, auth modal, commission-success modal,
    credit balance): all static markup or numeric/enum values (`balance`, hardcoded tab
    labels) — no user-controlled string reaches these `innerHTML` assignments.
  - `site/home-motion.js:209` (`box.innerHTML = svg`): the SVG string is built entirely
    from a `for` loop over a fixed numeric range — no external input.
- Would have been the standout finding the briefing anticipated ("an unescaped maker
  display name... HIGH") — checked `bid.bidder_name` specifically since it's a
  user-chosen maker name shown on the public-facing accept-bid modal and every bid row:
  it's wrapped in `safeText()` at `site/dashboard.js:44,226,401`. Not exploitable.

### 3. CSP and headers — None found
- Read `site/_headers` in full. `script-src 'self' 'sha256-...' https://us-assets.i.posthog.com https://static.cloudflareinsights.com`
  — no `unsafe-inline`, no `unsafe-eval`. Recomputed the import-map hash myself:
  `python3` sha256 of the exact `<script type="importmap">` byte content in
  `site/create.html` produces `sha256-/wBpHQZ1AIjekMtWcvUs2PKgwDlNsWeP+vR+nU/pl78=`,
  which matches the header exactly — the hash is live-accurate, not stale.
- `object-src 'none'`, `frame-ancestors 'none'` (plus `X-Frame-Options: DENY` as
  defense-in-depth), `base-uri 'self'`, `form-action 'self'` all present.
  `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`,
  and HSTS (`max-age=31536000; includeSubDomains`) all present.
- `connect-src` is not over-broad: `'self' blob:` plus exactly the Supabase project host,
  PostHog's two hosts, and the two Cloudflare Insights hosts — no wildcard, no
  unaccounted-for origin.
- Verified the one CSP-relevant claim I could check independently: the vendored
  `site/vendor/supabase/supabase.js` hashes to
  `sha384-3lSoufGjgosjqp3JDr/NReX3PjMd3SlC8wJ23CWFjB6DSFNf71I0DhcRTUm9MwgO`
  (`openssl dgst -sha384`), matching the record the `_headers` comment keeps of what's
  vendored — the file on disk is what it claims to be, not a stale/swapped copy.
- Confirmed `style-src 'unsafe-inline'` is real but the header's own comment already
  states why (inline `style` attributes + `el.style` writes; hashes don't cover
  attributes) — this is the documented, accepted trade-off, not an oversight.

### 4. Client-side trust (checkout/pricing) — None found; this is the one the briefing
flagged hardest, traced end to end
- `site/dashboard.js:startCheckout()` (line 108) sends **only** `{ jobId, bidId }` to
  `create-checkout-session` — no price, quantity, or tier in the request body. Its own
  comment says as much and the request body construction confirms it (line 123).
- Followed it into `supabase/functions/create-checkout-session/index.ts`: it fetches
  `bid.price` from the `bids` table server-side (line ~135, `.select("id, price,
  bidder_name, specialty")`) and builds the Stripe line item's `unit_amount` from that
  DB value, never from the request body. `quantity` is hardcoded to `1`. There's a `#5`
  comment in that file that says outright: "Fetch bid price from DB — never use a
  client-supplied price."
- `supabase/functions/create-credit-checkout/index.ts` (the model-credit purchase flow,
  triggered from `site/app.js:buyCredits()`): client sends only a `pack` *name*
  (`"single"|"three"|"ten"`), validated against `Object.prototype.hasOwnProperty.call`
  before indexing — blocks the classic `pack: "constructor"` prototype-pollution lookup
  trick — and the actual `cents` amount is read from a server-side `PACKS` const, never
  from the client.
- The one place the briefing's language ("checkout payload reads mesh_stats and
  printability straight off DOM nodes") actually refers to is **not** the Stripe
  checkout call — it's `site/app.js:1042-1058`, the `job` object built when a commission
  is *posted to the marketplace* (`insertJob`, going straight to PostgREST with the
  user's own anon-scoped session). `price_min`/`price_max` there are an advisory
  range shown to makers, not an amount anyone is charged — the real charge is always the
  maker's own `bid.price`, fetched server-side as above at the point of payment. Checked
  the `jobs` INSERT policy (`supabase/migrations/20260726203000_security_audit_007.sql`
  and `.../20260727070000_jobs_rate_limit.sql`) to make sure a forged job can't itself
  cause a charge or a payout: `WITH CHECK (auth.uid() = owner_id AND accepted_maker_id
  IS NULL AND accepted_bid_id IS NULL AND paid_at IS NULL AND status IN
  ('needs_quote','needs_cleanup','ready_to_print','routing'))` — a client can't insert a
  job that's already "hired" or "paid", and there's a 1/minute throttle trigger plus
  length caps on title/description/id/materials (migration 013). This closes the gap
  that migration's own comments describe finding and fixing.

### 5. Signed URL handling — None found
- `site/db.js:signedUrl()` (line 391) defaults to a 1-hour expiry; the video-upload path
  (`site/app.js:uploadVideoToWorker`) explicitly signs for 2 hours with a comment
  explaining why (cold-start latency on the worker). Both are short-lived, not "forever"
  links.
- Not logged: grepped every `console.*` call near `signedUrl`/`url` — the only one
  (`site/db.js:397`) logs `error.message` on failure, never the URL itself.
- Not leaked via Referer: `Referrer-Policy: strict-origin-when-cross-origin` is set
  globally in `_headers`, so a signed URL clicked as a same-page `<a href>` never sends
  its query string (the signature) to a third-party origin. The one place a signed URL
  becomes a real `<a>` element (`site/app.js:787-792`, "Download STL") is additionally
  built with `rel="noopener noreferrer"` explicitly, and the maker-side download
  (`site/dashboard.js:411-418`) uses `window.open(url, "_blank", "noopener,noreferrer")`
  — belt-and-suspenders beyond the header.
- Cross-user reachability: traced `create.html?videoJob=<id>` specifically (this is
  item 8 as well, see below) — the id is looked up through `video_jobs`, which has
  `RLS ... USING (auth.uid() = user_id)` (`supabase-migration-005.sql:38-40`) and no
  policy that would let one user's session read another user's row, so
  `db.getVideoJob()` can never hand back a `stl_path` (and therefore a signable path)
  belonging to a different account — an attacker's own signed-URL mint attempt against
  another user's id returns nothing to sign.

### 6. Auth state on the client — None found
- `site/auth.js` stores nothing itself; the session lives in `localStorage` because
  that's supabase-js's own default persistence for a SPA with no backend session store —
  standard for this architecture, not a bug introduced here.
- No CSS-hides-the-data pattern anywhere: every dashboard query in `site/db.js`
  (`getMyJobs`, `getBidsByBidder`, `getShipments`, `getMakerProfile`, `getMyVideoJobs`,
  `getVideoJob`) filters with `.eq("owner_id"/"bidder_id"/"user_id", userId)` at the
  query level, and the code's own extensive comments (`site/db.js:171-274`) explain that
  the *real* boundary is RLS, not the client-side filter — e.g. `getBidsByBidder`
  deliberately does three separate scoped reads instead of one embed specifically
  because an embed would have read the base `jobs` table through a bidder's row-level
  grant and exposed `owner_id`/`stripe_session_id`/etc. to anyone who placed one bid
  (a real hole migration 016 closed — noted here as evidence the client code was
  written with this exact threat model in mind, not as a current gap).
- No route in `site/dashboard.js` fetches an unscoped table and filters client-side —
  checked every `.select("*")` call in `site/db.js` and each one carries a matching
  `.eq()`.

### 7. Third-party and supply chain — None found
- `site/vendor/` inventory: `supabase/supabase.js` (hash-verified above),
  `three/three.module.js`, `three/GLTFLoader.js`, `utils/BufferGeometryUtils.js` — all
  same-origin, self-hosted, no CDN reference from any HTML file (grepped every
  `<script src=` across all 11 HTML pages — every JS include is a same-origin relative
  path or `/`-rooted path).
- The only cross-origin resource loaded from markup is the Google Fonts stylesheet
  (`fonts.googleapis.com/css2?...`), which is CSS, not script — it can't execute JS, and
  it's covered by `style-src`/`font-src` in the CSP, not `script-src`. Not SRI-able (SRI
  doesn't apply to `<link rel=stylesheet>` the browser follows for `@import`-style font
  CSS the way it does for direct `<script src>`), and this is the standard, low-risk way
  to consume Google Fonts.
- PostHog (`us-assets.i.posthog.com`) and Cloudflare Insights are injected at runtime,
  not present in markup, and both are already accounted for in the CSP's `script-src`
  and `connect-src` — matches the extensive documentation already in `_headers` about
  exactly this gap having been caught and closed on 2026-07-26.
- `cdn.jsdelivr.net` is fully gone (confirmed by grep — zero references anywhere in
  `site/`), consistent with the `_headers` comment describing that removal and the
  floating-tag supply-chain risk it closed.

### 8. Query-param handling (`create.html?videoJob=<id>`) — None found
- `site/app.js:loadVideoJobFromQuery()` (line 698) reads the `videoJob` param with no
  client-side format/ownership validation and passes it straight to
  `window.db.getVideoJob(jobId)`.
- The server-side check is real, not assumed: `video_jobs` RLS
  (`supabase-migration-005.sql:38-40`) is `FOR SELECT USING (auth.uid() = user_id)` with
  explicitly **no INSERT/UPDATE/DELETE policy for authenticated users** ("only the
  service-role callers... write rows" — comment on line 33-34), so this table can only
  ever be read back scoped to the caller's own `auth.uid()`. Passing a stranger's job id
  in the URL returns zero rows (`maybeSingle()` → `null`), which the code already
  handles as the "not delivered yet" case (`if (!job || !job.stl_path) { backToIntake();
  return; }`) rather than as an error — so guessing another user's id degrades
  gracefully to "no model" instead of leaking anything.
- No open-redirect pattern: the only params that become URLs are `videoJob` (consumed as
  a DB lookup key, never reflected into a URL) and `credits=success` (a boolean flag,
  triggers a poll loop, never a redirect target). `site/pricing.js`'s `budget`/`size`/
  `material` params are appended to a same-origin `create.html?...` link
  (`window.location.href = \`create.html?${params}\``) — no external destination is ever
  constructed from user input anywhere in `site/`.

---

## Overall note
This is the frontend after eight prior audit passes and it shows — every trust boundary
the briefing asked me to re-verify (price authority, RLS-vs-client-filter, signed-URL
scope, CSP hash freshness) checked out on direct inspection rather than on the strength
of a comment claiming it does. The one thing worth a follow-up is confirming
`site/vendor/three/*` doesn't drift the way the old jsDelivr `supabase-js` tag did —
there's no automated pin/verify script for the Three.js vendor files the way
`update-supabase-js.sh` exists for Supabase, so if those files are ever hand-updated,
nothing catches a bad copy-paste. Not a current finding (files match what a Three.js
build looks like, no injected code found), just a gap in the same tooling pattern that
already protects `supabase.js`.
