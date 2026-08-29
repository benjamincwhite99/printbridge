#!/usr/bin/env node
// The icon set has two delivery paths and only one of them is generated.
// JS call sites read fcIcon(name) out of icons.js, so they follow a rebuild.
// Static HTML pastes the markup inline — pricing.html, dashboard.html, the
// filter pills, the page kickers, the nav toggle — and those copies do NOT
// follow a rebuild. They are snapshots of whatever icons.js said the day they
// were pasted.
//
// That is not hypothetical. build-icons.mjs shipped a fix for Lucide's
// multi-subpath dot paths (banknote's `M6 12h.01M18 12h.01`, which renders as
// nothing under this sheet's butt caps). Regenerating icons.js fixed the glyph
// everywhere it was called by name — and left the FAQ page still serving the
// broken copy from its own HTML, which is the one place a visitor could see it.
//
// This test asserts every inline .fc-icon in site/*.html is byte-identical to a
// current entry in icons.js.
//
//   node tests/icons-inline.test.js
//
// To see it fail on the known-bad case, put the old geometry back:
//   sed -i '' 's|<circle cx="6" cy="12" r="0.85" class="fig-dot"/><circle cx="18" cy="12" r="0.85" class="fig-dot"/>|<path d="M6 12h.01M18 12h.01" class="fig-line"/>|' site/faq.html
//
// When it fails: re-run tools/build-icons.mjs, then paste the current markup
// over the stale copy. Never hand-edit the geometry in either place.
const fs = require("fs"), path = require("path");
const SITE = path.join(__dirname, "..", "site");

const src = fs.readFileSync(path.join(SITE, "icons.js"), "utf8");
const ICONS = JSON.parse(src.slice(src.indexOf("{"), src.lastIndexOf("};") + 1));

// The nav toggle ships its two marks without `draws` on purpose: persistent
// chrome should not redraw on every page load, and the close mark starts
// display:none, where the IntersectionObserver that lands .is-drawn never
// fires. Both spellings are legitimate; nothing else about the markup may vary.
const known = new Map();
for (const [name, markup] of Object.entries(ICONS)) {
  known.set(markup, name);
  known.set(markup.replace('class="fc-icon draws"', 'class="fc-icon"'), name);
}

let found = 0, stale = 0;
for (const file of fs.readdirSync(SITE).filter((f) => f.endsWith(".html"))) {
  const html = fs.readFileSync(path.join(SITE, file), "utf8");
  for (const m of html.matchAll(/<svg class="fc-icon[^"]*"[\s\S]*?<\/svg>/g)) {
    found++;
    if (known.has(m[0])) continue;
    stale++;
    console.error(`\n  FAIL  ${file} — inline mark does not match any glyph in icons.js`);
    console.error(`        ${m[0].slice(0, 160)}…`);
  }
}

if (stale) {
  console.error(`\n  ${stale} of ${found} inline marks are stale. Rebuild and re-paste.\n`);
  process.exit(1);
}
console.log(`  PASS  ${found} inline marks match icons.js`);
