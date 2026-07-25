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

### The lettering ladder

A drafting standard does not carry a continuous type scale; it carries a fixed **lettering
ladder**, and every note on the sheet is set at one of its heights. ISO 3098 runs
2.5 / 3.5 / 5 / 7 / 10 / 14 / 20 mm — fine steps where notes live, root-2 leaps for titles.
This sheet is set on that ladder. **Ten heights, and nothing renders at a height that is not
one of them.** They are tokens in `figure-sheet.css`; author against the token, never a number.

| Token | Size | Role |
|---|---|---|
| `--t-micro` | 0.64rem | stamps, badges |
| `--t-letter` | 0.72rem | title-block fields |
| `--t-callout` | 0.82rem | actions, numerals |
| `--t-small` | 0.94rem | dense spec text |
| `--t-body` | 1.0625rem | specification text |
| `--t-lead` | clamp(1.05rem, 1.5vw, 1.22rem) | the abstract under a heading |
| `--t-h3` | clamp(1.15rem, 2vw, 1.5rem) | — |
| `--t-h2-sm` | clamp(1.5rem, 3vw, 2.3rem) | sheet sub-heading, plate caption |
| `--t-h2` | clamp(1.9rem, 4.4vw, 3.3rem) | — |
| `--t-h1` | clamp(2.5rem, 6vw, 4.7rem) | — |

At ≤860px the sheet reads one step smaller: `--t-body` drops to 1rem and `--t-lead` to
1.0625rem, so base, body and lead stay one height each instead of converging.

### Tracking follows the size regime

Caps set large are set close; caps set small open out so the strokes stay countable. Four
values, chosen by the size the element is set at — never by taste, and never a fifth:

- `--tr-display: -0.02em` — headings at `--t-h2-sm` and above
- `--tr-heading: 0.02em` — uppercase headings below display size
- `--tr-callout: 0.08em` — `--t-small` and `--t-body` uppercase; actions and numerals
- `--tr-letter: 0.14em` — `--t-micro` / `--t-letter` / `--t-callout`, the title-block alphabet

`letter-spacing` in em resolves against the declaring element's own font-size and then inherits
as a fixed length, so any child that sets its own size must restate its own tracking.

### Weight: six faces exist

Barlow loads 400 / 500 / 700; Barlow Semi Condensed loads 600 / 700 / 800. **Any other number
snaps silently to one of those six** — a stylesheet naming 850, 760 or 540 renders 800, 800 and
700, and the distinction it thinks it drew is not on the screen. Author only:
`--w-spec` 400, `--w-spec-med` 500, `--w-letter` 600, `--w-strong` 700, `--w-display` 800.

Leading: `--lh-display` 0.94, `--lh-heading` 1.15, `--lh-letter` 1.2, `--lh-spec` 1.62.

### Other rules

- Specification text: Barlow, measure 62–70ch. `.fs p` caps at 66ch; where a grid column is
  narrower than that the column is wrong, not the measure.
- Form controls step up to a 16px floor at ≤860px. Below it iOS zooms the viewport on focus.
- Reference numerals belong to the figures, where lead lines terminate in blueline numerals.
  They are available in prose as parenthesized blueline `(12)` where a figure genuinely has
  callouts to cite — but this is optional, not a mandate; the homepage keeps numerals inside
  the drawings and does not set them in the running copy.

Monospace is not used. This world's technical register comes from lettering and line, not from code
costume.

## Layout

### One border

A drawing is ruled to a border before anything is drawn on it, and **everything on the sheet
registers to that border.** The rail is `.fs-inner`: `min(--sheet-max, 100% − 2 × --gut)`, which
puts it at x=90 on a 1440px viewport and x=16 on a phone. Header, hero, body, hairline rules,
negative bands and footer all sit on it — the header and footer are the sheet's top and bottom
title blocks and are ruled inside the same frame, not floated free of it.

Only two indents step off the rail, and both are whole modules, so they read as deliberate:
the register column's blueline rule (+½ module) and the commission sheet's bordered field
(+1½ modules). The single full-colour plate is the one full-bleed element.

The header is the exception that proves it: it stays **full bleed**, because a border block on a
drawing runs to the sheet edge and the blue action is what anchors the bar. Its brand registers
to the rail through a rail-width *track* rather than padding — a percentage inside a grid item
resolves against that item's own track, which for an `auto` track is circular and falls back to
the gutter; a percentage in `grid-template-columns` resolves against the grid container and is
definite. The index links take an equal share of the slack (`flex: 1 1 auto`) so the ruling
reaches the actions instead of stopping halfway across an empty cell. The footer has no bleeding
block to anchor it, so it takes the rail as padding instead.

Pages carried over from `styles.css` lay out on a different container (`--max: 1180px`, 1rem
gutter) and several were clamped tighter still by `max-width: 760px / 860px`, which quietly beat
the `width` override written against them. If a band drifts off the rail, look for a `max-width`
before anything else.

### The division ladder

`.fs main` prints a **30px drafting grid**. That grid is the module: every division of the sheet
is a whole number of it, so the spacing system is literally drawn on the page. Six rungs, and
99.6% of measured spacing lands on one. Author against the rung, never a number.

