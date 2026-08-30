#!/usr/bin/env bash
# Re-runs both 2026-07-26 audits' exploit attempts and asserts they now fail.
# Run AFTER applying migration-006/007 + deploying the site and edge functions:
#   ./verify-security.sh
#
# Checks #1–#8 and #20 use only the public anon key from site/config.js —
# exactly what any visitor has — and are read-only.
#
# Checks #11–#13 (second audit) needed auth.uid() to be set, so they need a
# throwaway account. They only run when you pass one:
#   FC_TEST_EMAIL=... FC_TEST_PASSWORD=... ./verify-security.sh
# #11 and #13 are still non-destructive (both assert a write is REFUSED). #12
# has to create a row to update, and `jobs` has no DELETE policy to clean it
# up, so it is additionally gated behind FC_ALLOW_WRITE_PROBES=1.
#
# #16 #17 #18 #19 additionally need a SECOND account (009 blocks self-bidding,
# so the bidder cannot be the job owner):
#   FC_TEST_EMAIL2=... FC_TEST_PASSWORD2=...
#
# #21 #22 (fourth audit, migration 013) ride on #12's probe row and create
# nothing of their own — both assert a write is REFUSED.
#
# #23 #24 #25 (fifth audit, migration 014) also create nothing: #23 reads back
# #12's row and PATCHes it, #24's write is refused by a CHECK, #25 PATCHes the
# profile row #15 already made. #26 is anon-only and needs no account at all.
#
# #24 MUST STAY AHEAD OF #15 and #25 behind it — see the note on #24.
#
# #29 (ninth audit, migration 018) needs only FC_TEST_EMAIL/FC_TEST_PASSWORD.
# It uploads to Storage, but to fixed paths with x-upsert, so runs do not
# accumulate — see the note above it for why fixed and not unique.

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
# Always probe the path the 2026-07-26 audit confirmed exposed, even when the
# listing is closed. Without this the check SKIPped itself into a green run
# while a 17MB model.glb was still served from Cloudflare's edge cache.
KNOWN_EXPOSED="5db3a7a2-244c-4bc5-b8ea-120c4dced940/job-20260706-234640/model.glb"
[ -n "$real" ] || real="$KNOWN_EXPOSED"

code=$(curl -s -o /dev/null -w '%{http_code}' "$URL/storage/v1/object/public/job-files/$real")
if [ "$code" = "200" ]; then
  cache=$(curl -sI "$URL/storage/v1/object/public/job-files/$real" \
    | grep -i '^cf-cache-status:' | tr -d '\r' | awk '{print $2}')
  origin=$(curl -s -o /dev/null -w '%{http_code}' \
    "$URL/storage/v1/object/public/job-files/$real?cb=$$-$RANDOM")
  if [ "$origin" != "200" ]; then
    bad "origin is locked (http $origin) but a CACHED copy still serves (cf-cache-status=${cache:-?}). Stale edge copy — re-upload the object to purge, or wait out max-age."
  else
    bad "object still public at origin: $real (http 200)"
  fi
else
  ok "known-exposed object not publicly fetchable (http $code)"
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
echo "#27 public_jobs must be READ-ONLY to anon (migration 015)"
# 006a's `GRANT SELECT` was additive and never preceded by a REVOKE, so
# Supabase's default `GRANT ALL ON TABLES TO anon` already covered the view.
# public_jobs is auto-updatable and security_invoker=off, so writes through it
# run as the view owner and skip jobs RLS *and* every auth.uid()-IS-NULL guard
# in 007/013/014 — without an account.
#
# `title` is omitted on purpose: no row can be created either way, so this is
# non-destructive. WHICH error comes back is the whole signal.
#   42501 = privilege/RLS refused it        → fixed
#   23502 = it reached the NOT NULL check   → the statement RAN, RLS bypassed
w=$(curl -s -X POST "$URL/rest/v1/public_jobs" \
  -H "apikey: $KEY" -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" -d '{"id":"__sec_probe_readonly__"}')
if echo "$w" | grep -q '42501\|permission denied'; then
  ok "anon INSERT through public_jobs refused (42501)"
elif echo "$w" | grep -q '23502\|null value in column'; then
  bad "ANON CAN WRITE THROUGH public_jobs — reached the NOT NULL check, so jobs RLS was never consulted. Anyone with the anon key can forge or DELETE the whole marketplace. Apply migration 015."
elif echo "$w" | grep -q 'PGRST205'; then
  bad "public_jobs view does not exist — migration-006 section 3 not applied"
else
  bad "unexpected response, cannot tell whether the write was refused: $(echo "$w" | head -c 200)"
fi

echo
echo "#5  bids must STAY public (deliberate — open bidding is the pricing edge)"
code=$(curl -s -o /dev/null -w '%{http_code}' "$URL/rest/v1/bids?select=price&limit=1" \
  -H "apikey: $KEY" -H "Authorization: Bearer $KEY")
[ "$code" = "200" ] && ok "bids still readable (http 200)" \
                    || bad "bids no longer public (http $code) — this was intentional, something over-tightened it"

echo
echo "#14 every bid's name must match its bidder's maker profile"
# migration 008 derives bids.bidder_name from maker_profiles with a trigger, so
# a mismatch means the trigger is gone and makers are naming themselves again.
# Both tables are anon-readable, so this needs no account. Same caveat as #4:
# inconclusive while bids is empty.
python3 - "$URL" "$KEY" <<'PY'
import json, sys, urllib.request
url, key = sys.argv[1], sys.argv[2]
def get(path):
    r = urllib.request.Request(f"{url}/rest/v1/{path}", headers={"apikey": key, "Authorization": f"Bearer {key}"})
    return json.load(urllib.request.urlopen(r))
bids = get("bids?select=id,bidder_id,bidder_name")
names = {p["id"]: p["name"] for p in get("maker_profiles?select=id,name")}
bad = [b for b in bids if b["bidder_id"] in names and b["bidder_name"] != names[b["bidder_id"]]]
orphan = [b for b in bids if b["bidder_id"] not in names]
if bad:
    print(f"  \033[31mFAIL\033[0m  {len(bad)} bid(s) carry a name their profile does not: {bad[:2]}")
    sys.exit(1)
if not bids:
    print("  \033[32mPASS\033[0m  no bids yet (inconclusive until one exists)")
elif orphan:
    # Pre-008 bids kept their typed name; the backfill had nothing to use.
    print(f"  \033[32mPASS\033[0m  {len(bids)-len(orphan)} bid(s) match their profile, {len(orphan)} pre-008 orphan(s)")
else:
    print(f"  \033[32mPASS\033[0m  all {len(bids)} bid(s) match their profile name")
PY
[ $? -eq 0 ] && pass=$((pass+1)) || fail=$((fail+1))

echo
echo "#8  security headers"
hdrs=$(curl -sI "$SITE/" | tr 'A-Z' 'a-z')
for h in strict-transport-security content-security-policy x-frame-options x-content-type-options; do
  echo "$hdrs" | grep -q "^$h:" && ok "$h present" || bad "$h missing"
done

echo
echo "#8b script-src must not carry 'unsafe-inline'"
csp=$(echo "$hdrs" | grep '^content-security-policy:')
scriptsrc=$(echo "$csp" | tr ';' '\n' | grep 'script-src')
case "$scriptsrc" in
  *unsafe-inline*) bad "script-src still allows 'unsafe-inline' — the CSP is not an XSS backstop" ;;
  *sha256-*)       ok  "script-src is hash-pinned, no 'unsafe-inline'" ;;
  *)               bad "script-src has neither a hash nor 'unsafe-inline': $scriptsrc — create.html's import map is probably broken" ;;
esac

echo
echo "#8c the hashed import map must still match create.html"
want=$(python3 -c "import re,hashlib,base64,pathlib;b=re.search(r'<script type=\"importmap\">(.*?)</script>',pathlib.Path('site/create.html').read_text(),re.S).group(1);print('sha256-'+base64.b64encode(hashlib.sha256(b.encode()).digest()).decode())")
# NOT $csp — $hdrs is lowercased for the header-name checks above, and base64
# is case-significant. This check spent one run failing on its own tr.
csp_raw=$(curl -sI "$SITE/" | grep -i '^content-security-policy:')
if echo "$csp_raw" | grep -qF "$want"; then
  ok "import map hash matches ($want)"
else
  bad "create.html's import map does not match the CSP hash — the three.js viewer is blocked. Expected $want"
fi

