#!/usr/bin/env bash
# Re-runs the 2026-07-26 audit's exploit attempts and asserts they now fail.
# Run AFTER applying migration-006 + deploying the site and edge functions:
#   ./verify-security.sh
#
# Uses only the public anon key from site/config.js — i.e. exactly what any
# visitor has. Every check is read-only.

set -uo pipefail
cd "$(dirname "$0")"

URL="https://upzezsbapkcdpaezrmox.supabase.co"
SITE="https://www.fotoscraft.com"
KEY=$(grep -o 'eyJ[A-Za-z0-9._-]*' site/config.js | head -1)
[ -n "$KEY" ] || { echo "could not read anon key from site/config.js"; exit 1; }

pass=0; fail=0
ok()   { printf '  \033[32mPASS\033[0m  %s\n' "$1"; pass=$((pass+1)); }
bad()  { printf '  \033[31mFAIL\033[0m  %s\n' "$1"; fail=$((fail+1)); }

echo
echo "#1  Storage bucket must not be enumerable"
listing=$(curl -s -X POST "$URL/storage/v1/object/list/job-files" \
  -H "apikey: $KEY" -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" -d '{"prefix":"","limit":100}')
if echo "$listing" | grep -q '"name"'; then
  bad "anon can still list job-files: $(echo "$listing" | head -c 120)"
else
  ok "anon listing returns nothing"
fi

echo
echo "#1b Storage objects must not be publicly fetchable"
# Only meaningful against a path that really exists — a 400 on a made-up key
# proves nothing. Walk the listing for a real object; if the listing is
# already closed (the #1 fix landed) there is nothing to probe and #1 carries
# the proof on its own.
real=""
u=$(echo "$listing" | grep -o '"name":"[^"]*"' | head -1 | cut -d'"' -f4)
if [ -n "$u" ]; then
  j=$(curl -s -X POST "$URL/storage/v1/object/list/job-files" \
    -H "apikey: $KEY" -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
    -d "{\"prefix\":\"$u/\",\"limit\":1}" | grep -o '"name":"[^"]*"' | head -1 | cut -d'"' -f4)
  [ -n "$j" ] && real=$(curl -s -X POST "$URL/storage/v1/object/list/job-files" \
    -H "apikey: $KEY" -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
    -d "{\"prefix\":\"$u/$j/\",\"limit\":1}" | grep -o '"name":"[^"]*"' | head -1 | cut -d'"' -f4)
  [ -n "$real" ] && real="$u/$j/$real"
fi
if [ -z "$real" ]; then
  printf '  \033[36mSKIP\033[0m  no object reachable to probe (expected once #1 passes)\n'
else
  code=$(curl -s -o /dev/null -w '%{http_code}' "$URL/storage/v1/object/public/job-files/$real")
  [ "$code" = "200" ] && bad "real object still public: $real (http 200)" \
                      || ok "real object not publicly fetchable (http $code)"
fi

echo
echo "#4  jobs table must not expose file_url to anon"
# Caveat: while `jobs` is empty this returns [] whether RLS is fixed or not,
# so it only proves a negative once real commissions exist. The decisive
# check is #4c below — the view must not carry the column at all.
body=$(curl -s "$URL/rest/v1/jobs?select=file_url,owner_id&limit=5" \
  -H "apikey: $KEY" -H "Authorization: Bearer $KEY")
if echo "$body" | grep -q 'file_url'; then
  bad "anon still reading jobs.file_url: $(echo "$body" | head -c 120)"
elif [ "$body" = "[]" ]; then
  ok "anon gets no rows from jobs (inconclusive while table is empty)"
else
  ok "anon denied on jobs"
fi

echo
echo "#4b public_jobs view must still serve the marketplace"
code=$(curl -s -o /dev/null -w '%{http_code}' \
  "$URL/rest/v1/public_jobs?select=id,title&limit=1" \
  -H "apikey: $KEY" -H "Authorization: Bearer $KEY")
[ "$code" = "200" ] && ok "public_jobs readable (http 200)" \
                    || bad "public_jobs broken (http $code) — marketplace grid will be empty"

echo
echo "#4c public_jobs must NOT leak the columns it was created to hide"
leak=$(curl -s "$URL/rest/v1/public_jobs?select=file_url&limit=1" \
  -H "apikey: $KEY" -H "Authorization: Bearer $KEY")
if echo "$leak" | grep -q 'PGRST205'; then
  bad "public_jobs view does not exist — migration-006 section 3 not applied"
elif echo "$leak" | grep -q '42703\|does not exist'; then
  ok "file_url absent from view"
else
  bad "view exposes file_url: $(echo "$leak" | head -c 120)"
fi

echo
echo "#5  bids must STAY public (deliberate — open bidding is the pricing edge)"
code=$(curl -s -o /dev/null -w '%{http_code}' "$URL/rest/v1/bids?select=price&limit=1" \
  -H "apikey: $KEY" -H "Authorization: Bearer $KEY")
[ "$code" = "200" ] && ok "bids still readable (http 200)" \
                    || bad "bids no longer public (http $code) — this was intentional, something over-tightened it"

echo
echo "#8  security headers"
hdrs=$(curl -sI "$SITE/" | tr 'A-Z' 'a-z')
for h in strict-transport-security content-security-policy x-frame-options x-content-type-options; do
  echo "$hdrs" | grep -q "^$h:" && ok "$h present" || bad "$h missing"
done

echo
echo "────────────────────────────────────────"
printf 'passed %d, failed %d\n' "$pass" "$fail"
[ "$fail" -eq 0 ] || exit 1
