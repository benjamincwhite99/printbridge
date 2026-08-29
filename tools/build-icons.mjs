/* ============================================================================
   BUILD-ICONS — harvests a small, fixed set of Lucide glyphs and re-authors
   them into the figure sheet's own line grammar.

   Source: Lucide (ISC, https://lucide.dev), read from the `lucide-static` npm
   package. The first build read the same geometry out of a 106 MB clone of
   github.com/gorkem-bwl/animated-icons; nothing of that library survived the
   harvest but the paths, which are Lucide's unmodified. Its animation engine was
   discarded wholesale — 88% of its animated elements carry one springy scale-pop,
   which DESIGN.md's motion section forbids, and its one stroke-dashoffset
   animation is dead code (a single icon of 1,933 sets a dasharray, without which
   the keyframes are a no-op). The site already owns a working draw-in — the
   .draws / .is-armed / .is-drawn system in figure-sheet.js — so the emitted
   markup joins that instead of shipping a second engine. Reading Lucide directly
   drops the clone from the loop; a lucide-static clone still resolves, see
   svgPath() below.

   Every path is emitted as .fig-line, which is the same class the hand-drawn
   figures use. That is what makes an icon here obey DESIGN.md:91 ("icons are
   drawn in the sheet's own line grammar"): weight, colour, non-scaling stroke
   and draw-in all arrive from the sheet, not from Lucide.

   Output is committed. There is no build step in the deploy path.

   Usage:  npm i --prefix <tmp> lucide-static
           node build-icons.mjs <tmp>/node_modules/lucide-static <path-to-site>
   Needs:  nothing at runtime. Stroke lengths are measured by figure-sheet.js via
           getTotalLength(), exactly as they are for the figures.
   ========================================================================== */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [, , SRC, SITE] = process.argv;
if (!SRC || !SITE) {
  console.error("usage: node build-icons.mjs <lucide-static-dir> <site-dir>");
  process.exit(1);
}

/* The glyph set. Deliberately small: on a drawing sheet an icon has to beat the
   word it sits next to, and most of this site's words already win. */
const GLYPHS = [
  "wrench",         // needs_cleanup
  "printer",        // ready_to_print
  "circle-help",    // needs_quote
  "route",          // routing
  "hourglass",      // in_progress / video running
  "truck",          // shipped
  "package-check",  // delivered
  "circle-check",   // complete + commission-submitted mark
  "triangle-alert", // complete_with_warnings
  "circle-x",       // failed
  "circle-pause",   // stalled
  "file-plus",      // empty: no commissions
  "search",         // empty: no bids / no results
  "video",          // empty: no video jobs; create video mode

  // Public pages. The first pass put marks only on status badges and dashboard
  // empty states, which meant ten of eleven pages had none and a logged-out
  // visitor saw zero. These are the slots a visitor actually passes through.
  "layers",         // marketplace "all jobs" filter; dashboard commissions tab
  "box",            // create model mode
  "camera",         // pricing: getting started
  "package",        // pricing: full commission
  "shield-check",   // faq: quality & trust
  "banknote",       // faq: pricing & payment; create estimate; card meta price
  "hand-coins",     // dashboard bids tab; makers plans

  // Second pass. The first left the site half-marked: a component that carried a
  // mark in one place sat bare in another. These finish those patterns rather
  // than opening new ones.
  "house",          // makers: Hobby plan
  "store",          // makers: Shop plan
  "factory",        // makers: Studio plan
  "circle-user",    // dashboard: "My Account" kicker
  "shapes",         // marketplace: "All materials" filter
  "disc-3",         // marketplace: PLA — the spool
  "droplet",        // marketplace: Resin
  "waves",          // marketplace: Nylon
  "flask-conical",  // marketplace: PETG
  "book-open",      // faq: page kicker
  "lock",           // privacy: page kicker
  "file-text",      // terms: page kicker
  "file-x",         // 404: "sheet not on file"
  "menu",           // nav toggle, closed
  "x",              // nav toggle, open
  "clock",          // card meta: timeline
  "inbox",          // makers: the matched-jobs feed
];

/* Geometry elements Lucide uses. All are SVGGeometryElement, so getTotalLength()
   measures them and the existing draw-in needs no special case. */
const SHAPE = /<(path|circle|rect|line|polyline|polygon|ellipse)\b([^>]*?)\/>/g;

/* Attributes worth carrying over. Everything else on the source element is the
   library's animation wiring (class="al-primary al-anim-scale-pop al-delay-2",
   inline style hooks) and is dropped. */
const KEEP = /\s(d|cx|cy|r|rx|ry|x|y|x1|y1|x2|y2|width|height|points)="([^"]*)"/g;

/* "M12 17h.01" and friends: a move-to followed by a sub-unit line. Matched per
   subpath, because Lucide packs more than one of them into a single d — see
   dotsIn(). */
const POINT_PATH = /^M\s*(-?[\d.]+)[\s,]+(-?[\d.]+)\s*[hv]\s*-?0?\.0\d*$/i;

/* Returns one {x, y} per subpath when EVERY subpath of `d` is one of those
   hairline dots, else null. banknote's `M6 12h.01M18 12h.01` is the case the
   single-subpath test missed: it fell through to .fig-line and shipped as two
   butt-capped zero-length segments, i.e. as nothing. */
