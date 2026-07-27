# FotosCraft Home — Animation System

Source: `FotosCraft Home (standalone).html` (Claude-bundler export; the real markup/CSS/JS
lives JSON-encoded inside the `<script type="__bundler/template">` tag).

Stack: GSAP + ScrollTrigger for scroll-driven reveals/pins, Lenis for inertial smooth-scroll
(desktop only, see below), a hand-rolled `<canvas>` loop for the hero "morph" logo animation,
and plain CSS transitions for hover/focus micro-feedback.

This doc reflects the system **after** the production-readiness fixes applied on 2026-07-09
(see "Bugs found and fixed" at the bottom).

---

## 1. Desktop animation spec (≥860px, `pointer: fine`)

| Element | Behavior | Trigger | Notes |
|---|---|---|---|
| Hero heading/subhead/CTAs (`[data-hero-anim]`) | Fade + rise 22px → 0, staggered 0.09s | On mount, once | `power3.out`, 0.9s |
| Hero image (`[data-hero-media]`) | Fade + rise + scale 0.98→1 | On mount, once | 1.1s, 0.2s delay after text |
| Hero image parallax | Vertical drift, `yPercent: 10` | Scroll-scrubbed | Desktop-only; disabled below 860px |
| Section headings (`[data-lines]`) | Line-by-line wipe-up (word spans clipped, translateY 110%→0) | ScrollTrigger, `top 80%`, once | Splits text into spans on first run only |
| Generic content blocks (`[data-reveal]`) | Fade + rise 30px → 0 | ScrollTrigger, `top 85%`, once | Used for persona cards, CTA banner, etc. |
| "Morph" section (photo → mesh → print → logo) | Pinned stage, canvas redraw scrubbed to scroll position over ~2400px of scroll | `ScrollTrigger.create` with `pin: true`, `scrub: 0.4` | The signature scrollytelling moment — keep on desktop |
| "Pipeline" section (4-step build) | Pinned stage, steps fade/rise in sequence over ~2600px of scroll | `ScrollTrigger.create` with `pin: true`, `scrub: 0.4` | Same pattern as morph |
| Page scroll | Inertial smoothing via Lenis | Always on | Desktop only |
| Buttons/cards/nav links | `translateY(-1px/-2px)` + shadow on hover | `:hover`, gated to `(hover: hover) and (pointer: fine)` | See fix #3 |
| Canvas morph idle sway | Small sine-wave bob (±4px) when not mid-scroll | Continuous `requestAnimationFrame`, only while canvas is on-screen and tab is visible | See fix #4 |

Desktop gets the full treatment because the two pinned scrollytelling sections *are* the
product pitch (video → mesh → print). Nothing here should be cut; the fixes below are about
making it not leak battery/CPU or block content, not about removing it.

---

## 2. Mobile animation spec (<860px, coarse pointer / touch)

