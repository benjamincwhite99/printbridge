# Icon Revamp Plan — fotoscraft.com

Written 2026-08-28. Source library cloned and audited:
`github.com/gorkem-bwl/animated-icons` (ISC; Lucide ISC / Heroicons MIT / Iconoir MIT).

---

## STATUS: built 2026-08-28 (uncommitted)

Scope taken: **Tier A, entry-draw only, Tier B out.** Deviations from the plan below,
each with its reason:

- **Nav toggle dropped.** Plan called it the weakest affordance on the site. Reading
  `figure-sheet.css:278` says otherwise: it is deliberately set in title-block lettering
  with a hairline rule, matching the header. A hamburger would make it generic. It is also
  the highest-risk touch point — 11 files, JS-bound aria state — for the weakest argument.
- **Toast dropped.** `showToast` (`app.js:106`) uses `textContent`. Adding a mark means
  `innerHTML`, and toast strings include `error.message` from the server. That trades a
  glyph for an XSS surface. Not worth it.
- **Marketplace + makers added.** They render the same `.job-status` component
  (`marketplace.js:76`, `makers.js:186`). Marking only the dashboard would ship one badge
  with two looks.
- **No sprite, no new engine.** `figure-sheet.js` already had a working draw-in. It was
  refactored into a re-armable `FigureSheet.draw(root)` so async-rendered cards join it.
  Every glyph is a `.fig-line`, so weight, colour, non-scaling stroke and motion all come
  from the sheet — the library contributes geometry and nothing else.
- **Monotone, not two-tone.** `.job-status.done` is an ink field with white lettering.
  `currentColor` is the only thing that survives both fields, and `DESIGN.md:89` does not
  grant a second hue.

### Two bugs found on the way

1. **Lucide dot-paths vanish under this line grammar.** `circle-help` and `triangle-alert`
   draw the dot of a "?"/"!" as `M12 17h.01` and rely on `stroke-linecap: round`.
   `.fig-line` is butt-capped, under which a zero-length segment renders as nothing.
   `build-icons.mjs` now re-cuts those as real filled `.fig-dot` circles.
2. **Pre-existing: the marketplace detail panel threw on the second open.**
   `marketplace.html:106` is `class="detail-job-status job-status"`; the old
   `badge.className = "job-status …"` dropped `detail-job-status`, so the next
   `querySelector(".detail-job-status")` returned null. `setJobStatus` now rebuilds the
   class list instead of assigning over it. Verified: two consecutive opens, no throw.

### Verified in Chrome against a local server

- 13 status badges render; all marks armed, measured, and drawn (39/39 strokes got `--len`).
- Reduced-motion path: an un-armed icon has no dasharray and renders complete.
- `[hidden]` still wins on the empty states (`styles.css:107` has the `!important` reset).
- Unknown status degrades to a text-only badge rather than throwing.
- Concatenated-scope check on 3 page bundles: no duplicate top-level `const`.
- 103 JS/CSS references across all 11 pages resolve 200.
- Homepage figures still arm with their 11 distinct stagger delays. (`is-drawn` never lands
  on the hero plate — confirmed **pre-existing** by A/B against the original script, and
  left alone.)

Cost: **12.9 KB uncompressed**, 14 glyphs. Not committed — on this repo, push to main is a
production release.

---

## 0. The finding that shapes everything

**The production site has no icon system.** Not a bad one — none.

Audit of `site/` (11 HTML pages, 2,368 lines):

| Thing | Count | What it actually is |
| --- | --- | --- |
| Inline `<svg>` in HTML | 15 | All bespoke *figures* — lead lines, reference numerals, the register-pair illustrations. Not icons. |
| Inline `<svg>` in JS | 2 | `app.js:941` (commission-success mark), `home-motion.js:206` (canvas overlay). |
| Icon CSS rules | 1 | `.cs-icon` in `styles.css:2622` — a flexbox centering wrapper, no glyph. |
| Emoji / dingbat icons | 0 | Affordances are text arrows (`→`) and words (`Menu`). |

So this is not a swap. It is **introducing an icon layer where none exists**, which means the
question is not "which library" but "should icons exist here at all, and in what grammar."

`DESIGN.md:91` already answers half of it:

> No rounded-square icon tiles above headings; **icons are drawn in the sheet's own line grammar
> or they are absent.**

And `DESIGN.md:70`:

> The world's native secondary motion is **a drawing being drawn**: lead lines and figure outlines
> render via `stroke-dashoffset` on entry, **once, never on loop**.

Both constraints are load-bearing. The plan below respects them rather than negotiating with them.

---

## 1. What the library actually is (measured, not from the README)

Cloned to scratchpad, 106 MB, 1,933 Lucide + 1,383 Iconoir + 324 Heroicons standalone SVGs plus
React/Vue/Svelte/Solid/WC builds.

**Verified by counting elements across all 1,933 Lucide SVGs** (baseline of 1,933 subtracted —
every file embeds the full stylesheet, which inflates a naive `grep -c`):