echo
echo "#8d origins the JS loads at runtime must be in the CSP"
# The CSP origin list has now been built twice by grepping the HTML, and both
# times it missed app.js:4, which injects the PostHog <script> at runtime — so
# the header looked right and analytics was silently blocked. Read the origins
# out of the JS instead of the markup.
csp_raw="${csp_raw:-$(curl -sI "$SITE/" | grep -i '^content-security-policy:')}"
miss=0
for o in $(grep -ohE '\.src *= *"https://[a-z0-9.-]+' site/*.js | grep -oE 'https://[a-z0-9.-]+' | sort -u); do
  echo "$csp_raw" | grep -qF "$o" || { bad "$o is loaded as a script by site/*.js but is absent from the CSP"; miss=1; }
done
for o in $(grep -ohE 'api_host: *"https://[a-z0-9.-]+' site/*.js | grep -oE 'https://[a-z0-9.-]+' | sort -u); do
  echo "$csp_raw" | grep -qF "$o" || { bad "$o is an API host in site/*.js but is absent from connect-src"; miss=1; }
done
[ "$miss" = 0 ] && ok "every runtime-injected origin is allowed"

echo
echo "#20 internal docs must not be served from the deploy root"
# Cloudflare Pages serves every file under site/, including the ones that were
# only ever meant for us. Both of these returned HTTP 200 text/markdown on
# 2026-07-27. Pinned by name rather than by globbing site/*.md: once they are
# moved, a glob finds nothing and the check goes green for the wrong reason.
docs_leak=0
for f in "DESIGN.md" "ANIMATION-SYSTEM.md" "FotosCraft%20Home%20(standalone).html"; do
  code=$(curl -s -o /dev/null -w '%{http_code}' "$SITE/$f?cb=$RANDOM")
  case "$code" in
    200) bad "$f is publicly served from $SITE — move it out of site/"; docs_leak=1 ;;
  esac
done
[ "$docs_leak" = 0 ] && ok "internal docs are not reachable from the deploy root"

echo
echo "#26 the signup password minimum must be at least 8"
# auth.js's form is `novalidate`, which means its own `minlength="8"` and
# `required` never fired — the modal advertised a policy it did not enforce, and
# `abc123` created a live auto-confirmed session in production on 2026-07-27.
# The client check added alongside this is UX only: /auth/v1/signup is callable
# directly, so the real minimum is the one in the Supabase dashboard
# (Authentication → Policies). THIS IS THE ONLY FINDING IN THE FIFTH AUDIT THAT
# NO MIGRATION CAN FIX — GoTrue owns it, not SQL.
#
# Probes with a 1-character password on purpose: GoTrue names the configured
# minimum in the rejection, so this reads the real setting without ever creating
# an account. Never raise it to a password that might be accepted.
minmsg=$(curl -s -X POST "$URL/auth/v1/signup" -H "apikey: $KEY" \
  -H "Content-Type: application/json" \
  -d '{"email":"sec-probe-pwpolicy@fotoscraft-test.invalid","password":"a"}')
minlen=$(echo "$minmsg" | grep -oE 'at least [0-9]+' | grep -oE '[0-9]+')
if [ -z "$minlen" ]; then
  bad "could not read the password policy from GoTrue: $(echo "$minmsg" | head -c 160)"
elif [ "$minlen" -lt 8 ]; then
  bad "minimum password length is $minlen — raise it to 8+ in Supabase → Authentication → Policies (and enable leaked-password protection)"
else
  ok "server-side password minimum is $minlen"
fi

# ── Authenticated probes (2026-07-26 second audit) ───────────────────────────
# These need a real account: the exploits all required auth.uid() to be set.
#   FC_TEST_EMAIL=... FC_TEST_PASSWORD=... ./verify-security.sh
TEST_EMAIL="${FC_TEST_EMAIL:-}"; TEST_PASSWORD="${FC_TEST_PASSWORD:-}"
if [ -z "$TEST_EMAIL" ] || [ -z "$TEST_PASSWORD" ]; then
  echo
  printf '  \033[33mSKIP\033[0m  #11 #12 #13 need FC_TEST_EMAIL + FC_TEST_PASSWORD (a throwaway account)\n'
else
  tok=$(curl -s -X POST "$URL/auth/v1/token?grant_type=password" \
    -H "apikey: $KEY" -H "Content-Type: application/json" \
    -d "{\"email\":\"$TEST_EMAIL\",\"password\":\"$TEST_PASSWORD\"}" \
    | python3 -c 'import sys,json;print(json.load(sys.stdin).get("access_token",""))')
  if [ -z "$tok" ]; then
    echo; bad "could not sign in as $TEST_EMAIL — authenticated checks did not run"
  else
    uid=$(python3 -c "
import base64,json,sys
p=sys.argv[1].split('.')[1]
print(json.loads(base64.urlsafe_b64decode(p+'='*(-len(p)%4)))['sub'])" "$tok")
    AUTH=(-H "apikey: $KEY" -H "Authorization: Bearer $tok" -H "Content-Type: application/json")
    # Real path confirmed exposed by the first audit; it is a video_jobs id, so
    # nothing occupies it in `jobs` — which is exactly what made it squattable.
    VICTIM_PATH="5db3a7a2-244c-4bc5-b8ea-120c4dced940/job-20260706-234640/model.glb"
    VICTIM_JOB="job-20260706-234640"

    echo
    echo "#11 a job must not be insertable already hired / already paid"
    resp=$(curl -s -X POST "$URL/rest/v1/jobs" "${AUTH[@]}" \
      -d "{\"id\":\"$VICTIM_JOB\",\"owner_id\":\"$uid\",\"title\":\"security probe\",\"status\":\"in_progress\",\"accepted_maker_id\":\"$uid\"}")
    if echo "$resp" | grep -q '"code":"42501"\|row-level security'; then
      ok "forged accepted_maker_id insert rejected by RLS"
    else
      bad "FORGED JOB ACCEPTED — squatting a video-job id grants read of that user's files: $(echo "$resp" | head -c 160)"
    fi

    echo
    echo "#13 another user's storage object must not be signable"
    # Runs whether or not #11 held: if the insert above succeeded, this is the
    # second half of the same chain and must still refuse.
    resp=$(curl -s -X POST "$URL/storage/v1/object/sign/job-files/$VICTIM_PATH" \
      "${AUTH[@]}" -d '{"expiresIn":60}')
    if echo "$resp" | grep -q '"signedURL"'; then
      bad "signed a URL for someone else's file: $VICTIM_PATH"
    else
      ok "storage refused to sign another user's path"
    fi

    if [ "${FC_ALLOW_WRITE_PROBES:-}" != "1" ]; then
      echo
      printf '  \033[33mSKIP\033[0m  #12 leaves one probe row in `jobs` (no DELETE policy exists to clean it up).\n'
      printf '        Re-run with FC_ALLOW_WRITE_PROBES=1 to exercise it.\n'
    else
      echo
      echo "#12 the buyer must not be able to declare their own job paid"
      probe="sec-probe-$(date +%s)"
      # Minute this account spends its migration-013 `job` slot in — #21 below
      # is only meaningful if it is still the same minute.
      m0=$(date -u +%M)
      # created_at/bids_count are deliberately tampered here so #23 below can
      # read the row back and assert 014's insert stamp overwrote them. Dated to
      # the PAST on purpose: a future date pins this row to the top of the live
      # marketplace grid for as long as it exists.
      curl -s -o /dev/null -X POST "$URL/rest/v1/jobs" "${AUTH[@]}" \
        -d "{\"id\":\"$probe\",\"owner_id\":\"$uid\",\"title\":\"SECURITY PROBE — safe to delete\",\"status\":\"needs_quote\",\"created_at\":\"2020-01-01T00:00:00Z\",\"bids_count\":99999}"
      resp=$(curl -s -X PATCH "$URL/rest/v1/jobs?id=eq.$probe" "${AUTH[@]}" \
        -d "{\"paid_at\":\"2026-01-01T00:00:00Z\",\"accepted_maker_id\":\"$uid\",\"status\":\"in_progress\"}")
      if echo "$resp" | grep -q 'payment webhook only'; then
        ok "trigger blocked the self-declared payment"
      else
        bad "buyer self-hired without paying — makers can be made to work for free: $(echo "$resp" | head -c 160)"
      fi

      echo
      echo "#23 the marketplace's sort key and bid count must not be client-writable"
      # Fifth audit. RLS gates rows, not columns: `Auth insert` (007) names
      # owner_id/accepted_*/paid_at/status and nothing else, so created_at and
      # bids_count arrived exactly as the browser sent them. Both are in
      # public_jobs — the view GRANTed to anon that IS the marketplace grid —
      # and db.js:77 sorts it created_at desc, so a date in the future takes the
      # first card permanently and bids_count renders beside it as social proof.
      #
      # Two halves, because the insert stamp alone is worth nothing: `Owner
      # update` would let the same account PATCH the value straight back.
      row=$(curl -s "$URL/rest/v1/jobs?id=eq.$probe&select=created_at,bids_count" "${AUTH[@]}")
      # This half asserts the ABSENCE of the tampered values, so an empty read
      # would sail through both greps and report success. Pin that the row came
      # back first — a check that goes green when its own subject is missing is
      # the failure mode #1b and #20 were each rewritten to avoid.
      if ! echo "$row" | grep -q '"created_at"'; then
        bad "could not read the probe row back — #23 proved nothing: $(echo "$row" | head -c 160)"
      elif echo "$row" | grep -q '"created_at":"2020-01-01'; then
        bad "INSERT kept the client's created_at — the storefront's sort key is forgeable: $(echo "$row" | head -c 160)"
      elif echo "$row" | grep -q '"bids_count":99999'; then
        bad "INSERT kept the client's bids_count — 99999 bids renders as real demand: $(echo "$row" | head -c 160)"
      else
        ok "insert stamped created_at and zeroed bids_count server-side"
      fi

      resp=$(curl -s -X PATCH "$URL/rest/v1/jobs?id=eq.$probe" "${AUTH[@]}" \
        -d "{\"created_at\":\"3000-01-01T00:00:00Z\"}")
      if echo "$resp" | grep -q 'derived, not client-writable'; then
        ok "trigger blocked the re-pin of created_at"
      else
        bad "created_at is still PATCHable — one row can hold the top marketplace card forever: $(echo "$resp" | head -c 160)"
      fi

      echo
      echo "#21 free text on a job must be bounded"
      # 010 capped bids.note and bids.bidder_name and stopped there. jobs.title
      # and jobs.description are written straight through PostgREST, land in the
      # buyer's inbox via notify-bid-placed, and had no server-side limit at all.
      #
      # A PATCH rather than an INSERT on purpose: it reuses #12's row, creates
      # nothing new, and cannot collide with the throttle #22 is about to test.
      long=$(python3 -c 'print("A"*200)')
      resp=$(curl -s -X PATCH "$URL/rest/v1/jobs?id=eq.$probe" "${AUTH[@]}" \
        -d "{\"title\":\"$long\"}")
      if echo "$resp" | grep -q 'jobs_title_len'; then
        ok "oversized title refused by jobs_title_len"
      else
        bad "200-char title accepted — jobs.title is still unbounded: $(echo "$resp" | head -c 160)"
      fi

      echo
      echo "#22 a second commission in the same minute must be refused"
      # The gap migration 010 named and did not close: abuse controls living in
      # edge functions cannot see any table the client writes directly. `bids`
      # got a throttle; `jobs` — the table that feeds the anon-readable
      # public_jobs grid — did not until 013. #12's insert above already spent
      # this account's slot, so this second one must bounce.
      if [ "$m0" != "$(date -u +%M)" ]; then
        printf '  \033[33mSKIP\033[0m  the minute rolled over between #12 and #22 — re-run to test the throttle\n'
      else
        resp=$(curl -s -X POST "$URL/rest/v1/jobs" "${AUTH[@]}" \
          -d "{\"id\":\"$probe-2\",\"owner_id\":\"$uid\",\"title\":\"SECURITY PROBE — safe to delete\",\"status\":\"needs_quote\"}")
        if echo "$resp" | grep -q 'one commission per minute'; then
          ok "second commission refused by the per-minute throttle"
        else
          bad "SECOND COMMISSION ACCEPTED — jobs is an unthrottled write path to the public marketplace: $(echo "$resp" | head -c 160)"
          echo "      it left a row:  delete from jobs where id = '$probe-2';"
        fi
      fi

      echo
      echo "#24 free text on a maker profile must be bounded"
      # 013's method — "which client-writable table has no BEFORE INSERT
      # trigger?" — asked of maker_profiles. 008 capped `name` and stopped;
      # `region` and `materials` had no bound at all, on a table that is both
      # client-writable (Own profile FOR ALL) and world-readable (Public read
      # USING (true)). A 20 000-char region was accepted in production.
      #
      # ORDER MATTERS: this runs BEFORE #15's profile upsert, so it is the first
      # maker_profiles write of the run. Section 4's CHECK is evaluated after all
      # BEFORE triggers, so on a re-run (row already exists) 014's throttle
      # spends a slot first — the statement then rolls back and frees it, but if
      # #15 had gone first this would report the throttle error instead of the
      # constraint and go falsely red.
      resp=$(curl -s -X POST "$URL/rest/v1/maker_profiles" "${AUTH[@]}" \
        -H "Prefer: resolution=merge-duplicates" \
        -d "{\"id\":\"$uid\",\"name\":\"probe studio\",\"type\":\"studio\",\"materials\":[\"PLA\"],\"region\":\"$(python3 -c 'print("A"*200)')\",\"rate_per_hour\":40}")
      if echo "$resp" | grep -q 'maker_profiles_region_valid'; then
        ok "oversized region refused by maker_profiles_region_valid"
      else
        bad "200-char region accepted — maker_profiles free text is still unbounded: $(echo "$resp" | head -c 160)"
      fi

      echo
      echo "#15 a buyer must not be able to bid on their own job"
      # migration-003 added this and migration-004 silently dropped it by
      # recreating the same policy name with a weaker check; it went unnoticed
      # for three migrations because nothing ever tried to self-bid. Reuses
      # #12's probe job, so it leaves nothing behind of its own.
      curl -s -o /dev/null -X POST "$URL/rest/v1/maker_profiles" "${AUTH[@]}" \
        -H "Prefer: resolution=merge-duplicates" \
        -d "{\"id\":\"$uid\",\"name\":\"probe studio\",\"type\":\"studio\",\"materials\":[\"PLA\"],\"region\":\"North America\",\"rate_per_hour\":40}"
      resp=$(curl -s -X POST "$URL/rest/v1/bids" "${AUTH[@]}" \
        -d "{\"job_id\":\"$probe\",\"bidder_id\":\"$uid\",\"price\":5,\"days_estimate\":1}")
      if echo "$resp" | grep -q '"code":"42501"\|row-level security'; then
        ok "self-bid rejected by RLS"
      else
        bad "buyer shill-bid their own job — bids_count and the price anchor are both forgeable: $(echo "$resp" | head -c 160)"
      fi

      echo
      echo "#25 a second profile write in the same minute must be refused"
      # maker_profiles was the one client-written table with no throttle of any
      # kind, so the row could be rewritten in a loop. 014 puts the limiter on
      # BEFORE UPDATE only — the PK is auth.uid(), so INSERT is already bounded
      # to one row per account, and covering both would double-fire on makers.js's
      # upsert (INSERT ... ON CONFLICT DO UPDATE runs both triggers) and break
      # every legitimate save.
      #
      # Asserts on the SECOND patch, not the first: #15's upsert above spends the
      # slot when the row already existed but not when it created it, so only the
      # second is refused in both cases.
      curl -s -o /dev/null -X PATCH "$URL/rest/v1/maker_profiles?id=eq.$uid" "${AUTH[@]}" \
        -d '{"region":"Europe"}'
      resp=$(curl -s -X PATCH "$URL/rest/v1/maker_profiles?id=eq.$uid" "${AUTH[@]}" \
        -d '{"region":"North America"}')
      if echo "$resp" | grep -q 'one profile update per minute'; then
        ok "second profile write refused by the per-minute throttle"
      else
        bad "PROFILE WRITES UNTHROTTLED — the row can be rewritten in a loop: $(echo "$resp" | head -c 160)"
      fi

      echo "      clean up with:  delete from jobs where id = '$probe';"

      # ── #16 #17 #18: migration 010, the bid amplifier ──────────────────────
      # Every INSERT into bids fires a DB webhook that mails the job owner, and
      # nothing capped that. These need a SECOND account: the bidder cannot be
      # the job owner (009 blocks self-bids), so $probe above is the target and
      # FC_TEST_EMAIL2 is the attacker.
      if [ -z "${FC_TEST_EMAIL2:-}" ] || [ -z "${FC_TEST_PASSWORD2:-}" ]; then
        echo
        printf '  \033[33mSKIP\033[0m  #16 #17 #18 need FC_TEST_EMAIL2 + FC_TEST_PASSWORD2 (a second throwaway account)\n'
      else
        tok2=$(curl -s -X POST "$URL/auth/v1/token?grant_type=password" \
          -H "apikey: $KEY" -H "Content-Type: application/json" \
          -d "{\"email\":\"$FC_TEST_EMAIL2\",\"password\":\"$FC_TEST_PASSWORD2\"}" \
          | python3 -c 'import sys,json;print(json.load(sys.stdin).get("access_token",""))')
        if [ -z "$tok2" ]; then
          echo; bad "could not sign in as $FC_TEST_EMAIL2 — bid-throttle checks did not run"
        else
          uid2=$(python3 -c "
import base64,json,sys
p=sys.argv[1].split('.')[1]
print(json.loads(base64.urlsafe_b64decode(p+'='*(-len(p)%4)))['sub'])" "$tok2")
          AUTH2=(-H "apikey: $KEY" -H "Authorization: Bearer $tok2" -H "Content-Type: application/json")
          curl -s -o /dev/null -X POST "$URL/rest/v1/maker_profiles" "${AUTH2[@]}" \
            -H "Prefer: resolution=merge-duplicates" \
            -d "{\"id\":\"$uid2\",\"name\":\"probe bidder\",\"type\":\"print_shop\",\"materials\":[\"PLA\"],\"region\":\"North America\",\"rate_per_hour\":40}"

          echo
          echo "#17 an unbounded note must not ride the email out"
          # A rejected INSERT rolls the whole statement back, including the
          # throttle's request_log row — so these two failures cost no slot and
          # #16 below still gets its clean first bid.
          longnote=$(python3 -c 'print("A"*600)')
          resp=$(curl -s -X POST "$URL/rest/v1/bids" "${AUTH2[@]}" \
            -d "{\"job_id\":\"$probe\",\"bidder_id\":\"$uid2\",\"price\":5,\"days_estimate\":1,\"note\":\"$longnote\"}")
          if echo "$resp" | grep -q 'bids_note_len'; then
            ok "600-char note rejected by bids_note_len"
          else
            bad "unbounded note accepted — it lands in the buyer's inbox and every dashboard render: $(echo "$resp" | head -c 160)"
          fi

          echo
          echo "#18 a bid below Stripe's floor must not be storable"
          resp=$(curl -s -X POST "$URL/rest/v1/bids" "${AUTH2[@]}" \
            -d "{\"job_id\":\"$probe\",\"bidder_id\":\"$uid2\",\"price\":0.25,\"days_estimate\":1}")
          if echo "$resp" | grep -q 'bids_price_positive'; then
            ok "sub-\$1 bid rejected by bids_price_positive"
          else
            bad "bid below the Stripe minimum stored — renders as a real offer that can never check out: $(echo "$resp" | head -c 160)"
          fi

          echo
          echo "#16 a second bid on the same job must be refused"
          # Every bid mails the job owner, so this is the cap on how much mail
          # one account can aim at one job. 003's bids_job_id_bidder_id_key is
          # what usually catches it; 010's per-minute throttle is a BEFORE
          # trigger so it fires first when both bids land in the same minute.
          # Accept either — they are the same guarantee from two directions,
          # and which one wins is a timing accident, not a security property.
          first=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$URL/rest/v1/bids" "${AUTH2[@]}" \
            -d "{\"job_id\":\"$probe\",\"bidder_id\":\"$uid2\",\"price\":5,\"days_estimate\":1}")
          if [ "$first" != "201" ]; then
            bad "the FIRST bid was refused (http $first) — 010 is over-tight, real makers cannot bid"
          else
            resp=$(curl -s -X POST "$URL/rest/v1/bids" "${AUTH2[@]}" \
              -d "{\"job_id\":\"$probe\",\"bidder_id\":\"$uid2\",\"price\":6,\"days_estimate\":2}")
            if echo "$resp" | grep -q 'bids_job_id_bidder_id_key\|bids_one_per_maker_per_job'; then
              ok "second bid refused by the one-per-maker-per-job constraint"
            elif echo "$resp" | grep -q 'one bid per minute'; then
              ok "second bid refused by the per-minute throttle"
            else
              bad "SECOND BID ACCEPTED — the bid webhook is still an unbounded email amplifier: $(echo "$resp" | head -c 160)"
            fi
          fi

          echo "#19 jobs.bids_count must match the real bid count"
          # Nothing in the product ever checked this, so it went unnoticed that
          # the counter triggers were not SECURITY DEFINER and their UPDATE was
          # being eaten by the "Owner update" RLS policy on jobs — silently,
          # because a zero-row UPDATE is not an error. The count sat at 0 for
          # the table's entire life while the seeds' hardcoded values made the
          # marketplace look fine. #16 above left exactly one real bid on
          # $probe, so the expected count here is 1.
          real=$(curl -s "$URL/rest/v1/bids?select=job_id&job_id=eq.$probe" -H "apikey: $KEY" \
            | python3 -c 'import sys,json;print(len(json.load(sys.stdin)))')
          shown=$(curl -s "$URL/rest/v1/public_jobs?select=bids_count&id=eq.$probe" -H "apikey: $KEY" \
            | python3 -c 'import sys,json;d=json.load(sys.stdin);print(d[0]["bids_count"] if d else "missing")')
          if [ "$real" = "$shown" ]; then
            ok "bids_count agrees with the bids table ($shown)"
          else
            bad "bids_count is $shown but there are $real real bids — the counter trigger's UPDATE is being eaten by RLS"
          fi
          echo "      clean up with:  delete from bids where job_id = '$probe';"

          echo
          echo "#28 a bid must not buy the whole jobs row (migration 016)"
          # 006b's "Bidder reads job bid on" existed so the My-bids tab could
          # embed jobs off bids. RLS gates ROWS, not columns, and PostgREST lets
          # the caller name any column — so placing one bid also handed over
          # owner_id, paid_at, stripe_session_id and accepted_maker_id.
          #
          # Account 2 is a bidder on $probe (#16) and is neither its owner nor
          # its accepted maker, so after 016 it should match no SELECT policy on
          # `jobs` at all and get an empty array. Read-only, creates nothing.
          peek=$(curl -s "$URL/rest/v1/jobs?select=owner_id,paid_at,stripe_session_id&id=eq.$probe" "${AUTH2[@]}")
          if [ "$(echo "$peek" | tr -d '[:space:]')" = "[]" ]; then
            ok "bidder gets no row from jobs — summary must come from public_jobs"
          elif echo "$peek" | grep -q '42501\|permission denied'; then
            ok "bidder denied on jobs (42501)"
          elif echo "$peek" | grep -q 'owner_id'; then
            bad "BIDDER READS THE FULL jobs ROW — one free bid exposes owner_id/paid_at/stripe_session_id for every job bid on. Deploy site/ then apply migration 016: $(echo "$peek" | head -c 160)"
          else
            bad "unexpected response, cannot tell what the bidder can read: $(echo "$peek" | head -c 200)"
          fi
        fi
      fi
    fi
  fi
fi

# ── #29 (ninth audit, migration 018) ─────────────────────────────────────────
# Asserts the job-files bucket refuses a renderable content-type.
#
# site/db.js and video-job-poller both pin application/octet-stream now, but
# those are client and edge-function code — a hand-rolled Storage call skips
# both, which is the whole reason the bucket carries allowed_mime_types. This
# check goes straight at Storage the way that hand-rolled call would.
#
# Own sign-in rather than riding the block above: this needs nothing that block
# built, and threading it into that nesting buys only a shared token.
#
# Writes, but does not accumulate. Both probes use fixed paths under the test
# account's own folder with x-upsert, so a hundred runs leave the same one file.
# There is no DELETE policy on storage.objects (006b grants INSERT/UPDATE only),
# so nothing here can clean up after itself — hence fixed paths instead of
# unique ones, and hence the loud path in the failure message.
if [ -z "${FC_TEST_EMAIL:-}" ] || [ -z "${FC_TEST_PASSWORD:-}" ]; then
  echo
  printf '  \033[33mSKIP\033[0m  #29 needs FC_TEST_EMAIL + FC_TEST_PASSWORD (a throwaway account)\n'
else
  tok27=$(curl -s -X POST "$URL/auth/v1/token?grant_type=password" \
    -H "apikey: $KEY" -H "Content-Type: application/json" \
    -d "{\"email\":\"$FC_TEST_EMAIL\",\"password\":\"$FC_TEST_PASSWORD\"}" \
    | python3 -c 'import sys,json;print(json.load(sys.stdin).get("access_token",""))')
  if [ -z "$tok27" ]; then
    echo; bad "could not sign in as $FC_TEST_EMAIL — #29 did not run"
  else
    uid27=$(python3 -c "
import base64,json,sys
p=sys.argv[1].split('.')[1]
print(json.loads(base64.urlsafe_b64decode(p+'='*(-len(p)%4)))['sub'])" "$tok27")
    S27=(-H "apikey: $KEY" -H "Authorization: Bearer $tok27" -H "x-upsert: true")

    echo
    echo "#29 job-files must refuse a renderable content-type (018)"

    # Positive control FIRST. Without it, a rejection below proves nothing —
    # a bad path, an expired token or an RLS denial all look like success, and
    # the check would pass loudest exactly when it is most broken.
    ctl=$(curl -s -o /dev/null -w '%{http_code}' -X POST \
      "$URL/storage/v1/object/job-files/$uid27/verify-security/probe.bin" \
      "${S27[@]}" -H "Content-Type: application/octet-stream" --data-binary 'probe')
    if [ "$ctl" != "200" ]; then
      bad "control upload returned $ctl, not 200 — #29 cannot distinguish a mime rejection from a broken probe, so its result means nothing"
    else
      svg='<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>'
      resp=$(curl -s -X POST \
        "$URL/storage/v1/object/job-files/$uid27/verify-security/probe.svg" \
        "${S27[@]}" -H "Content-Type: image/svg+xml" --data-binary "$svg")
      if echo "$resp" | grep -qi 'mime type\|invalid_mime_type\|not supported'; then
        ok "storage refused image/svg+xml (control upload succeeded, so this is the mime check talking)"
      elif echo "$resp" | grep -q '"Key"\|"Id"'; then
        bad "STORAGE ACCEPTED image/svg+xml — it will be served renderable from the storage origin to whoever downloads it. Apply migration 018, then DELETE $uid27/verify-security/probe.svg by hand (no DELETE policy exists): $(echo "$resp" | head -c 160)"
      else
        bad "unexpected response, cannot tell whether the mime allowlist held: $(echo "$resp" | head -c 200)"
      fi
    fi
  fi
fi

# ── #30 (ninth audit) ────────────────────────────────────────────────────────
# The two secret-gated functions must be reachable AND refusing.
#
# video-job-poller and notify-bid-placed are invoked by pg_cron and by a DB
# webhook, neither of which sends an Authorization header — so both are deployed
# --no-verify-jwt and their own secret check is the entire gate. Redeploying
# either without the flag flips verify_jwt back on, and then the platform
# gateway 401s the caller before the function ever runs. Nothing errors: the
# cron row keeps firing, the function is "ACTIVE" in the dashboard, and video
# reconstructions simply stop completing. That is exactly what happened on
# 2026-07-29 while deploying the content-type fix.
#
# Two failure directions, and telling them apart is the whole point:
#   gateway JSON (UNAUTHORIZED_NO_AUTH_HEADER) → verify_jwt is back ON, the
#     caller is locked out, redeploy with --no-verify-jwt
#   plain "Unauthorized"                       → our own check, working
#   200                                        → the secret gate is GONE
# Anon-only and read-only; sends no secret and therefore can never succeed.
for fn in video-job-poller notify-bid-placed; do
  echo
  echo "#30 $fn must be gateway-reachable and secret-gated"
  resp=$(curl -s -X POST "$URL/functions/v1/$fn")
  code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$URL/functions/v1/$fn")
  if echo "$resp" | grep -q 'UNAUTHORIZED_NO_AUTH_HEADER\|Missing authorization header'; then
    bad "$fn IS LOCKED OUT AT THE GATEWAY — verify_jwt got turned back on, so pg_cron/the DB webhook cannot reach it and its work has silently stopped. Redeploy: supabase functions deploy $fn --no-verify-jwt"
  elif [ "$code" = "200" ]; then
    bad "$fn RAN WITHOUT A SECRET — its secret check is missing or its env var is unset, and anyone can invoke it"
  elif [ "$code" = "401" ]; then
    ok "$fn reachable, and its own secret check refused an unauthenticated call"
  else
    bad "unexpected response from $fn (http $code), cannot tell whether it is reachable or gated: $(echo "$resp" | head -c 160)"
  fi
done

# ── #31 (ninth audit) ────────────────────────────────────────────────────────
# Stripe must be able to REACH the webhook, and the signature must still gate it.
#
# Stripe sends stripe-signature and nothing else — no Authorization header, no
# apikey. While stripe-webhook is deployed with verify_jwt on, the platform
# gateway 401s every delivery before the function runs, and the failure is
# invisible from inside the product: checkout still redirects, Stripe still shows
# the payment as succeeded, and only Stripe's own dashboard records the failing
# delivery. paid_at is never set, the job never reaches in_progress,
# accepted_maker_id is never assigned and the maker never gets the files email.
#
# Confirmed unreachable on 2026-07-29 in BOTH forms, the bare URL and the
# ?apikey= variant — so there is no endpoint URL that makes it work. The fix is
# a redeploy with --no-verify-jwt, which is safe because constructEventAsync
# rejects anything unsigned with a 400.
#
# Three outcomes, and the status code alone cannot separate them:
#   gateway JSON / no-auth-header → verify_jwt is ON, deliveries are bouncing
#   400 + invalid signature       → reachable, and the signature check works
#   200                           → an unsigned event was ACCEPTED, which would
#                                   mean anyone can mark any job paid
# Read-only: the signature is deliberately bogus, so no event is ever processed.
echo
echo "#31 Stripe must reach the webhook, and the signature must gate it"
sig_resp=$(curl -s -X POST "$URL/functions/v1/stripe-webhook" \
  -H "Content-Type: application/json" -H "stripe-signature: t=1,v1=deadbeef" \
  -d '{"type":"checkout.session.completed"}')
sig_code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$URL/functions/v1/stripe-webhook" \
  -H "Content-Type: application/json" -H "stripe-signature: t=1,v1=deadbeef" \
  -d '{"type":"checkout.session.completed"}')
if echo "$sig_resp" | grep -q 'UNAUTHORIZED_NO_AUTH_HEADER\|Missing authorization header'; then
  bad "STRIPE CANNOT REACH THE WEBHOOK — verify_jwt is on, so every delivery is 401'd at the gateway and no payment is ever recorded (paid_at stays null, the maker is never hired or emailed). Redeploy: supabase functions deploy stripe-webhook --no-verify-jwt"
elif [ "$sig_code" = "200" ]; then
  bad "WEBHOOK ACCEPTED AN UNSIGNED EVENT — signature verification is not running, so anyone can mark any job paid and hire any maker"
elif [ "$sig_code" = "503" ]; then
  # The check this branch exists for. Before the function distinguished them,
  # an unset secret returned the same 400 as a forged request, so #31 went green
  # against a webhook that could never accept a real event — the check passing
  # loudest in the state it was written to catch.
  bad "STRIPE_WEBHOOK_SECRET IS NOT SET — the webhook rejects every delivery as unsigned, including genuine ones, so no payment can ever be recorded. Add the destination in Stripe, then: supabase secrets set STRIPE_WEBHOOK_SECRET=whsec_..."
elif [ "$sig_code" = "400" ]; then
  ok "webhook is reachable, has a signing secret, and refused a bogus signature (400)"
else
  bad "unexpected response from stripe-webhook (http $sig_code): $(echo "$sig_resp" | head -c 160)"
fi

# ── #32 #33 (tenth audit, migration 024) ─────────────────────────────────────
# job_shipments holds the buyer's home address. anon must see none of it, and —
# separately — must hold no write privilege on it.
#
# The two are checked apart on purpose. RLS would refuse the writes anyway, so a
# combined check goes green while the privilege is still held. That is exactly
# how 015 hid for a day: `GRANT SELECT` read like a definition of the surface
# when it was only an addition to it, and public_jobs stayed anon-writable
# underneath a passing read test.
#
# Read-only in effect: every probe here asserts a refusal, and the DELETE is
# deliberately unfiltered because that is the known-bad shape — 015's finding
# was that `DELETE` with no filter emptied the table. A probe narrowed to a
# non-existent id would pass against a table anyone can still truncate.
echo
echo "#32 anon must not read job_shipments"
ship_anon=$(curl -s "$URL/rest/v1/job_shipments?select=*&limit=5" \
  -H "apikey: $KEY" -H "Authorization: Bearer $KEY")
if echo "$ship_anon" | grep -q '"line1"\|"postal_code"\|"recipient_name"'; then
  bad "ANON CAN READ SHIPPING ADDRESSES — buyers' home addresses are public: $(echo "$ship_anon" | head -c 160)"
elif [ "$ship_anon" = "[]" ] || echo "$ship_anon" | grep -q 'permission denied\|PGRST'; then
  ok "anon gets nothing from job_shipments"
else
  bad "unexpected response reading job_shipments as anon: $(echo "$ship_anon" | head -c 160)"
fi

echo
echo "#33 anon must hold no write privilege on job_shipments"
ship_ins=$(curl -s -X POST "$URL/rest/v1/job_shipments" \
  -H "apikey: $KEY" -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"job_id":"pb-probe-032","city":"probe"}')
ship_del=$(curl -s -o /dev/null -w '%{http_code}' -X DELETE "$URL/rest/v1/job_shipments" \
  -H "apikey: $KEY" -H "Authorization: Bearer $KEY")
# 42501 is the RLS refusal; "permission denied for table" is the privilege one.
# Either is a pass for the INSERT — the point of the DELETE half is that an
# unfiltered delete must never come back 2xx.
if echo "$ship_ins" | grep -q '"job_id"'; then
  bad "ANON INSERTED A ROW INTO job_shipments — forged shipping addresses: $(echo "$ship_ins" | head -c 160)"
elif [ "$ship_del" = "200" ] || [ "$ship_del" = "204" ]; then
  bad "ANON DELETE ON job_shipments RETURNED $ship_del — an unfiltered delete drops every shipping address in the table"
else
  ok "anon INSERT and unfiltered DELETE on job_shipments both refused (delete http $ship_del)"
fi

# ── #44 #45 #46 (Connect payouts, migrations 034/035) ────────────────────────
# maker_payout_accounts links a real person to a real Stripe account that real
# money moves through. Same two-part shape as #32/#33 and for the same reason:
# a combined check goes green while the privilege is still held.
echo
echo "#44 anon must not read maker_payout_accounts"
pay_anon=$(curl -s "$URL/rest/v1/maker_payout_accounts?select=*&limit=5" \
  -H "apikey: $KEY" -H "Authorization: Bearer $KEY")
# `[]` IS NOT A PASS, and this is not pedantry — it was caught here. Control-
# tested on 2026-08-30 by granting anon SELECT: this check went green anyway,
# because the table has no rows yet and an empty table answers `[]` whether the
# privilege is held or not. It would have stayed green until the first maker
# onboarded, which is the exact moment nobody re-reads a passing check.
#
# The design REVOKEs all from anon (migration 034), so the only correct answer
# is a privilege refusal. `[]` means the probe could not tell, and says so.
if echo "$pay_anon" | grep -q '"stripe_account_id"'; then
  bad "ANON CAN READ CONNECTED ACCOUNTS — every maker's Stripe account id is public: $(echo "$pay_anon" | head -c 160)"
elif echo "$pay_anon" | grep -q 'permission denied\|42501'; then
  ok "anon is refused maker_payout_accounts outright (42501)"
elif [ "$pay_anon" = "[]" ]; then
  bad "#44 PROVED NOTHING — empty result. An empty table answers [] whether or not anon holds SELECT; expected a 42501 privilege refusal. If the table is genuinely empty, re-run once a maker exists, but do not read this as a pass."
else
  bad "unexpected response reading maker_payout_accounts as anon: $(echo "$pay_anon" | head -c 160)"
fi

echo
echo "#45 anon must hold no write privilege on maker_payout_accounts"
# A forged row here is the whole game: payouts_enabled is what the bid gate
# reads, and stripe_account_id is where release-payout sends the transfer.
# Writing either would let an attacker be paid for someone else's work.
pay_ins=$(curl -s -X POST "$URL/rest/v1/maker_payout_accounts" \
  -H "apikey: $KEY" -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"user_id":"00000000-0000-0000-0000-000000000000","stripe_account_id":"acct_probe045","payouts_enabled":true}')
pay_patch=$(curl -s -o /dev/null -w '%{http_code}' -X PATCH "$URL/rest/v1/maker_payout_accounts?payouts_enabled=eq.false" \
  -H "apikey: $KEY" -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"payouts_enabled":true}')
if echo "$pay_ins" | grep -q '"stripe_account_id"'; then
  bad "ANON INSERTED A CONNECTED ACCOUNT — an attacker can point a payout at their own Stripe account: $(echo "$pay_ins" | head -c 160)"
elif [ "$pay_patch" = "200" ] || [ "$pay_patch" = "204" ]; then
  bad "ANON PATCH ON maker_payout_accounts RETURNED $pay_patch — anyone can switch payouts_enabled on and pass the bid gate"
else
  ok "anon INSERT and PATCH on maker_payout_accounts both refused (patch http $pay_patch)"
fi

echo
echo "#46 anon must not call has_payout_account (it is a can-this-person-be-paid oracle)"
# Same class as #38's has_active_maker_sub probe, and the same trap: calling it
# with WRONG parameter names returns PGRST202 "function not found", which looks
# like a pass and is not one. Use the real signature.
pay_rpc=$(curl -s -X POST "$URL/rest/v1/rpc/has_payout_account" \
  -H "apikey: $KEY" -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"p_user_id":"00000000-0000-0000-0000-000000000000"}')
if echo "$pay_rpc" | grep -q 'PGRST202'; then
  bad "#46 PROVED NOTHING — PGRST202 means the signature was wrong, not that the function is locked down. Fix the probe."
elif echo "$pay_rpc" | grep -q '42501\|permission denied'; then
  ok "anon is refused has_payout_account (42501, correct signature)"
elif echo "$pay_rpc" | grep -qi 'true\|false'; then
  bad "ANON CAN CALL has_payout_account — payout status for any user id is readable with the published key: $(echo "$pay_rpc" | head -c 160)"
else
  bad "unexpected response calling has_payout_account as anon: $(echo "$pay_rpc" | head -c 160)"
fi

# ── #37–#42 (maker subscriptions, migrations 029/030/031) ────────────────────
# The subscription surface was verified by hand at deploy time and by hand only,
# which means nothing re-checks it. These pin that verification.
#
# THE TRAP THESE CHECKS ARE WRITTEN AROUND. Probing an RPC with the wrong
# parameter NAMES returns PGRST202 "no function matches" — PostgREST resolves
# overloads by argument name, so a typo'd probe never reaches the function and
# never touches its privileges. That response contains no row and no data, so a
# naive `grep -qv leaked` check calls it a pass. It is not one: it proves only
# that the probe was malformed. The revoke could have been dropped entirely and
# the check would stay green.
#
# So every RPC probe below uses the EXACT deployed signature, and treats PGRST202
# as a FAILURE OF THE CHECK rather than a pass. If a migration ever renames a
# parameter, these go red and say why, instead of going quietly green.
echo
echo "#37 anon must not read platform_flags (whether the paywall is OFF is the secret)"
flags_anon=$(curl -s "$URL/rest/v1/platform_flags?select=*" \
  -H "apikey: $KEY" -H "Authorization: Bearer $KEY")
if echo "$flags_anon" | grep -q 'bid_requires_subscription'; then
  bad "ANON CAN READ platform_flags — the paywall's armed/disarmed state is public: $(echo "$flags_anon" | head -c 160)"
elif [ "$flags_anon" = "[]" ]; then
  # Not a pass. Migration 030 §"revoke all on platform_flags from anon" means the
  # correct answer is a privilege error. An empty array means the SELECT grant is
  # held again and only the absence of an RLS policy is hiding the row — the
  # exact 016 shape, one accidental permissive policy away from leaking.
  bad "platform_flags RETURNED [] RATHER THAN A PRIVILEGE ERROR — the anon SELECT grant has been restored; migration 030 revoked it. One permissive policy away from leaking the paywall state"
elif echo "$flags_anon" | grep -q 'permission denied\|42501'; then
  ok "anon is refused platform_flags outright (42501)"
else
  bad "unexpected response reading platform_flags as anon: $(echo "$flags_anon" | head -c 160)"
fi

echo
echo "#38 anon must not call has_active_maker_sub (it is a paying-maker oracle)"
# Correct signature: has_active_maker_sub(p_user_id uuid). See the PGRST202 note
# above — the all-zeros uuid is used so that even an unexpected EXECUTION reads
# nobody's real billing state.
sub_rpc=$(curl -s -X POST "$URL/rest/v1/rpc/has_active_maker_sub" \
  -H "apikey: $KEY" -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"p_user_id":"00000000-0000-0000-0000-000000000000"}')
if echo "$sub_rpc" | grep -q 'PGRST202'; then
  bad "THIS CHECK PROVED NOTHING — has_active_maker_sub(p_user_id) did not resolve (PGRST202). The signature changed; fix the probe before trusting this line"
elif [ "$sub_rpc" = "true" ] || [ "$sub_rpc" = "false" ]; then
  bad "ANON EXECUTED has_active_maker_sub — anyone can ask whether any user id is a paying maker with current billing. Migration 029 grants it to service_role ONLY; if a bid trigger needed it, the fix was to make the trigger SECURITY DEFINER, not to grant"
elif echo "$sub_rpc" | grep -q 'permission denied\|42501'; then
  ok "anon is refused has_active_maker_sub (42501, correct signature)"
else
  bad "unexpected response from has_active_maker_sub as anon: $(echo "$sub_rpc" | head -c 160)"
fi

echo
echo "#39 anon must not call grant_subscription_credits (it mints GPU time)"
# Correct signature: (p_user_id uuid, p_quantity int, p_stripe_invoice_id text).
# The all-zeros uuid matters here for a second reason: if the revoke has been
# dropped, the ledger insert hits its foreign key to auth.users and mints nothing,
# so this probe cannot create the credits it exists to prove nobody can create.
# Per migration 029 §6, ANY response that looks like execution — including a
# foreign-key or constraint error — means the revoke did not take.
grant_rpc=$(curl -s -X POST "$URL/rest/v1/rpc/grant_subscription_credits" \
  -H "apikey: $KEY" -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"p_user_id":"00000000-0000-0000-0000-000000000000","p_quantity":99,"p_stripe_invoice_id":"in_verify_probe"}')
if echo "$grant_rpc" | grep -q 'PGRST202'; then
  bad "THIS CHECK PROVED NOTHING — grant_subscription_credits(p_user_id,p_quantity,p_stripe_invoice_id) did not resolve (PGRST202). The signature changed; fix the probe before trusting this line"
elif echo "$grant_rpc" | grep -q '23503\|foreign key\|invalid credit quantity\|violates'; then
  bad "ANON EXECUTED grant_subscription_credits — it reached the function body (constraint error, not a privilege error). Any visitor can mint generation credits, i.e. real Modal GPU time: $(echo "$grant_rpc" | head -c 160)"
elif echo "$grant_rpc" | grep -q 'permission denied\|42501'; then
  ok "anon is refused grant_subscription_credits (42501, correct signature)"
else
  bad "unexpected response from grant_subscription_credits as anon: $(echo "$grant_rpc" | head -c 160)"
fi

echo
echo "#40 anon must hold no write privilege on maker_subscriptions"
# The self-service "make me a paying maker" endpoint, if it existed. Migration 029
# revokes INSERT/UPDATE/DELETE outright rather than relying on the absence of a
# policy, so this asserts the privilege is gone, not merely unused. The row shape
# is a valid one (every NOT NULL column present, statuses inside the CHECK) so a
# refusal here is a privilege refusal and not the schema saving us by accident.
ms_ins=$(curl -s -X POST "$URL/rest/v1/maker_subscriptions" \
  -H "apikey: $KEY" -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"user_id":"00000000-0000-0000-0000-000000000000","stripe_customer_id":"cus_probe","plan":"studio","status":"active","monthly_credits":85}')
ms_upd=$(curl -s -o /dev/null -w '%{http_code}' -X PATCH "$URL/rest/v1/maker_subscriptions" \
  -H "apikey: $KEY" -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"status":"active"}')
ms_read=$(curl -s "$URL/rest/v1/maker_subscriptions?select=stripe_customer_id,status&limit=5" \
  -H "apikey: $KEY" -H "Authorization: Bearer $KEY")
if echo "$ms_ins" | grep -q '"user_id"'; then
  bad "ANON INSERTED INTO maker_subscriptions — anyone can grant themselves an active subscription and bid for free: $(echo "$ms_ins" | head -c 160)"
elif [ "$ms_upd" = "200" ] || [ "$ms_upd" = "204" ]; then
  bad "ANON UNFILTERED PATCH ON maker_subscriptions RETURNED $ms_upd — every maker's billing state can be rewritten"
elif echo "$ms_read" | grep -q 'cus_'; then
  bad "ANON CAN READ maker_subscriptions — Stripe customer ids and billing status are public: $(echo "$ms_read" | head -c 160)"
else
  ok "anon INSERT/PATCH on maker_subscriptions refused (patch http $ms_upd), and reads return no rows"
fi

echo
echo "#41 the subscription edge functions must be reachable and refuse anon"
# Both must 401. A 404 is the failure worth naming separately: it means the
# function was never deployed, and the site's "Subscribe"/"Manage billing"
# buttons are dead — which looks to a maker exactly like a broken site.
sub_fn=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$URL/functions/v1/create-subscription-checkout" \
  -H "Content-Type: application/json" -d '{"plan":"hobby"}')
por_fn=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$URL/functions/v1/create-billing-portal" \
  -H "Content-Type: application/json" -d '{}')
if [ "$sub_fn" = "404" ] || [ "$por_fn" = "404" ]; then
  bad "A SUBSCRIPTION FUNCTION IS NOT DEPLOYED (create-subscription-checkout $sub_fn, create-billing-portal $por_fn) — the Subscribe / Manage billing buttons are dead"
elif [ "$sub_fn" = "200" ] || [ "$por_fn" = "200" ]; then
  bad "A SUBSCRIPTION FUNCTION ACCEPTED AN UNAUTHENTICATED CALL (create-subscription-checkout $sub_fn, create-billing-portal $por_fn) — checkout and billing-portal sessions can be opened without an account"
elif [ "$sub_fn" = "401" ] && [ "$por_fn" = "401" ]; then
  ok "create-subscription-checkout and create-billing-portal both 401 unauthenticated"
else
  bad "unexpected response from the subscription functions (checkout $sub_fn, portal $por_fn) — expected 401 from both"
fi

echo
echo "#42 the bid gate must not answer questions about someone else's subscription"
# Migration 032. BEFORE ROW INSERT triggers run BEFORE the RLS INSERT policy's
# WITH CHECK — migration 030's comment claimed the opposite, and the probe below
# is what disproved it: with the published anon key it reached the trigger and
# came back P0001 rather than an RLS refusal.
#
# That made the gate an oracle. Point it at any user id and, once the flag is
# armed, the reply distinguishes "no maker profile" from "has a profile, not
# subscribed" from "has a profile and is paying" — the exact question migration
# 029 refuses to answer by granting has_active_maker_sub to service_role only.
#
# The bidder_id below is a real maker profile id (maker_profiles is public by
# design), because that is the only id that gets PAST the profile trigger and
# reaches the subscription gate. A made-up uuid stops one trigger earlier and
# proves nothing about this fix.
#
# HONEST LIMIT, so nobody reads more into a green line than it carries: while
# bid_requires_subscription is false the gate returns early and this passes
# trivially. It becomes load-bearing the moment the flag is armed — which is
# exactly when nobody thinks to re-test — so it is pinned now rather than
# written later. The assertion is correct in both states.
probe_maker=$(curl -s "$URL/rest/v1/maker_profiles?select=id&limit=1" \
  -H "apikey: $KEY" -H "Authorization: Bearer $KEY" \
  | python3 -c 'import sys,json;d=json.load(sys.stdin);print(d[0]["id"] if d else "")' 2>/dev/null)
probe_job=$(curl -s "$URL/rest/v1/public_jobs?select=id&limit=1" \
  -H "apikey: $KEY" -H "Authorization: Bearer $KEY" \
  | python3 -c 'import sys,json;d=json.load(sys.stdin);print(d[0]["id"] if d else "")' 2>/dev/null)
if [ -z "$probe_maker" ] || [ -z "$probe_job" ]; then
  printf '  \033[33mSKIP\033[0m  need one public maker profile and one public job to probe against\n'
else
  # Refused either way — RLS denies an anon insert naming a bidder_id it did not
  # authenticate as. What is under test is WHICH refusal comes back.
  oracle=$(curl -s -X POST "$URL/rest/v1/bids" \
    -H "apikey: $KEY" -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
    -d "{\"job_id\":\"$probe_job\",\"bidder_id\":\"$probe_maker\",\"price\":25,\"days_estimate\":3}")
  if echo "$oracle" | grep -q 'maker subscription is required'; then
    bad "THE BID GATE IS A SUBSCRIPTION ORACLE — an anon POST naming someone else's bidder_id was told their subscription status. Migration 032's own-bid guard is missing or was reverted: $(echo "$oracle" | head -c 160)"
  elif echo "$oracle" | grep -q '"id"'; then
    bad "ANON INSERTED A BID FOR ANOTHER USER — the bids INSERT policy is not enforcing auth.uid() = bidder_id: $(echo "$oracle" | head -c 160)"
  else
    ok "anon bidding as another user is refused without disclosing their subscription state"
  fi
fi

# ── #34 #35 (tenth audit, migration 024) ─────────────────────────────────────
# The same two questions one role up. `authenticated` is the role every signed-in
# visitor holds, and migration 024 revokes everything but SELECT from it — so a
# stranger with an account must see zero rows and be unable to write any.
#
# "A stranger" is the load-bearing case: the policies key off jobs.owner_id and
# jobs.accepted_maker_id, and the failure mode worth catching is a policy that
# matches on having merely bid, which is how 016's dropped policy leaked whole
# job rows. FC_TEST_EMAIL is not the owner or hired maker of anything in
# production, so it stands in for that stranger.
#
# Own sign-in, same reasoning as #29 — this needs nothing the earlier block built.
if [ -z "${FC_TEST_EMAIL:-}" ] || [ -z "${FC_TEST_PASSWORD:-}" ]; then
  echo
  printf '  \033[33mSKIP\033[0m  #34 #35 #36 need FC_TEST_EMAIL + FC_TEST_PASSWORD (a throwaway account)\n'
else
  tok32=$(curl -s -X POST "$URL/auth/v1/token?grant_type=password" \
    -H "apikey: $KEY" -H "Content-Type: application/json" \
    -d "{\"email\":\"$FC_TEST_EMAIL\",\"password\":\"$FC_TEST_PASSWORD\"}" \
    | python3 -c 'import sys,json;print(json.load(sys.stdin).get("access_token",""))')
  if [ -z "$tok32" ]; then
    echo; bad "could not sign in as $FC_TEST_EMAIL — #34 #35 #36 did not run"
  else
    SAUTH=(-H "apikey: $KEY" -H "Authorization: Bearer $tok32" -H "Content-Type: application/json")

    echo
    echo "#34 a signed-in stranger must not read anyone's shipping address"
    ship_auth=$(curl -s "$URL/rest/v1/job_shipments?select=*&limit=5" "${SAUTH[@]}")
    if echo "$ship_auth" | grep -q '"line1"\|"postal_code"\|"recipient_name"'; then
      bad "A SIGNED-IN STRANGER CAN READ SHIPPING ADDRESSES — the SELECT policies are not scoping to owner/hired maker: $(echo "$ship_auth" | head -c 160)"
    elif [ "$ship_auth" = "[]" ]; then
      ok "signed-in stranger gets zero rows from job_shipments"
    else
      bad "unexpected response reading job_shipments as $FC_TEST_EMAIL: $(echo "$ship_auth" | head -c 160)"
    fi

    echo
    echo "#35 a signed-in stranger must hold no write privilege on job_shipments"
    sa_ins=$(curl -s -X POST "$URL/rest/v1/job_shipments" "${SAUTH[@]}" \
      -d '{"job_id":"pb-probe-035","city":"probe"}')
    # Unfiltered again, and for the same reason as #33: this is the shape that
    # empties the table, so it is the shape worth pinning.
    sa_del=$(curl -s -o /dev/null -w '%{http_code}' -X DELETE "$URL/rest/v1/job_shipments" "${SAUTH[@]}")
    sa_upd=$(curl -s -o /dev/null -w '%{http_code}' -X PATCH "$URL/rest/v1/job_shipments" "${SAUTH[@]}" \
      -d '{"tracking_number":"probe"}')
    if echo "$sa_ins" | grep -q '"job_id"'; then
      bad "A SIGNED-IN USER INSERTED INTO job_shipments — anyone can forge a shipping address on any job: $(echo "$sa_ins" | head -c 160)"
    elif [ "$sa_del" = "200" ] || [ "$sa_del" = "204" ]; then
      bad "SIGNED-IN UNFILTERED DELETE ON job_shipments RETURNED $sa_del — every shipping address in the table can be dropped"
    elif [ "$sa_upd" = "200" ] || [ "$sa_upd" = "204" ]; then
      bad "SIGNED-IN UNFILTERED PATCH ON job_shipments RETURNED $sa_upd — anyone can rewrite every tracking number"
    else
      ok "signed-in INSERT/DELETE/PATCH on job_shipments all refused (delete $sa_del, patch $sa_upd)"
    fi

    # ── #36 ──────────────────────────────────────────────────────────────────
    # mark-shipped writes under the SERVICE ROLE — it sets tracking and moves a
    # job to `shipped`, bypassing RLS entirely. Its own owner check is therefore
    # the only thing standing between a signed-in stranger and marking someone
    # else's paid commission as posted, which would let the buyer's confirm
    # button close it out and the maker never get told.
    #
    # The target is a real in_progress job taken from the public feed, not a
    # made-up id: a 404 on an id that does not exist proves only that the
    # function can read the jobs table. If the feed has no in_progress job there
    # is nothing to probe, and this SKIPs loudly rather than passing on nothing.
    echo
    echo "#36 mark-shipped must refuse a caller who is not the hired maker"
    victim_job=$(curl -s "$URL/rest/v1/public_jobs?select=id&status=eq.in_progress&limit=1" \
      -H "apikey: $KEY" -H "Authorization: Bearer $KEY" \
      | python3 -c 'import sys,json;d=json.load(sys.stdin);print(d[0]["id"] if d else "")' 2>/dev/null)
    if [ -z "$victim_job" ]; then
      printf '  \033[33mSKIP\033[0m  no in_progress job in the public feed to probe against\n'
    else
      ms_code=$(curl -s -o /tmp/fc_ms_body -w '%{http_code}' -X POST "$URL/functions/v1/mark-shipped" \
        "${SAUTH[@]}" \
        -d "{\"jobId\":\"$victim_job\",\"carrier\":\"probe\",\"trackingNumber\":\"probe\"}")
      ms_body=$(head -c 200 /tmp/fc_ms_body 2>/dev/null); rm -f /tmp/fc_ms_body
      if [ "$ms_code" = "200" ]; then
        bad "MARK-SHIPPED ACCEPTED A STRANGER — any signed-in user can mark job $victim_job shipped and write its tracking number"
      elif [ "$ms_code" = "403" ]; then
        ok "mark-shipped refused a non-hired caller (403)"
      elif [ "$ms_code" = "429" ]; then
        printf '  \033[33mSKIP\033[0m  rate-limited (429) — rerun in a minute\n'
      elif [ "$ms_code" = "401" ]; then
        bad "mark-shipped 401'd a valid JWT — the function is unreachable from the browser, so no maker can ever record tracking"
      else
        bad "unexpected response from mark-shipped (http $ms_code): $ms_body"
      fi
    fi
  fi
fi

# ── #43 #43b (browser reachability — 2026-08-18) ──────────────────────────────
# Every check above this line probes with curl, and curl does not enforce CORS.
# That is a structural blind spot, not an oversight in any one check: an edge
# function can be perfectly deployed, correctly gated, and return exactly the
# status code we assert on, while being completely unreachable from the browser
# because its Access-Control-Allow-Origin names a hostname the page is not on.
# #41 passed for days against precisely that state.
#
# So this check sends an Origin header and asserts on the reply.
#
# The invariant is deliberately NOT "the origin must be www" — which of the
# hostnames wins is an open decision (301 apex->www / re-pin the functions to
# the apex / allowlist both). The invariant that holds under every one of those
# outcomes is: whatever origins the site actually serves pages from, the
# functions the browser calls must accept all of them. Both sides are derived
# at runtime, so this keeps asserting something true after the fix lands
# instead of quietly going green on a hardcoded expectation.
#
# NOT a reflection check. As of 2026-08-18 the header is a static string and an
# arbitrary Origin does NOT come back echoed. Do not "fix" a failure here by
# reflecting the request Origin — that turns an availability bug into a real
# vulnerability. #43 fails loudly if a fix ever does that.
echo
echo "#43 every browser-called edge function must allow every origin the site is served from"

# The function list comes from the site's own JS, not a list maintained here —
# a function added to the frontend next month is covered without anyone
# remembering to extend this check.
browser_fns=$(grep -rho 'functions/v1/[a-z0-9-]*' site/*.js 2>/dev/null \
  | sed 's|functions/v1/||' | sort -u)

# An origin counts only if that hostname really serves the page itself. A host
# that 301s off to the other one is not a page origin and its functions are
# never called from it.
served_origins=""
for h in fotoscraft.com www.fotoscraft.com; do
  eff=$(curl -s -L -o /dev/null -w '%{http_code} %{url_effective}' "https://$h/makers.html" 2>/dev/null)
  ecode=${eff%% *}; ehost=$(echo "${eff#* }" | awk -F/ '{print $3}')
  [ "$ecode" = "200" ] && [ "$ehost" = "$h" ] && served_origins="$served_origins https://$h"
done

if [ -z "$browser_fns" ]; then
  bad "THIS CHECK PROVED NOTHING — could not read any functions/v1/ call out of site/*.js; the grep needs fixing before this line can be trusted"
elif [ -z "$served_origins" ]; then
  bad "THIS CHECK PROVED NOTHING — neither fotoscraft.com nor www.fotoscraft.com served /makers.html itself; cannot tell which origins are real"
else
  # Ask for the preflight and judge ONLY what the function itself answered.
  #
  # The Supabase gateway sometimes answers a preflight instead of the function.
  # Observed 2026-08-28: one occurrence in a full suite run, then zero in 125
  # follow-up probes. Its reply is `access-control-allow-origin: *`, and reading
  # that as the function's answer flipped this check into a CRITICAL "reflects
  # any origin" against `mark-shipped`, which was in fact correct — a false
  # critical on the loudest check in this file is its own kind of failure.
  #
  # The two answers are cleanly distinguishable, and the discriminator was
  # confirmed against production rather than assumed:
  #   function: HTTP 200, `vary: Accept-Encoding, Origin`  (withCors sets Origin)
  #   gateway:  HTTP 401, `vary: Accept-Encoding`          (no Origin, ACAO `*`)
  # So: retry while the gateway is answering, and never score its reply.
  #
  # `*` is no longer accepted anywhere below. It used to be tolerated in the
  # reachability branch, which meant a gateway answer could ALSO score as a
  # silent PASS — the same transient reading as critical on one side and green
  # on the other. Only an exact origin match counts now.
  preflight_acao() {   # fn origin -> prints the function's ACAO; rc 1 if it never answered
    local fn="$1" org="$2" try h st acao vary
    for try in 1 2 3; do
      h=$(curl -s -X OPTIONS "$URL/functions/v1/$fn" \
        -H "Origin: $org" -H "Access-Control-Request-Method: POST" \
        -H "Access-Control-Request-Headers: authorization,content-type" \
        -D - -o /dev/null 2>/dev/null | tr -d '\r')
      st=$(echo "$h"   | awk '/^HTTP/{print $2; exit}')
      acao=$(echo "$h" | grep -i '^access-control-allow-origin:' | head -1 | cut -d' ' -f2-)
      vary=$(echo "$h" | grep -i '^vary:' | head -1)
      if [ "$st" = "200" ] && echo "$vary" | grep -qi 'origin'; then
        echo "$acao"; return 0
      fi
    done
    return 1
  }

  cors_bad=""; cors_reflect=""; cors_unknown=""; cors_n=0
  for fn in $browser_fns; do
    for org in $served_origins; do
      if acao=$(preflight_acao "$fn" "$org"); then
        cors_n=$((cors_n+1))
        [ "$acao" = "$org" ] || \
          cors_bad="$cors_bad\n         $fn is unreachable from $org (allow-origin: ${acao:-<absent>})"
      else
        cors_unknown="$cors_unknown $fn(from ${org#https://})"
      fi
    done
    # Same probe with an origin that must never be allowed. Catches a fix that
    # "works" by echoing whatever the caller sends.
    if eco=$(preflight_acao "$fn" "https://evil.example.com"); then
      cors_n=$((cors_n+1))
      case "$eco" in
        "https://evil.example.com"|"*") cors_reflect="$cors_reflect $fn" ;;
      esac
    else
      cors_unknown="$cors_unknown $fn(hostile-probe)"
    fi
  done

  if [ -n "$cors_unknown" ]; then
    bad "THIS CHECK PROVED NOTHING for:$cors_unknown — the gateway answered the preflight three times running instead of the function (401, no Origin in vary), so there is no function reply to score. Re-run; if it persists, that function is not booting and its CORS is genuinely unverified"
  elif [ -n "$cors_reflect" ]; then
    bad "AN EDGE FUNCTION REFLECTS ANY ORIGIN —$cors_reflect returned the attacker's own origin (or *). Any site can now make credentialed calls on a signed-in user's behalf. The allowed origins must stay a closed set"
  elif [ -n "$cors_bad" ]; then
    printf '  \033[31mFAIL\033[0m  %b\n' "EDGE FUNCTIONS ARE UNREACHABLE FROM AN ORIGIN THE SITE SERVES — payments/generation are dead for anyone on that hostname:$cors_bad"
    fail=$((fail+1))
  else
    ok "all $(echo "$browser_fns" | wc -w | tr -d ' ') browser-called functions allow every served origin, none reflects a hostile origin ($cors_n function-answered preflights)"
  fi
fi

echo
echo "#43b the canonical hostname must be one the site actually serves"
# The other half of the same seam. #43 proves the functions match the origins
# the site serves; this proves the origin we advertise to search engines is one
# of them. Fixing the split with a 301 and leaving the canonical tags pointing
# at the redirected-away host passes #43 and is still wrong.
canon_hosts=$(grep -rho 'rel="canonical" href="https://[a-z0-9.-]*' site/*.html 2>/dev/null \
  | sed 's|.*href="https://||' | sort -u)
if [ -z "$canon_hosts" ]; then
  bad "THIS CHECK PROVED NOTHING — no rel=canonical href found in site/*.html"
else
  canon_bad=""
  for ch in $canon_hosts; do
    echo "$served_origins" | grep -q "https://$ch\b" || canon_bad="$canon_bad $ch"
  done
  if [ -n "$canon_bad" ]; then
    bad "CANONICAL POINTS AT A HOST THE SITE DOES NOT SERVE ITSELF —$canon_bad (served:${served_origins:-none}). Search traffic lands on a hostname that redirects away or is dead"
  else
    ok "canonical host(s) $(echo "$canon_hosts" | tr '\n' ' ')— all served directly"
  fi
fi

echo
echo "────────────────────────────────────────"
printf 'passed %d, failed %d\n' "$pass" "$fail"
[ "$fail" -eq 0 ] || exit 1