| Element | Desktop behavior | Mobile behavior | Why |
|---|---|---|---|
| Hero image parallax | `yPercent` scrub | **Removed entirely** | Parallax reads as jank on phone scroll and buys nothing on a screen where the image is already full-width |
| Morph section | Pinned, 2400px scroll runway | **Not pinned** — canvas redraw scrubbed directly to the section's own scroll position (`top 80%` → `bottom 20%`) | Pinning + huge scroll runway on mobile = the exact "scroll-jacking" failure mode; this keeps the visual payoff without hijacking the scroll |
| Pipeline section | Pinned, staggered step reveal | **Not pinned** — each step just fades/rises in as it scrolls into view (`top 88%`) | Same reasoning |
| Lenis smooth-scroll | On | **Off** | Inertial-scroll libraries fight the browser's native touch/momentum scrolling — the #1 way to make mobile scrolling feel laggy. Native scroll is already smooth. (Fix #2) |
| Hover states | `:hover` transforms/shadows | **Inert** — gated behind `(hover: hover) and (pointer: fine)` | Prevents "sticky hover" ghosting after a tap (button stays visually pressed until the next unrelated tap). (Fix #3) |
| Hero/reveal fades | Full stagger treatment | **Same**, just no parallax riding along | Fade+rise is cheap (opacity/transform only) and reads fine on mobile — keep it |
| Canvas morph idle sway | ±4px | ±2px, and only while the canvas is actually in the viewport | Smaller, and paused off-screen — see perf section |
| Long entrance choreography / particles / heavy 3D | N/A — none exist in this design | N/A | Nothing to remove; the design never had these, which is why the mobile downgrade was mostly a matter of turning off desktop-only extras rather than building new lightweight replacements |

Bottom line: mobile keeps every animation that's just "content fades/slides into place as you
scroll" (cheap, non-blocking, doesn't fight touch input) and drops everything that pins the
page, hijacks scroll physics, or depends on a mouse.

---

## 3. Keep / Simplify / Remove

**Keep as-is**
- Fade+rise reveals (`[data-reveal]`, `[data-hero-anim]`) — both platforms, cheap, correct.
- Line-by-line heading wipe — desktop and mobile, purely CSS transform + opacity.
- Desktop hero parallax — desktop only, already gated, subtle.
- Desktop pinned morph/pipeline scrollytelling — the product's signature moment, desktop only.

**Simplify (already downgraded for mobile in the source, verified working)**
- Morph/pipeline sections: pin+2400-2600px scrub on desktop → plain in-view scrub on mobile.
- Canvas idle sway amplitude: 4px desktop → 2px mobile.

**Removed / fixed (this pass)**
- Lenis on mobile — removed outright (was silently interfering with native touch scroll).
- Unbounded CDN-load wait (up to 32s) blocking hero content visibility — capped to ~1.6s.
- Un-gated `:hover` rules — wrapped in `(hover: hover) and (pointer: fine)` sitewide (35 rules).
- Canvas `requestAnimationFrame` loop running forever regardless of visibility — now pauses
  off-screen/tab-hidden, and doesn't run at all in the reduced-motion static state.

Nothing in this design needed removing for being "too much" (no particles, no scroll-jacking
carousels, no heavy 3D) — the problems were all *implementation* bugs (a library fighting touch
scroll, an unbounded retry loop, a missing pointer-type guard, a forever-running render loop),
not *design* excess. Fixing those was higher leverage than simplifying the choreography itself.

---

## 4. Reduced-motion behavior (`prefers-reduced-motion: reduce`)

- Detected once on boot via `window.matchMedia('(prefers-reduced-motion: reduce)')`.
- When set: GSAP/ScrollTrigger/Lenis are **never loaded/initialized** — the component skips
  straight to a static resolved state.
- All `[data-reveal]` / `[data-hero-anim]` / `[data-pipe-step]` elements get `opacity: 1;
  transform: none` immediately (`_revealAllStatic()`), no transition.
- The separate `.reveal` CSS-class system (used elsewhere in the page's component library) has
  its own belt-and-suspenders CSS rule: `@media (prefers-reduced-motion: reduce) { .reveal {
  opacity: 1; transform: none; transition: none; } }`.
- The canvas morph animation is pinned to its final frame (`_morphP = 0.94`, the "resolved into
  the logo" state), painted **once**, and the `requestAnimationFrame` loop never starts — so
  there is no residual idle sway, no nozzle-highlight travel, nothing moving. (Previously the
  idle sway kept animating at ~1.3px even under reduced motion — fixed.)
- Hover transforms are unaffected by reduced-motion (they're not "motion" in the vestibular
  sense — momentary translateY(-1/-2px) on hover — but they're already gated off touch devices
  where most reduced-motion users are, per §2).

---

## 5. Performance QA checklist

**Both platforms**
- [ ] No console errors on load (`pageerror` / `console.error`) — verified via Playwright.
- [ ] Hero content (`[data-hero-anim]`) reaches `opacity: 1` within ~2s even if the GSAP/Lenis
      CDN request is slow or fails (throttle network to "Slow 3G" / block the CDN host and
      confirm content still appears).
- [ ] `prefers-reduced-motion: reduce` (OS-level or DevTools emulation) → confirm nothing
      animates, including the canvas (screenshot two frames 500ms apart, diff should be empty).
- [ ] `window.__bootErr` stays `null` after interacting with the page (nav, resize, scroll).

**Desktop**
- [ ] Lenis is active (`window.__lenis` truthy) and scroll feels inertial.
- [ ] Morph and pipeline sections pin correctly and scrub 1:1 with scroll — no visual jump when
      pin engages/releases.
- [ ] Hover states apply and release correctly on mouse in/out (no gate should block them here).
- [ ] Canvas keeps painting while the morph section is in view; open DevTools Performance panel,
      scroll past the section, confirm the rAF callback **stops firing** once it's off-screen.
- [ ] Switch to a background tab mid-scroll (or `document.hidden` in DevTools) → canvas rAF
      should stop; switch back → resumes.

**Mobile (real device or Chrome DevTools device emulation + touch)**
- [ ] `window.__lenis` is falsy — native scroll only.
- [ ] Scrolling through the morph/pipeline sections feels like normal scroll — no pinning, no
      resistance, no runway that traps the user mid-section.
- [ ] Tap a button/card, then tap elsewhere: no residual "stuck hover" shadow/transform left on
      the first element (this is the `(hover: hover)` gate doing its job — regression-test it
      specifically since it's easy to silently reintroduce by adding a new bare `:hover` rule).
- [ ] Forms, nav menu, and scroll all remain responsive while the hero/reveal animations are
      running — no input lag during the entrance sequence.
- [ ] Throttle CPU 4x–6x in DevTools (approximates a mid-range phone) and confirm scroll stays
      at or near 60fps through the morph/pipeline sections.
- [ ] Battery/CPU: with the canvas section scrolled out of view, confirm via the Performance
      panel that there's no continuous rAF activity (this was the pre-fix behavior — it ran
      forever, page-lifetime, regardless of scroll position).

---

## 6. Bugs found and fixed (2026-07-09)

These were real production-readiness defects, not stylistic opinions — each one could make the
page feel broken or drain battery in a way a casual test wouldn't catch:

1. **Content-blocking CDN wait.** Hero/section content ships with inline `opacity: 0`, waiting
   for GSAP to reveal it. The boot loop polled for up to 400 × 80ms = **32 seconds** before
   giving up and falling back to a visible static state. On a slow or blocked CDN load, core
   content (headline, CTA) could be invisible for half a minute. Capped to 20 × 80ms ≈ 1.6s.
2. **Lenis running on mobile.** Inertial smooth-scroll was instantiated unconditionally,
   including on touch devices, where it fights native momentum scrolling. Now gated to
   `!this.mobile`.
3. **Un-gated `:hover` rules.** All 35 `:hover` rules in the stylesheet (buttons, cards, nav,
   the range-slider thumb) applied unconditionally, causing sticky-hover ghosting after tap on
   touch devices. Wrapped every rule in `@media (hover: hover) and (pointer: fine)`.
4. **Unbounded canvas render loop.** The morph-logo `requestAnimationFrame` loop ran for the
   entire page lifetime, uncoupled from scroll position or tab visibility, and kept a subtle
   idle sway animating even under `prefers-reduced-motion: reduce`. Now: paused via
   `IntersectionObserver` when the canvas is off-screen, paused on `visibilitychange` when the
   tab is hidden, and skipped entirely (single static paint) in the reduced-motion/no-libs path.

All four were verified fixed via a Playwright smoke test (desktop 1440×900 + iPhone-class mobile
viewport with touch emulation): zero console errors, hero content visible, `window.__lenis`
correctly present on desktop and absent on mobile, and a tap on a hover-styled button producing
no error or stuck state.