| Animation | Real elements using it | Share |
| --- | ---: | ---: |
| `al-anim-scale-pop` | 6,317 | **88%** |
| `al-anim-fade` | 637 | 8.9% |
| `al-anim-fill` | 260 | 3.6% |
| `al-anim-gear` | 197 | 2.7% |
| `al-anim-nudge` | 72 | 1.0% |
| everything else combined | ~140 | ~2% |
| `al-anim-draw` | **1** | **0.01%** |

Four findings follow from that table, and they set the whole approach:

1. **The README's headline claim is ~4% true.** "Semantic animations per category (bells ring,
   hearts beat, gears rotate, shields fill)" covers roughly 300 of ~7,600 animated elements.
   `bell-ring` is on 5 elements. `heart-beat` on 4. The overwhelming default is one springy
   `cubic-bezier(0.34, 1.56, 0.64, 1)` scale bounce applied to every path in the icon, staggered
   80ms apart. That is a *nice* effect; it is not this site's effect.

2. **The one animation this site wants is the one the library doesn't ship.** `al-anim-draw` /
   `al-anim-draw-line` animate `stroke-dashoffset` — exactly the figure-sheet motion identity — but
   they are dead code. Exactly **one** of 1,933 icons sets `stroke-dasharray`, and `--al-dash-len`
   is set in exactly one place. Without a dasharray, `stroke-dashoffset` keyframes are a no-op.
   The draw-in has to be authored, not adopted.

3. **No `prefers-reduced-motion` guard exists anywhere in the library** (0 matches across all three
   `dist/*/css/*.css`). `DESIGN.md:74` mandates it. This is a hard blocker on any drop-in.

4. **Accessibility is inverted for our use case.** Every icon hardcodes `role="img"` +
   `aria-label` + `<title>` with no `aria-hidden` escape hatch. A decorative icon next to the word
   it decorates gets announced twice. Nearly all of our slots are decorative.

Plus one packaging fact: **each standalone SVG embeds the entire ~6 KB stylesheet.** Inline 25 of
them naively and you have shipped 150 KB of duplicated CSS.

### What the library is genuinely worth

Strip the oversell and the real value is narrow but real: **the per-element split with delay
staggering.** Someone already broke each Lucide icon into its component paths, ordered them, and
assigned `al-delay-0…7`. That is the tedious part of authoring a draw-in, and it is done.

The geometry itself is just Lucide's, unmodified. The animation assignments are 88% one effect.

**Recommendation: use it as a pre-split source for ~25 icons. Do not take an npm dependency, do
not vendor `dist/`, do not ship the engine CSS as-is.** The `@animated-color-icons/*` packages are
React/Vue/Svelte/Solid — `site/` has no bundler, so they were never an option regardless.

---

## 2. Where icons actually go

An inventory of real slots, from reading the pages. Deliberately small — this is a drafting sheet,
not a dashboard, and every icon added is a claim that a word wasn't enough.

**Tier A — earns its place (build these):**

| Slot | File | Icon | Why it beats the word |
| --- | --- | --- | --- |
| Job status badge ×7 | `dashboard.js:302,422` | state marks | Scannable across a grid of cards; status is the primary read |
| Video job status ×5 | `dashboard.js:511-525` | state marks | Same — `running / complete / warnings / failed / stalled` |
| Nav toggle | all 11 `<header>` | menu ↔ close | `Menu` as text is the one genuinely sub-standard affordance on the site |
| Empty states ×3 | `dashboard.html:56,77,90` | one figure mark | Three near-identical text blocks; a mark differentiates the tabs at a glance |
| Toast | `#pb-toast` | success / error | Transient, read peripherally — the exact case where a glyph outperforms text |
| Commission success | `app.js:941` | replace existing | Already an ad-hoc 36px SVG; folds into the system |

**Tier B — argue for it, don't assume it:**
create.html drop zone, marketplace card metadata, pricing tier marks, FAQ disclosure chevron.

**Tier C — explicitly out of scope:** the 15 bespoke figures. They are the design. They do not get
replaced by Lucide geometry under any circumstance.

Total Tier A ≈ **18–25 glyphs**. Not 3,640.

---

## 3. The trap to avoid

The obvious delivery mechanism is an SVG sprite: one `assets/icons.svg`, referenced as
`<svg><use href="assets/icons.svg#fc-box"/></svg>`. **This does not work here.**

`<use>` instantiates its content into a **shadow tree**. Descendant selectors from the page
stylesheet do not cross that boundary, so `.al-icon-wrapper:hover .al-anim-draw { … }` will never
match the paths inside the symbol. This is true for same-document `<defs>` too, not only external
files. Inherited properties and CSS custom properties *do* cross — so a sprite is only viable if
every animation is re-expressed through registered `@property` custom props, which is a large
complexity tax for a page with ~25 glyphs.

