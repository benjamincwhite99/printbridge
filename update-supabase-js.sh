#!/usr/bin/env bash
# Pulls the latest supabase-js 2.x into site/vendor/supabase/ and rewrites every
# reference to it. Run by .github/workflows/update-supabase-js.yml on a weekly
# schedule; also runnable by hand:
#   ./update-supabase-js.sh
#
# WHY THIS EXISTS
# The bundle used to be a <script> pointing at @supabase/supabase-js@2 on
# jsDelivr. A floating tag means the code executing on the origin is whatever
# the CDN resolves it to, changing with no commit and no deploy — and supabase-js
# holds the session (access + refresh token) in localStorage, so a poisoned
# resolution reads it and every RLS policy holds while buying nothing. Vendoring
# closed that AND let cdn.jsdelivr.net come off script-src entirely.
#
# The cost of vendoring is that upgrades stop happening on their own. This script
# is that cost paid back: updates still arrive unattended, but they arrive as a
# commit in this repo — inspectable, revertable, and gated behind the checks
# below — rather than as bytes swapped at the edge.
#
# WHAT IT WILL NOT DO
# Every gate here exists to make the unattended path fail closed. It refuses to
# write anything unless ALL of these hold:
#   * the version is 2.x            — never crosses a major unattended
#   * the download is 100KB–2MB     — catches truncation and error pages
#   * `node --check` parses it      — catches a corrupt or partial body
#   * the version marker is inside  — the file is the version we asked for
#   * it evaluates to a real UMD    — createClient is actually a function
# A failure leaves the working tree untouched and exits non-zero, so the site
# keeps serving the last known-good bundle.
#
# Downloads use the PINNED version URL, never the @2 floating one: pinned paths
# are immutable on jsDelivr, so what the gates check is what gets written.

set -uo pipefail
cd "$(dirname "$0")"

VENDOR="site/vendor/supabase/supabase.js"
HEADERS="site/_headers"
PKG="@supabase/supabase-js"

red()  { printf '\033[31m%s\033[0m\n' "$*"; }
grn()  { printf '\033[32m%s\033[0m\n' "$*"; }
info() { printf '%s\n' "$*"; }
die()  { red "FAIL: $*"; exit 1; }

# ── 1. Resolve the newest 2.x ────────────────────────────────────────────────
# jsDelivr's data API mirrors the npm registry, unlike the CDN edge which can
# serve a stale build for a floating tag (observed: data API said 2.111.0 while
# cdn/@2 was still handing out 2.110.9).
RESOLVED=$(curl -fsS "https://data.jsdelivr.com/v1/packages/npm/$PKG/resolved?specifier=2") \
  || die "could not reach the jsDelivr data API"
VERSION=$(printf '%s' "$RESOLVED" | sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')

[[ -n "$VERSION" ]] || die "could not parse a version out of: $RESOLVED"
[[ "$VERSION" =~ ^2\.[0-9]+\.[0-9]+$ ]] \
  || die "resolved '$VERSION' is not a 2.x release — a major bump is a human's call"

CURRENT=$(sed -n 's/^#[[:space:]]*supabase-js:[[:space:]]*\(.*\)$/\1/p' "$HEADERS" | head -1)
info "current: ${CURRENT:-unknown}   latest 2.x: $VERSION"

# Assert the CDN has not crept back into the policy. Comments are stripped
# first: the block above discusses cdn.jsdelivr.net by name on purpose, and a
# guard that matched the prose would fire on every single run. Checked here,
# before anything is written, so a trip cannot leave a half-applied tree.
if grep -v '^[[:space:]]*#' "$HEADERS" | grep -q 'cdn\.jsdelivr\.net'; then
  die "cdn.jsdelivr.net is back in the $HEADERS policy — that undoes the whole point"
fi

if [[ "$CURRENT" == "$VERSION" ]]; then
  grn "already on $VERSION — nothing to do"
  exit 0
fi

# ── 2. Fetch it, and refuse to trust it yet ──────────────────────────────────
TMP=$(mktemp -d) || die "mktemp"
trap 'rm -rf "$TMP"' EXIT
NEW="$TMP/supabase.js"

curl -fsS -o "$NEW" "https://cdn.jsdelivr.net/npm/$PKG@$VERSION/dist/umd/supabase.js" \
  || die "download of $VERSION failed"

SIZE=$(wc -c < "$NEW" | tr -d ' ')
[[ "$SIZE" -ge 100000 && "$SIZE" -le 2000000 ]] \
  || die "$SIZE bytes is outside the sane range for this bundle"

node --check "$NEW" || die "downloaded bundle is not parseable JavaScript"

grep -q "supabase-js/$VERSION" "$NEW" \
  || die "bundle does not carry the '$VERSION' marker — served something else"

# Evaluate it the way a browser would and confirm the UMD global materialises.
# A file that parses but exports nothing would sail past every check above and
# take the site down on deploy.
node -e '
  const fs = require("fs"), vm = require("vm");
  const ctx = { console };
  ctx.window = ctx.self = ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(process.argv[1], "utf8"), ctx, { timeout: 10000 });
  const c = ctx.supabase && ctx.supabase.createClient;
  if (typeof c !== "function") throw new Error("supabase.createClient is " + typeof c);
  console.log("  smoke test: supabase.createClient is a function");
' "$NEW" || die "bundle evaluated but did not expose supabase.createClient"

SHA=$(openssl dgst -sha384 -binary "$NEW" | openssl base64 -A)
grn "$VERSION passed all gates (${SIZE} bytes, sha384 $SHA)"

# ── 3. Write it and rewrite every reference ──────────────────────────────────
# The ?v= is what makes a returning visitor actually fetch the new bytes; a
# silent miss here ships the update to first-time visitors only.
cp "$NEW" "$VENDOR"
curl -fsS -o site/vendor/supabase/LICENSE "https://cdn.jsdelivr.net/npm/$PKG@$VERSION/LICENSE" || true

PAGES=0
for f in site/*.html; do
  if grep -q "vendor/supabase/supabase.js?v=" "$f"; then
    perl -pi -e "s{vendor/supabase/supabase\.js\?v=[0-9]+\.[0-9]+\.[0-9]+}{vendor/supabase/supabase.js?v=$VERSION}g" "$f"
    PAGES=$((PAGES + 1))
  fi
done
[[ "$PAGES" -gt 0 ]] || die "no page referenced the vendored bundle — did the path change?"

perl -pi -e "s{^#   supabase-js: .*\$}{#   supabase-js: $VERSION}; s{^#   sha384: .*\$}{#   sha384: $SHA}" "$HEADERS"
grep -q "supabase-js: $VERSION" "$HEADERS" || die "could not update the record in $HEADERS"

# What was written must hash to what the gates approved.
WROTE=$(openssl dgst -sha384 -binary "$VENDOR" | openssl base64 -A)
[[ "$WROTE" == "$SHA" ]] || die "written file hashes to $WROTE, expected $SHA"

grn "updated ${CURRENT:-unknown} -> $VERSION across $PAGES pages"
echo "supabase_version=$VERSION" >> "${GITHUB_OUTPUT:-/dev/null}"