function dotsIn(d) {
  const subs = (d || "").trim().split(/(?=[Mm])/).filter(Boolean);
  if (!subs.length) return null;
  const dots = subs.map((sub) => POINT_PATH.exec(sub.trim()));
  return dots.every(Boolean) ? dots.map((m) => ({ x: m[1], y: m[2] })) : null;
}

/* Upstream geometry this build deliberately holds at the shape already on the
   site. Lucide 1.37 redrew circle-check's tick as `m16 9-5.5 5.5L8 12`, a longer
   stroke entering at a different angle. package-check and shield-check still
   carry the older `m9 12 2 2 4-4`, and all three appear on the same pages — a
   completed status badge, a delivered badge, the FAQ's quality group. Taking the
   new one would ship two ticks that mean the same thing and don't match.

   Each entry is [upstream, pinned]. Remove one when upstream redraws the rest of
   the family and the set can move together. */
const PATH_PIN = {
  "circle-check": [["m16 9-5.5 5.5L8 12", "m9 12 2 2 4-4"]],
};

/* A pin whose `from` no longer appears upstream is not harmless: it stops firing
   silently and the drift it existed to stop ships on the next build. Counted
   here and asserted after the harvest. */
let pinned = 0;

/* lucide-static keeps its glyphs in icons/; a clone of the animated-icons
   library keeps the same geometry under dist/svg/. Either resolves. */
function svgPath(name) {
  const flat = join(SRC, "icons", `${name}.svg`);
  return existsSync(flat) ? flat : join(SRC, "dist", "svg", `${name}.svg`);
}

function harvest(name) {
  const raw = readFileSync(svgPath(name), "utf8");
  /* animated-icons embeds the whole ~6 KB engine stylesheet in every file and
     the shape regex would happily match inside it. Plain Lucide has no <style>
     at all — hence the guard; an unconditional slice(indexOf + 8) silently ate
     the first seven characters of the file. */
  const cut = raw.indexOf("</style>");
  const body = cut === -1 ? raw : raw.slice(cut + 8);

  const shapes = [];
  for (const [, tag, attrs] of body.matchAll(SHAPE)) {
    let kept = "";
    const attr = {};
    for (const [, k, v] of attrs.matchAll(KEEP)) { kept += ` ${k}="${v}"`; attr[k] = v; }
    if (!kept) continue;

    for (const [from, to] of PATH_PIN[name] || []) {
      if (attr.d !== from) continue;
      attr.d = to;
      kept = kept.replace(`d="${from}"`, `d="${to}"`);
      pinned++;
    }

    /* Lucide draws the dot of a "?" or "!" as a hairline path 0.01 units long
       and leans on stroke-linecap: round to make it visible. This sheet's line
       grammar is butt-capped, under which a zero-length segment renders as
       nothing at all — the dot silently disappears. Re-cut those as real filled
       dots, tagged .fig-dot so they use the figures' existing fade-in reveal
       rather than a draw the eye cannot follow. */
    const dots = tag === "path" ? dotsIn(attr.d) : null;
    if (dots) {
      for (const { x, y } of dots) {
        shapes.push(`<circle cx="${x}" cy="${y}" r="0.85" class="fig-dot"/>`);
      }
      continue;
    }

    shapes.push(`<${tag}${kept} class="fig-line"/>`);
  }
  if (!shapes.length) throw new Error(`no geometry harvested from ${name}`);

  /* aria-hidden by default: every slot in this revamp sits beside the word it
     illustrates, so announcing it would read the status twice. The two callers
     that need a name pass their own aria-label on the wrapper, not here. */
  return (
    `<svg class="fc-icon draws" viewBox="0 0 24 24" ` +
    `aria-hidden="true" focusable="false">${shapes.join("")}</svg>`
  );
}

const built = Object.fromEntries(GLYPHS.map((n) => [n, harvest(n)]));

const declared = Object.values(PATH_PIN).reduce((n, list) => n + list.length, 0);
if (pinned !== declared) {
  throw new Error(
    `${declared} path pin(s) declared, ${pinned} matched — upstream geometry moved. ` +
    `Re-check PATH_PIN against the current Lucide before trusting this output.`
  );
}

const out = `/* ============================================================================
   ICONS — generated by tools/build-icons.mjs. Do not hand-edit.

   Geometry from Lucide (ISC License, https://lucide.dev), read from the
   lucide-static package. Line grammar, colour and
   motion are this site's, not theirs: every shape is a .fig-line, so it picks up
   the same 1.15px non-scaling stroke and the same draw-on-entry as the hand-drawn
   figures. See figure-sheet.css and figure-sheet.js.

   Classic script — this file shares one global scope with config.js, db.js,
   auth.js, app.js and dashboard.js. Everything below hangs off FC_ICONS.
   ========================================================================== */
"use strict";

const FC_ICONS = ${JSON.stringify(built, null, 2)};

/* Returns markup, or "" for an unknown name. Never throws: a missing glyph must
   degrade to a text-only badge, not take the card down with it. */
function fcIcon(name) {
  return FC_ICONS[name] || "";
}
`;

writeFileSync(join(SITE, "icons.js"), out);
console.log(`wrote ${join(SITE, "icons.js")} — ${GLYPHS.length} glyphs, ${out.length} bytes`);