**Use inline SVG markup with the stylesheet hoisted once.** Per-icon cost is ~200–400 bytes of
path data; the ~4 KB retuned engine CSS is paid once in `figure-sheet.css`. No shadow boundary, no
`@property` gymnastics, no extra request.

---

## 4. Phases

### Phase 1 — Harvest and retune (no site changes)

Build `outputs/printbridge/tools/build-icons.mjs`:

1. Read the ~25 chosen icons from the cloned `dist/svg/*.svg`.
2. Strip the embedded `<style>` block entirely.
3. **Reassign every animation class to `al-anim-draw` / `al-anim-draw-line`**, keeping the existing
   `al-delay-N` stagger. This is the substantive edit: it converts a spring-bounce library into a
   drawing-in library, which is what `DESIGN.md:70` requires.
4. **Compute `--al-dash-len` per path** via `getTotalLength()` (jsdom + `svg-path-properties`, or
   a headless Chrome pass) and emit it as an inline style. Without this step the draw animation is
   inert — see finding #2.
5. Restyle to the sheet's line grammar: `stroke-width: 1.5`, `stroke-linecap: butt`,
   `stroke-linejoin: miter`. Lucide's default round caps read as a consumer-app icon set and will
   fight the hairline rules.
6. Rewrite a11y: default `aria-hidden="true"` + `focusable="false"`; `role="img"` + `<title>` only
   for the Tier A slots where the icon is the sole carrier of meaning (status badges, nav toggle).
7. Emit `site/assets/icons/*.svg` fragments **and** `site/icons.js` (a plain `const FC_ICONS = {}`
   map of markup strings) for the JS-rendered status badges.

Output is deterministic and committed — no build step in the deploy path, consistent with how
`site/` already works.

### Phase 2 — Engine CSS

Append a scoped block to `figure-sheet.css` (not a new file — it is part of the world):

- Map two-tone to existing tokens: `--al-primary: var(--ink)`, `--al-secondary: var(--blueline)`.
  Do **not** introduce new hues; `DESIGN.md:89` prohibits a second accent.
- Keep only `al-anim-draw` and `al-anim-draw-line`. Delete the other 17 keyframe sets — they are
  ~4 KB of animations the design forbids.
- Retime to the sheet's easing (exponential ease-out, per `DESIGN.md:72`), not the library's
  `cubic-bezier(0.34, 1.56, 0.64, 1)` overshoot.
- **Add the `prefers-reduced-motion` guard the library lacks**: strokes render complete, no
  transition, no dashoffset. Non-negotiable per `DESIGN.md:74`.
- Decide hover-vs-entry. The library is hover-only; the sheet's grammar is *draw on entry, once*.
  Recommendation: entry-draw via the existing `figure-sheet.js` IntersectionObserver for
  in-sheet icons, hover-draw for interactive controls (nav toggle, buttons). This is a real
  divergence from the library and should be decided explicitly, not by default.

### Phase 3 — Wire in

- Tier A slots only. `dashboard.js` status maps first — highest value, single file, easy rollback.
- `<script src="icons.js?v=1">` added to the 6 pages that need it.
- **Cache-bust**: `figure-sheet.css?v=28 → v=29` in **all 11 HTML files**, `dashboard.js?v=10 →
  v=11`, `app.js?v=32 → v=33`. Missing one file is a silent no-op for returning visitors.
- **Script-collision check**: `icons.js` is a classic script sharing one global scope with
  `config.js`, `db.js`, `auth.js`, `app.js`, `dashboard.js`. A duplicate top-level `const` silently
  kills an entire file. Namespace everything under one `FC_ICONS` const and grep for collisions
  before shipping.

### Phase 4 — Verify

1. Every one of the 11 pages loads with a clean console (all scripts together, not in isolation).
2. Reduced-motion on: strokes complete, zero animation. Check in DevTools emulation.
3. Screen-reader pass: decorative icons silent, status badges announced once.
4. Visual diff against the figures — if a Lucide glyph sits next to a bespoke figure and reads as
   foreign, the glyph loses. `DESIGN.md:91` is the tiebreaker.
5. Byte delta: target < 12 KB total added, uncompressed.

---

## 5. Licensing

ISC (library) over ISC (Lucide). Compatible, but ISC **requires the copyright notice be retained**.
Emit an attribution header in the generated CSS block and the generated fragments — the build
script should write it, so it cannot be dropped by a later edit.

---

## 6. Open decisions

These change the work materially and are yours, not mine:

1. **Does this site want icons at all?** The strongest version of the argument is that it doesn't —
   `DESIGN.md` permits "or they are absent," the figures already carry the visual load, and 15
   hand-drawn figures beat 25 borrowed glyphs. If you want the smallest defensible version:
   **Tier A status badges only**, ~7 glyphs, one file changed.
2. **Entry-draw or hover-draw?** (Phase 2, last bullet.) Recommendation: entry for sheet content,
   hover for controls.
3. **Tier B in or out?** Recommendation: out for v1; revisit after the status badges are live.
