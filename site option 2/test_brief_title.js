// Run: node test_brief_title.js
// Guards the one piece of non-trivial logic in the marketplace-title fix: a
// title derived from a free-text brief. The old version sliced 65 characters,
// which made every card print the same sentence twice.
const assert = require("assert");
const fs = require("fs");

// app.js is browser-only (it touches document at load), so pull just this one
// function out of the real file rather than requiring it or keeping a copy here
// that would drift.
const src = fs.readFileSync(require("path").join(__dirname, "app.js"), "utf8");
const fn = src.match(/function briefTitle\(brief\) \{[\s\S]*?\n\}/);
assert.ok(fn, "briefTitle not found in app.js — did it get renamed?");
const briefTitle = new Function(`${fn[0]}; return briefTitle;`)();

// The default brief on create.html — the one that produced 11 identical cards.
assert.strictEqual(
  briefTitle("Mini desk sculpture based on one reference photo, smooth matte finish, stable display base."),
  "Mini desk sculpture based on one reference photo"
);

// A brief that is already a single short clause is left alone.
assert.strictEqual(briefTitle("Replacement bracket in nylon"), "Replacement bracket in nylon");

// No punctuation and too long: cut on a word boundary, never mid-word.
const runOn = briefTitle("a".repeat(30) + " " + "b".repeat(80));
assert.ok(runOn.length <= 60, `too long: ${runOn.length}`);
assert.ok(!runOn.endsWith("b"), "cut mid-word");

// A first clause too short to be a title ("Hi" is under the 8-char floor) falls
// through to the word-boundary cut over the whole brief, rather than shipping a
// two-letter card title.
assert.strictEqual(
  briefTitle("Hi, a tall matte vase for the hallway table"),
  "Hi, a tall matte vase for the hallway"
);

// Empty and whitespace-only briefs get the fallback, never "" or "undefined".
assert.strictEqual(briefTitle(""), "Photo commission");
assert.strictEqual(briefTitle("   "), "Photo commission");
assert.strictEqual(briefTitle(undefined), "Photo commission");

console.log("briefTitle: all assertions passed");