| Token | Value | Role |
|---|---|---|
| `--d1` | 10px (⅓) | inside a control, a chip's inset |
| `--d2` | 15px (½) | label to field, row rhythm |
| `--d3` | 30px (1 module) | a card's inset, a tight gutter |
| `--d4` | 45px (1½) | the division between cells of one field |
| `--d5` | 60px (2) | a band inside a sheet |
| `--d6` | 90px (3) | a sheet against its neighbour |

The printed grid does not change with the viewport, so neither do the rungs — except that the
top three step down one at ≤860px (`--d4` 30, `--d5` 45, `--d6` 60), since 45px of horizontal
inset is twelve percent of a 390px sheet. Every value is still a whole number of modules.

Grid gutters use the same rungs and nothing else: 0 where hairline rules divide the cells
(the parties, the price plans, the title blocks), otherwise `--d2` through `--d5`.

Card grids are three-up at sheet width (`minmax(340px, 1fr)`). At four-up a job blurb came out
at 26ch — four words a line. **A column narrower than the measure is the column being wrong.**

Two things the ladder cannot see on its own:

- **A quarter module is too small to be the bottom rung.** Everything the old sheet spaced at
  11–13px collapsed onto it and control groups mushed together. A third of the module is the
  honest floor: 10 against 15 is a step a reader can actually see.
- **A 44px tap target is not 44px of ink.** `input[type=range]` draws a 2px track in the middle
  of its box, so spacing authored *around* the box put a label 40px off its own slider while the
  next field started 43px away — four evenly spaced lines, no grouping. Range inputs carry
  `margin-block: -14px` so the authored gap is the gap you see; the target itself is untouched.

### Sheets

The homepage is a sequence of full-composition **sheets** (`.fs-sheet` > `.fs-inner`), not a
stack of equal cards. Each sheet is led by an `.fs-figno` eyebrow that names the step or party
it documents ("Step 1", "Buyers", "Commission sheet") — a process label, not a running sheet
number. (There is no `SHEET n OF 5` count; that stamp was removed. Cards are reserved for
genuinely repeated objects, like the three parties.)

The sheet inventory the homepage actually runs:

- **Title sheet**: a bordered title-block header (brand + the index / navigation + an auth
  field), then the abstract H1 with a plain-language 1-2-3 (`.fs-steps` chips) and the blueline
  primary action on the left, and the hero figure as a framed plate with corner registration
  ticks (`.fs-hero-plate`) on the right.
- **Register pair**: a sticky figure plate beside an advancing specification column (see Motion).
- **Photostat-negative band**: the three parties (buyer, modeler, print shop), inverted.
- **Plate**: the single full-color photograph — the object as delivered.
- **Claims**: a numbered, hairline-ruled, expandable accordion (`.fs-claims`), the patent's own
  form, used where the content is genuinely enumerated.
- **Commission sheet**: a full-width blueline-wash closing call to action.

Figure fields carry the drawing at the scale it has in life, with a human-scale reference
wherever physical size is the visitor's real question. Grid rules and hairlines are 1px ink at
12–16% opacity. Radii are near-zero: drawing sheets have corners. `--radius: 2px` is the ceiling.

## Motion

**One authored moment: the register pair.** On the register sheet the figure plate is **sticky**
and holds still while the specification column advances past it. As each step scrolls to the
viewport centre the plate **cross-fades** to that step's figure, and the cited paragraph **locks
into register** — a hollow register mark fills blueline and an inset blueline rule runs up its
left edge, holding while the sentence is read, then releasing to the next. There is no transform
on the plate and no parallax scrub: an earlier half-rate drift was tried and cut because it read
as the block sliding rather than snapping into alignment. Prose contrast never dims — the lock is
signalled by the mark, the rule, and the plate swap alone.

The world's native secondary motion is **a drawing being drawn**: lead lines and figure outlines
render via `stroke-dashoffset` on entry, once, never on loop. Exponential ease-out from an
already-visible default — content is never hidden waiting for motion.

`prefers-reduced-motion` locks every sheet in permanent register and draws all strokes complete.
No parallax, no scrub, no smooth-scroll hijack in that mode.

## Components

- Title-block header with index links and an authentication field
- Framed hero plate (`.fs-hero-plate`) with corner registration ticks and a title-block caption
- Figure with lead lines, in-figure reference numerals, and a caption in title-block lettering
- Register pair: sticky figure plate that cross-fades + advancing specification column that locks
- Negative sheet: full-bleed inverted band (the parties)
- Plate: the single full-color photograph of the delivered object
- Claims list: numbered, hairline-ruled, expandable
- Primary action: blueline field, square corners, ink text on wash or sheet text on blueline
- Commission sheet: full-width blueline-wash closing call to action

## Prohibitions

Checked against the world's own materials, not against a linter.

- No gradient text, no glass, no glow. A drawing sheet has none of these.
- No rounded-square icon tiles above headings; icons are drawn in the sheet's own line grammar
  or they are absent.
- No second accent hue, no emerald, no purple, no neon.
- No generic uppercase tracked eyebrow floating on every section; the kicker is the `.fs-figno`
  and it earns its place by naming the step or party the sheet documents.
- Photography appears only where a real physical object does, and always in full color.
