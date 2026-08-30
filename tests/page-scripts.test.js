#!/usr/bin/env node
// Every page's classic scripts share ONE global lexical scope. Two files that
// both declare `const X` at top level are a SyntaxError in the second one, and
// the browser kills that whole file — silently, unless someone is watching the
// console.
//
// That is not hypothetical. Commit 2d0bb47 added `const PLATFORM_FEE_RATE` to
// app.js, which loads on all 11 pages, while dashboard.js and pricing.js had
// already declared it. Both files died at parse time and stayed dead in
// production for two weeks: the dashboard sat on "Loading your commissions…"
// forever and the pricing calculator never ran. Eight security audits missed
// it because nothing here had ever executed a page's scripts together.
//
// This test loads each HTML page's own <script src> files into a single V8
// context, in document order, exactly as a browser would.
//
//   node tests/page-scripts.test.js
//
// To see it fail on the known-bad case, put the declaration back:
//   sed -i '' 's/^const FEE_RATE_SOURCE/const PLATFORM_FEE_RATE/' site/pricing.js
//
// It also catches duplicate top-level `function` declarations, which do NOT
// throw — the later file's copy silently replaces the earlier one, so the two
// can drift apart with no error anywhere. To see that half fail, re-add:
//   function solidVolumeCm3(c) { return 0.08 * Math.pow(c, 3); }
// to site/pricing.js.
const fs = require("fs"), path = require("path"), vm = require("vm");
const SITE = path.join(__dirname, "..", "site");

let failures = 0;
const pages = fs.readdirSync(SITE).filter((f) => f.endsWith(".html"));

for (const page of pages) {
  const html = fs.readFileSync(path.join(SITE, page), "utf8");
  // local <script src="..."> only, in document order; skip CDN/vendor blobs
  const srcs = [...html.matchAll(/<script[^>]+src="([^"]+)"/g)]
    .map((m) => m[1])
    .filter((s) => !/^https?:/.test(s))
    .map((s) => s.split("?")[0].replace(/^\.\//, ""));

  const ctx = vm.createContext({
    window: {}, document: {}, navigator: {}, location: {}, console,
    setTimeout, clearTimeout, setInterval, clearInterval, fetch: () => {},
  });
  ctx.window = ctx;

  // Duplicate top-level `function` declarations are NOT a SyntaxError — the
  // later file's copy silently replaces the earlier one — so the loop below
  // cannot see them and `solidVolumeCm3` sat duplicated across app.js and
  // pricing.js unnoticed. Same failure mode as PLATFORM_FEE_RATE, no symptom
  // until the two copies drift. Track declarations by name and file instead.
  const declaredIn = new Map();

  for (const src of srcs) {
    const file = path.join(SITE, src);
    if (!fs.existsSync(file)) continue;
    const source = fs.readFileSync(file, "utf8");

    // Column 0 only: an indented `function` is nested, not top level. Modules
    // and IIFE-wrapped files have their own scope and cannot collide.
    if (!/<script[^>]+type="module"[^>]*>/.test(html)) {
      for (const m of source.matchAll(/^function\s+([A-Za-z_$][\w$]*)/gm)) {
        const name = m[1];
        const prev = declaredIn.get(name);
        if (prev && prev !== src) {
          console.log(`  FAIL  ${page}: function ${name} declared in both ${prev} and ${src} — the later one silently wins`);
          failures++;
        } else {
          declaredIn.set(name, src);
        }
      }
    }

    try {
      // Same context for every file on the page = same global lexical scope.
      new vm.Script(source, { filename: src }).runInContext(ctx);
    } catch (e) {
      if (e instanceof SyntaxError || /has already been declared/.test(e.message)) {
        console.log(`  FAIL  ${page}: ${src} — ${e.message}`);
        failures++;
      }
      // Runtime errors (no real DOM) are expected and not what this test is for.
    }
  }
}

if (failures) {
  console.log(`\n${failures} page script collision(s) — those files do not run AT ALL in a browser.`);
  process.exit(1);
}
console.log(`  PASS  ${pages.length} pages: no top-level const/let/class or function collisions`);
