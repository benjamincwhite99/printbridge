# Design

## Visual System

FotosCraft is drawn as a **patent figure sheet**: the language invented to describe an object
precisely enough that a stranger somewhere else can build it. That is the product's actual job,
so the site is a specification, not a landing page. Ink line on sheet stock, FIG. numbering,
lead lines terminating in reference numerals, section hatching, exploded views, a title block.
Dark passages are not "a dark theme" — they are the **photostat negative** of the same sheet.

The system's one rule that carries the mechanism: **drawings are monochrome; the physical object
is the only thing on the site rendered in full color.** A visitor scrolling a page of ink line and
arriving at a photograph of a real printed object experiences the product's promise as a change of
medium, not a claim.

Scene that decides light vs dark: someone at a kitchen table in daylight, or on a couch at night,
holding a phone with a video of a thing they want a copy of. Paper is the honest ground; the
negative bands are the deliberate counter-rhythm, never the default.

## Color

Restrained by system, committed at page scale — the negative bands invert whole regions rather
than tinting accents.

- Sheet: `#fbfbfa` — drawing stock, cool-neutral. **Never cream, parchment, or ivory.**
- Sheet edge / rule: `#e4e3df`
- Ink: `#14130f` — line work and type
- Ink muted: `#57544c` — secondary spec text on sheet
- Blueline: `#1d4ed8` — the reprographic proof color. Owns callout numerals, lead lines, the
  primary action, active and checked states. The only hue in the system.
- Blueline wash: `#e8eefc` — fills a region the proof layer owns
- Negative ground: `#14130f`, negative line `#fbfbfa`, negative muted `#a29e94`

Full-color photography is exempt and is the point. No second accent hue is ever introduced; if
something needs emphasis, it gets weight, scale, or the blueline.

## Typography

Barlow (body/spec) and Barlow Semi Condensed (lettering) — one family, two widths. The drafting
alphabet is single-stroke vertical gothic, so the whole sheet is set in it; no serif appears.

- Display / sheet headings: Barlow Semi Condensed, 700–800, uppercase, tracking -0.02em, max 6rem
- Callouts, numerals, title-block fields: Barlow Semi Condensed, 600, uppercase, tracking 0.08em
- Specification text: Barlow 400/500, 1.05rem, measure 62–70ch
- Reference numerals in copy are set in blueline and parenthesized — `(12)` — matching the drawing

Monospace is not used. This world's technical register comes from lettering and line, not from code
costume.

## Layout

The homepage is a numbered specification, `SHEET n OF 5`, and each sheet is a full composition
rather than a stack of equal cards. Cards are reserved for genuinely repeated objects.

- Title block: a bordered header carrying brand, sheet number, and the index (navigation)
- Figure field: the drawing at the scale it has in life, overflowing its column when the subject
  is monumental, with a human-scale reference wherever physical size is the visitor's real question
- Specification column: prose that cites reference numerals present in the adjacent figure
- Claims: a numbered list, the patent's own form, used where the content is genuinely enumerated

Grid rules and hairlines are 1px ink at 12–16% opacity. Radii are near-zero: drawing sheets have
corners. `--radius: 2px` is the ceiling.

## Motion

**One authored moment, the two-speed argument.** The specification column scrolls in front; the
figure field drifts behind at roughly half rate; at each lock point the sheet snaps into register
so a sentence sits exactly on the callout it cites, holds while the sentence is read, then releases.
That register-and-release is the page's whole motion identity.

The world's native secondary motion is **a drawing being drawn**: lead lines and figure outlines
render via `stroke-dashoffset` on entry, once, never on loop. Exponential ease-out from an
already-visible default — content is never hidden waiting for motion.

`prefers-reduced-motion` locks every sheet in permanent register and draws all strokes complete.
No parallax, no scrub, no smooth-scroll hijack in that mode.

## Components

- Title block header with index links and an authentication field
- Figure with lead lines, reference numerals, and a caption in title-block lettering
- Register pair: sticky figure field + advancing specification column
- Negative sheet: full-bleed inverted band
- Claims list: numbered, hairline-ruled, expandable
- Primary action: blueline field, square corners, ink text on wash or sheet text on blueline

## Prohibitions

Checked against the world's own materials, not against a linter.

- No gradient text, no glass, no glow. A drawing sheet has none of these.
- No rounded-square icon tiles above headings; icons are drawn in the sheet's own line grammar
  or they are absent.
- No second accent hue, no emerald, no purple, no neon.
- No uppercase tracked eyebrow on every section; the sheet number is the kicker and it is a system.
- Photography appears only where a real physical object does, and always in full color.
