# Wave 1 — Postgres perimeter audit (RLS, grants, Storage) — REVISED after orchestrator review

Scope: `supabase/migrations/` + the root `supabase-setup.sql` / `supabase-migration-00N.sql`
history + storage policy definitions. Read in filename order; everything below is the
**final cumulative state**, not what any single migration said.

Threat model: an attacker holds the `anon` key from `site/config.js` and talks straight to
PostgREST / the Storage API. Where a JWT is needed they sign up (signup auto-confirms).

**Revision note (v2):** the v1 HIGH is **WITHDRAWN as a false positive** — see §3. Findings
were then re-verified against the edge-function code that would contain the mitigating
control, not against the migrations alone. The v1 MEDIUM is **downgraded to LOW** with an
explicit commitment on severity. Net: **0 CRITICAL, 0 HIGH, 0 MEDIUM, 6 LOW.**

---

## 1. Final-state RLS matrix

`auth` column = what the role can actually do end-to-end (table GRANT ∧ RLS policy).
"—" = no policy exists for that verb, therefore denied.

### `jobs` — RLS **ENABLED**

| Verb | anon | authenticated | Final policy |
|---|---|---|---|
| SELECT | ✗ | own rows only | `Owner reads own jobs` USING `auth.uid()=owner_id` (006b); `Accepted maker reads job` USING `auth.uid()=accepted_maker_id` (006b). `Public read` dropped in 006b, `Bidder reads job bid on` dropped in 016. |
| INSERT | ✗ | ✓ own | `Auth insert` (007) WITH CHECK `auth.uid()=owner_id AND accepted_maker_id IS NULL AND accepted_bid_id IS NULL AND paid_at IS NULL AND status IN ('needs_quote','needs_cleanup','ready_to_print','routing')` |
| UPDATE | ✗ | ✓ own | `Owner update` (supabase-setup, **never dropped**) USING `auth.uid()=owner_id`, **no WITH CHECK** → Postgres reuses USING as WITH CHECK, so `owner_id` cannot be reassigned. `Maker mark delivered` (006b) USING `uid=accepted_maker_id AND status='in_progress'` WITH CHECK `uid=accepted_maker_id AND status='delivered'`. |
| DELETE | ✗ | ✗ | none |

Triggers: `on_job_throttle` (BEFORE INSERT, 013/014), `on_jobs_maker_update` (BEFORE UPDATE,
007→014), `on_jobs_update_throttle` (BEFORE UPDATE, 016). Fire order m < u is correct.
Owner-guarded column tuple (014 §2): `paid_at, stripe_session_id, accepted_maker_id, owner_id,
created_at, bids_count`. Columns outside that tuple are owner-writable — of these, `file_url`
is **safely** so (the consumer confines it, see §3) and `status` is not (finding 1).

### `bids` — RLS **ENABLED**

| Verb | anon | authenticated | Final policy |
|---|---|---|---|
| SELECT | ✓ **all rows** | ✓ all rows | `Public read` USING `(true)` — **intentional, load-bearing, not a finding** |
| INSERT | ✗ | ✓ own, non-self | `Auth insert` (009) WITH CHECK `uid IS NOT NULL AND uid=bidder_id AND NOT EXISTS (job owned by uid)` |
| UPDATE | ✗ | ✗ | none |
| DELETE | ✗ | ✗ | none |

Columns the public SELECT actually returns (`select=*` as anon): `id, job_id, bidder_id,
bidder_name, price, days_estimate, specialty, note, created_at`. **No email, no storage path,
no payment identifier.** `bidder_id` is a raw `auth.users` UUID — see Observation A.

### `maker_profiles` — RLS **ENABLED**

| Verb | anon | authenticated | Final policy |
|---|---|---|---|
| SELECT | ✓ all | ✓ all | `Public read` USING `(true)` |
| INSERT/UPDATE/DELETE | ✗ | ✓ own row | `Own profile` FOR ALL USING `auth.uid()=id` (USING reused as WITH CHECK) |

Public columns: `id (auth uid), name, type, materials, region, rate_per_hour, created_at,
updated_at`. Trigger `on_profile_throttle` BEFORE UPDATE only (correct — PK is `auth.uid()`
so INSERT is self-bounding).

### `video_jobs` — RLS **ENABLED**

| Verb | anon | authenticated |
|---|---|---|
| SELECT | ✗ | own only (`auth.uid()=user_id`) |
| INSERT / UPDATE / DELETE | ✗ | ✗ (no policy) |

Service-role writers only. `tier` whitelisted by 016 §2.

### `job_shipments` — RLS **ENABLED** — the only table with the grants done right

`REVOKE ALL FROM PUBLIC, anon, authenticated` then `GRANT SELECT TO authenticated`.
anon holds **zero** privilege. SELECT policies only (`Owner reads own shipment`,
`Hired maker reads shipment` — the latter also requires `paid_at IS NOT NULL`).
No write policy at all, so the buyer's home address cannot be rewritten by any client.

### `generation_credits` — RLS **ENABLED**

| Verb | anon | authenticated |
|---|---|---|
| SELECT | ✗ | own row (`auth.uid()=user_id`) |
| INSERT / UPDATE / DELETE | ✗ (RLS) | ✗ (RLS) |

No `REVOKE` was issued — finding 4, defence-in-depth only. `balance >= 0` CHECK is the
concurrency guard.

### `credit_ledger` — RLS **ENABLED** — identical shape to `generation_credits`.
Partial unique indexes `uq_credit_ledger_purchase` (per `stripe_session_id`) and
`uq_credit_ledger_per_job` (per `video_job_id, reason`) are the idempotency guarantee. Sound.
Not referenced by the client at all.

### `request_log` — RLS **ENABLED, ZERO POLICIES**

All four verbs denied for `anon` and `authenticated`. **A user cannot insert into or delete
from `request_log`, so no rate limit in the product can be reset from the client.** Every
limiter writes through a `SECURITY DEFINER` function owned by `postgres` (the table owner),
which is why they work. Verified explicitly per briefing item 7 — **no finding.**

### `processed_stripe_events` — RLS **ENABLED, ZERO POLICIES.** Denied to both roles.

### `public_jobs` (VIEW, `security_invoker = off`) — **the only view in the schema**

`REVOKE ALL FROM PUBLIC, anon, authenticated` → `GRANT SELECT TO anon, authenticated`
→ `GRANT ALL TO service_role` (015). The 006a auto-updatable-view RLS bypass is closed.
Projection: `id, title, description, status, price_min, price_max, timeline_days, materials,
complexity, region, mesh_stats, printability, large, bids_count, accepted_bid_id, created_at`.
**No `owner_id`, no `file_url`, no `paid_at`, no `stripe_session_id`.** Correct.

### Storage bucket `job-files` (the only bucket — there is no separate `video-input` bucket)

`public = false`, `file_size_limit = 524288000`, `allowed_mime_types = {application/octet-stream}` (018).

| Verb | Policy | Scoping |
|---|---|---|
| INSERT | `Owners can upload job files` TO authenticated | `foldername[1] = auth.uid()::text` ✓ |
| SELECT | `Owner read job files` TO authenticated | `foldername[1] = auth.uid()::text` ✓ |
| SELECT | `Accepted maker read job files` TO authenticated (007 §1) | `foldername[2] = j.id` **AND** `foldername[1] = j.owner_id` AND `j.accepted_maker_id = uid` AND `j.status IN ('in_progress','delivered','complete')` — see finding 3 |
| UPDATE | `Owners can update own job files` TO authenticated | USING `foldername[1] = auth.uid()::text`, **no WITH CHECK** — Postgres reuses USING as WITH CHECK for UPDATE, so a `move`/`copy` out of the owner's prefix is refused. Not a hole. |
| DELETE | **none** | finding 2 |

The prior breach (public + listable bucket) is **confirmed remediated**: bucket is private,
`Public read job files` was dropped in 006b, and every remaining policy is prefix-scoped to
`auth.uid()`. 007 §1 additionally closed the forged-`jobs`-row variant by pinning `owner_id`.

**All nine tables have `ENABLE ROW LEVEL SECURITY`. None is missing.**

---

## 2. Findings

All six are LOW. I am not padding the list to look productive — this schema has survived
eight passes and the money paths are genuinely closed. Each item below has a concrete trace
and I have stated plainly where the impact is hardening rather than exploitation.

---

## LOW: `jobs.status` is unguarded for the owner, so 007's INSERT status pinning is undone by one PATCH

**File:** `supabase/migrations/20260726203000_security_audit_007.sql:50` (INSERT pins status to four early values) vs `supabase/migrations/20260727100000_derived_columns_and_profile_limits.sql:98-111` (owner branch guards six columns; `status` is not one of them) and `supabase-setup.sql:62` (`Owner update` constrains no columns).

**Attack:** A signed-in buyer, straight through PostgREST with the anon key + their own JWT:
```
PATCH /rest/v1/jobs?id=eq.<own job>
{"status":"complete"}
```
`Owner update` matches (`auth.uid() = owner_id`), `jobs_guard_maker_update`'s owner branch
does not compare `status`, `jobs_edit_rate_limit` only charges a slot when
`title`/`description` change (016 §3:123), and `jobs_status_check` permits all eight values.

**Re-verified against the code that would hold the control.** There is none, and the codebase
says so itself: `site/db.js:295` validates `["delivered","complete"]` client-side only, and
the comment at `site/db.js:314-316` states outright — *"unlike `updateJobStatus` above, the
validation here is purely for the user's benefit; the authority is entirely server-side."*
That is an acknowledgement that `updateJobStatus` has **no** server-side authority. No edge
function sits in this path; the write goes direct to PostgREST.

I traced whether this unlocks anything and it does not: every downstream control also requires
a column the buyer cannot write. `Accepted maker read job files` additionally needs
`accepted_maker_id = auth.uid()`; `Hired maker reads shipment` additionally needs
`paid_at IS NOT NULL`; `mark-shipped` re-checks both server-side
(`supabase/functions/mark-shipped/index.ts:115`). So the reach is display state only.

**Impact:** Marketplace display integrity. `site/db.js:98` queries `public_jobs` with no
status filter by default, and `site/marketplace.js:54-70` renders
`STATUS_LABEL[job.status]` on the card for whatever value is stored — so a job the buyer never
paid for renders to logged-out visitors as `complete` or `in_progress`. Also silently defeats
the intent 007 §2 wrote down ("the client does not get to open a job mid-flight"), which
currently holds only for the first millisecond of the row's life. No money, no data.

**Fix:** Add a transition whitelist to the owner branch of `jobs_guard_maker_update()`:
```sql
  IF auth.uid() = OLD.owner_id AND NEW.status IS DISTINCT FROM OLD.status THEN
    IF NOT (
         (OLD.status IN ('needs_quote','needs_cleanup','ready_to_print') AND NEW.status = 'routing')
      OR (OLD.status IN ('shipped','delivered')                          AND NEW.status = 'complete')
    ) THEN
      RAISE EXCEPTION 'that status transition is not the buyer''s to make';
    END IF;
  END IF;
```
`in_progress` stays webhook-only, `delivered` stays the maker's (`Maker mark delivered`),
`shipped` stays `mark-shipped`'s. This exactly matches what `db.js updateJobStatus` already
permits itself (`delivered`/`complete`), so no legitimate client call breaks.

**Confidence:** CONFIRMED.

---

## LOW: `storage.objects` has no DELETE policy — no user can erase their own files, and model deliverables are retained forever

**File:** `supabase-migration-006b.sql:26-84` and `supabase/migrations/20260726203000_security_audit_007.sql:23-35` — INSERT, two SELECTs and one UPDATE policy exist; **DELETE was never granted to any role.**

**Re-verified against the code that would hold the control.** I swept every `.remove(` /
delete call in `site/*.js` and `supabase/functions/*/index.ts`. The **only** storage deletion
anywhere in the product is `supabase/functions/prune-video-inputs/index.ts:148`, which is
cron-driven and `x-poller-secret`-gated. There is no user-initiated delete path, in the client
or in any edge function. Nothing mitigates this in code.

**Consequences, both concrete:**
1. **Erasure.** A user cannot remove a single byte they uploaded.
   `DELETE /storage/v1/object/job-files/<own_uid>/<job>/model.stl` returns success with an
   empty result set — Supabase Storage's `remove()` answers with no error and an empty array
   when RLS refuses, which the poller's own comment documents at
   `supabase/functions/prune-video-inputs/index.ts:154-158`. There is no self-service erasure,
   which is a GDPR Art. 17 problem the moment the first EU customer asks. `auth.users`
   deletion cascades the `jobs`/`video_jobs` rows but **not** the storage objects — see the
   manual `supabase storage rm` instructions left behind in
   `20260731010000_cleanup_e2e_verification_run.sql:50-54` and
   `20260802000000_cleanup_shipping_e2e_verification.sql:31-36`, which is the project already
   hitting this by hand twice.
2. **Growth.** Raw customer videos *are* now pruned —
   `20260804000000_prune_video_inputs_cron.sql` schedules `prune-video-inputs` daily at 03:41
   and it works because the service role bypasses RLS. (The project note *"nothing prunes
   video-input"* is now **stale**; the note *"there's no DELETE policy at all"* is still
   exactly true.) But that function deletes only three-segment keys whose middle segment is
   the literal `video-input` (`isDeletableVideo`), so `{uid}/{job_id}/model.stl` — ~95 MiB per
   completed job — is never removed by anything, by anyone.

**Impact:** No user-facing data-erasure capability (compliance exposure); monotonic storage
growth on the deliverable path with no ceiling and no path short of the service key.

**Fix:**
```sql
CREATE POLICY "Owners can delete own job files"
  ON storage.objects FOR DELETE TO authenticated
  USING (
    bucket_id = 'job-files'
    AND (storage.foldername(name))[1] = auth.uid()::text
  );
```
Scoped identically to the existing INSERT/UPDATE policies, so it grants no reach a user does
not already have on the write side. Pair it with a retention sweep for `{uid}/{job_id}/*` on
jobs in a terminal state older than N days, extending `prune-video-inputs`.

**Confidence:** CONFIRMED.

---

## LOW: the accepted-maker Storage read policy was never widened for the `shipped` status added in 024

**File:** `supabase/migrations/20260726203000_security_audit_007.sql:31` — `j.status IN ('in_progress','delivered','complete')` — vs `supabase/migrations/20260731030000_job_shipments.sql:123,155`, which added `'shipped'` to both `jobs_status_check` and the `job_shipments` read policy but not to this one.

**Re-verified against the code that would hold the control.** The maker's download button
mints its URL at `site/dashboard.js:414` via `window.db.signedUrl(job.file_url)`, which is
`site/db.js:391-398` → `_client.storage.from("job-files").createSignedUrl(...)` on the
**user's own** Supabase client. That is RLS-checked, so the storage policy is the live gate.
There is no server-side fallback: the only service-role signing in the product is
`stripe-webhook/index.ts:346`, which fires once at payment time and never again. So the gap
is real, not papered over by an edge function.

**Effect:** the hired maker downloads the STL (`in_progress`, allowed), records tracking
through `mark-shipped`, which moves the job to `shipped` — and at that instant the maker
**loses read access to the print file** until the buyer confirms and the job reaches
`complete`. A reprint after a failed print, or any re-download during the shipping window,
silently returns nothing. 024's own comment claims "nothing to change in ... the RLS policy",
which is true of the `jobs` policies but overlooked the `storage.objects` one.

**Impact:** Availability during the fulfilment window, at exactly the point the maker is most
likely to need the file again. Fails closed, so no disclosure.

**Fix:**
```sql
DROP POLICY IF EXISTS "Accepted maker read job files" ON storage.objects;
CREATE POLICY "Accepted maker read job files"
  ON storage.objects FOR SELECT TO authenticated
  USING (
    bucket_id = 'job-files'
    AND EXISTS (
      SELECT 1 FROM jobs j
      WHERE j.accepted_maker_id = auth.uid()
        AND j.status IN ('in_progress','shipped','delivered','complete')
        AND j.id = (storage.foldername(name))[2]
        AND j.owner_id::text = (storage.foldername(name))[1]
    )
  );
```

**Confidence:** CONFIRMED.

---

## LOW: the Supabase default `anon`/`authenticated` table grants were never revoked on eight of nine tables — hardening, not a live hole

**Committing to the severity the orchestrator asked for: this is DEFENCE IN DEPTH. RLS does
in fact hold today on all nine tables. There is no table where the anon key gets a write
because of these grants, and there is no view that turns them into one.**

**File:** the `REVOKE` is absent from `supabase-setup.sql:9,25,40` (`maker_profiles`, `jobs`, `bids`), `supabase-migration-005.sql:14` (`video_jobs`), `supabase-migration-006a.sql:50,66` (`processed_stripe_events`, `request_log`), `supabase/migrations/20260802120000_generation_credits.sql:21,44` (`generation_credits`, `credit_ledger`). Only `supabase/migrations/20260731030000_job_shipments.sql:77-80` does it correctly.

**Per-table missing statement:**

| Table | Held by anon/authenticated today | Missing statement |
|---|---|---|
| `jobs` | `SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER` | `REVOKE ALL ON jobs FROM PUBLIC, anon, authenticated;` then `GRANT SELECT, INSERT, UPDATE ON jobs TO authenticated;` |
| `bids` | same | `REVOKE ALL ON bids …;` then `GRANT SELECT ON bids TO anon, authenticated; GRANT INSERT ON bids TO authenticated;` |
| `maker_profiles` | same | `REVOKE ALL ON maker_profiles …;` then `GRANT SELECT TO anon, authenticated; GRANT INSERT, UPDATE, DELETE TO authenticated;` |
| `video_jobs` | same | `REVOKE ALL …;` then `GRANT SELECT ON video_jobs TO authenticated;` |
| `generation_credits` | same | `REVOKE ALL …;` then `GRANT SELECT ON generation_credits TO authenticated;` |
| `credit_ledger` | same | `REVOKE ALL …;` then `GRANT SELECT ON credit_ledger TO authenticated;` |
| `request_log` | same | `REVOKE ALL ON request_log FROM PUBLIC, anon, authenticated;` (no re-grant — no client ever touches it) |
| `processed_stripe_events` | same | `REVOKE ALL ON processed_stripe_events FROM PUBLIC, anon, authenticated;` (no re-grant) |

Plus the forward-looking half, which is the part that actually matters most: **026 revoked
default privileges on FUNCTIONS only** (`20260803050000_revoke_credit_rpcs_from_api_roles.sql:36`).
The TABLES default is untouched, so the *next* table or view created in `public` is born with
`GRANT ALL` to `anon` all over again — the precise mechanism of the 015 incident:
```sql
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM anon, authenticated;
```
`GRANT ALL ON <each table> TO service_role;` should accompany each revoke so the edge
functions are unaffected.

**What an attacker with the anon key can do today: nothing.** RLS is enabled on all nine and
denies every unpolicied verb, so `PATCH /rest/v1/generation_credits?user_id=eq.<self>` with
`{"balance":9999}` returns zero rows changed. I checked the two ways that could be false:

1. **Views.** The orchestrator is right that this is the case where the grant becomes live —
   default privileges cover views, and a `security_invoker = off` view executes as its owner
   and bypasses base-table RLS. I swept the entire repo (`*.sql`, `*.ts`, `*.js`, `*.sh`,
   `*.md`) for `CREATE VIEW` / `MATERIALIZED VIEW` / `security_invoker` / `security_barrier`.
   **`public_jobs` is the only view that exists**, it is exactly that shape, and 015 already
   did `REVOKE ALL FROM PUBLIC, anon, authenticated` before re-granting SELECT only. I also
   cross-checked the relations the client and edge functions actually address
   (`jobs, bids, maker_profiles, video_jobs, job_shipments, generation_credits, request_log,
   processed_stripe_events, public_jobs`) — no undocumented view is in use. So the 015
   repeat does not exist.
2. **TRUNCATE.** `GRANT ALL` includes TRUNCATE, and **RLS does not gate TRUNCATE** — that is
   the one verb where "RLS holds" would be false. It is unreachable only because PostgREST
   exposes no route to it and no function in the schema does dynamic SQL. That is a thin
   reason to be safe, and it is the strongest argument for applying the revokes.

**Impact:** Zero today. The value is that after the revokes, "anon holds nothing on the money
tables" becomes a structural property provable from `information_schema.role_table_grants`,
rather than a conclusion that has to be re-derived by auditing nine policy sets — and the
`ALTER DEFAULT PRIVILEGES ... ON TABLES` line closes the specific trap that produced the
015 critical.

**Confidence:** CONFIRMED (absence of the REVOKEs verified across every migration; the
"not exploitable today" conclusion verified by the view sweep above).

---

## LOW: seven `SECURITY DEFINER` functions pin `search_path = public` without a trailing `pg_temp`

**File:** `20260726230000_bidder_name_from_profile.sql:43`, `20260727020000_bid_rate_limit.sql:49`, `20260727050000_fix_bids_count_rls.sql:42,54`, `20260727070000_jobs_rate_limit.sql:71`, `20260727100000_derived_columns_and_profile_limits.sql:48,158,275`, `20260727130000_bidder_read_scope_and_bounds.sql:116`.

**This is NOT the Supabase linter warning that ground truth #5 covers**, and I want to be
explicit about the distinction so it is not dismissed as a re-flag. Every function in the
schema *does* carry a pinned `search_path`, and `20260728164500` correctly retro-fitted the
two that lacked one — the linter is satisfied and its warnings are indeed false positives.
The difference is the *value*: `SET search_path = public` still leaves `pg_temp` searched
**first** for relation names, because PostgreSQL only stops implicitly front-loading
`pg_temp` when it is listed explicitly. The three credit RPCs get this right —
`set search_path = public, pg_temp` (`20260802120000_generation_credits.sql:89,120,144`) —
and the seven trigger functions do not.

**Reachability, stated honestly: not reachable over the perimeter I am auditing.** Exploiting
it requires `CREATE TEMP TABLE jobs (...)` in the same session to shadow `public.jobs`, and
PostgREST executes no DDL, so an anon-key attacker cannot create the shadowing relation.
It becomes live only if someone is ever given a direct SQL connection at a lower privilege
than `postgres` (an analytics role, a pooled read-only login).

**Impact:** Latent privilege escalation to the `postgres` role — owner of every table in
`public` — inside functions that already write `jobs`, `bids` and `request_log`. Zero today.

**Fix:** One ALTER per function, no body restated (the technique 017 chose, for the reason
017 gives — restating a body risks silently reverting a later definition):
```sql
ALTER FUNCTION public.bids_set_bidder_name()      SET search_path = public, pg_temp;
ALTER FUNCTION public.bids_rate_limit()           SET search_path = public, pg_temp;
ALTER FUNCTION public.increment_bids_count()      SET search_path = public, pg_temp;
ALTER FUNCTION public.decrement_bids_count()      SET search_path = public, pg_temp;
ALTER FUNCTION public.jobs_rate_limit()           SET search_path = public, pg_temp;
ALTER FUNCTION public.maker_profiles_rate_limit() SET search_path = public, pg_temp;
ALTER FUNCTION public.jobs_edit_rate_limit()      SET search_path = public, pg_temp;
ALTER FUNCTION public.jobs_guard_maker_update()   SET search_path = public, pg_temp;
ALTER FUNCTION public.prune_request_log()         SET search_path = public, pg_temp;
```

**Confidence:** CONFIRMED (the deviation). The exploit is unreachable from the anon key —
this is hygiene, and should be triaged as such.

---

## LOW: `prune_request_log()` kept its default `EXECUTE` grant to `anon` and `authenticated`

**File:** `supabase-migration-006a.sql:77-81`; `supabase/migrations/20260803050000_revoke_credit_rpcs_from_api_roles.sql:36`.

**Trace:** 026's `alter default privileges in schema public revoke execute on functions from
anon, authenticated` covers *future* functions only — its own comment says so at `:33-35` —
and 026 then explicitly revokes the three credit RPCs. It does not revoke the one other
non-trigger function in the schema, so this is still callable:
```
POST /rest/v1/rpc/prune_request_log
apikey: <published anon key>
```
I enumerated all eleven functions in `public`. Eight return `trigger`, which PostgREST
excludes from its schema cache, so they are not RPC-addressable at all. The three credit RPCs
are revoked. `prune_request_log()` is the sole remaining exposed RPC.

**Today it is a no-op, not a rate-limit reset**, for two independent reasons I verified rather
than assumed: it is `SECURITY INVOKER` (006a gives it no `DEFINER` clause; 017 altered only
`proconfig`), so its `DELETE` runs as the caller against `request_log`, which has RLS on and
zero policies → zero rows; and even with privilege it deletes only rows older than one day,
never the current minute's slot, so it could not reset a live limiter regardless.

**Impact:** Nil today. It is a primed trap: adding a DELETE policy to `request_log`, or
marking this function `SECURITY DEFINER`, converts a one-line change into "every rate limiter
in the product is resettable with the published anon key."

**Fix:**
```sql
REVOKE EXECUTE ON FUNCTION public.prune_request_log() FROM anon, authenticated, public;
GRANT  EXECUTE ON FUNCTION public.prune_request_log() TO postgres;
```
(The pg_cron job runs as its owner.) The eight trigger functions need no revoke — a `trigger`
return type is not RPC-addressable — but revoking them costs nothing and removes the question
from the next audit.

**Confidence:** CONFIRMED.

---

## 3. WITHDRAWN — v1 HIGH on `jobs.file_url` was a false positive

**The claim was:** `jobs.file_url` is owner-writable and `stripe-webhook` signs it with the
service role, minting a 7-day signed URL to an arbitrary object in `job-files`.

**Verdict: void. I agree with the orchestrator and withdraw it without reservation.**

`supabase/functions/stripe-webhook/index.ts:338-346` confines the path before signing:
```ts
const rawPath = job.file_url ? toStoragePath(job.file_url as string) : null;
const confined = !!rawPath
  && rawPath.startsWith(`${job.owner_id}/`)
  && !rawPath.split("/").includes("..");
const fileUrl = confined ? await signedUrl(supa, rawPath as string) : null;
```
with a 24-line comment at `:324-337` naming this exact attack as the reason the guard exists,
including the reasoning for why a segment test was chosen over a substring match. It landed in
the 2026-07-27 pass.

**I could not construct a surviving value, and I looked for one properly rather than folding:**

- *Changing `owner_id` on an existing job to a victim's uid.* Closed three times over.
  `Auth insert` (007:46) pins `auth.uid() = owner_id` at creation. `Owner update`
  (`supabase-setup.sql:62`) is USING-only, and Postgres reuses the USING expression as the
  WITH CHECK for UPDATE policies, so the NEW row must also satisfy `auth.uid() = owner_id`.
  And `jobs_guard_maker_update` (014 §2:99) raises if `NEW.owner_id IS DISTINCT FROM
  OLD.owner_id` for the owner, and again at `:118` for the maker. The `ON DELETE SET NULL` FK
  can make `owner_id` NULL, but `create-checkout-session/index.ts:115` requires
  `job.owner_id === user.id`, which NULL never satisfies, so such a job is unpayable and the
  webhook never runs for it.
- *A traversal value satisfying both checks.* `<owner>/../<victim>/x` is refused by the
  segment test. Encoding it once — `…/storage/v1/object/public/job-files/<owner>%2F..%2F<victim>/x`
  — makes `toStoragePath` (`:59-63`) `decodeURIComponent` it back to a literal `..` segment,
  which is then refused. Double-encoding (`%252e%252e`) survives the JS checks as the literal
  segment `%2e%2e`, but that is not an escape: `storage.objects.name` is an opaque key column,
  `..` and `%2e%2e` are ordinary characters in it, and no such object exists, so
  `createSignedUrl` returns "Object not found". I am not resurrecting the finding on that
  basis — it is three unverified hops and the guard's own comment already reasons about the
  normalisation question.

**How I missed it, in one line:** I read `stripe-webhook/index.ts` in two ranges — 40-100 for
the `signedUrl()` helper and 160-300 for the payment write — saw the helper take a raw path
and saw `file_url` selected at `:181`, and inferred the call site from those two facts instead
of reading lines 300-360 where the call actually is. I audited the column and the sink but
never opened the line that joins them.

**Calibration note for the rest of this report:** that failure mode was "inferred a call site
instead of reading it." I have since re-verified each surviving finding against the specific
code that would contain its mitigating control — `.remove(` call sites across the client and
all nine edge functions for finding 2; `dashboard.js:414` → `db.js:391` for finding 3;
`db.js:293-306` and its own comment for finding 1; a repo-wide view sweep for finding 4;
PostgREST's trigger-return-type exclusion for finding 6. Findings 5 and 6 are pure
grant/`proconfig` state with no possible code-side mitigation. The reason all six landed at
LOW is that the controls in this codebase are real and mostly live where I did not initially
look.

---

## 4. Checked and clean (so the next pass does not re-derive these)

- **Every table has RLS enabled.** All nine. No table is wide open.
- **`file_url` is safe** — v1 finding withdrawn; the owner can write it but the only
  service-role dereference confines it to the owner's own prefix. The client-side dereference
  (`dashboard.js:414`) goes through the user's own key and is RLS-checked. Do not re-flag.
- **`WITH CHECK` trap — absent by construction.** Three policies have `USING` and no
  `WITH CHECK` (`jobs.Owner update`, `maker_profiles.Own profile FOR ALL`,
  `storage.objects.Owners can update own job files`). PostgreSQL reuses the `USING` expression
  as the `WITH CHECK` for UPDATE/ALL policies when one is omitted, so none permits re-owning a
  row: `owner_id`, `id` and `foldername[1]` are all pinned on the NEW row too.
- **`generation_credits.balance` is not client-writable.** SELECT policy only; UPDATE has no
  policy and is denied. Verified per briefing item 2.
- **`request_log` cannot be inserted into or deleted from by `authenticated`.** RLS enabled,
  zero policies. No rate limit is client-resettable. Verified per briefing item 7.
- **Derived columns are held.** `jobs.created_at`/`bids_count` stamped on INSERT (014 §1) and
  raise on UPDATE for both the owner and maker branches (014 §2); `bids.created_at` stamped in
  `bids_rate_limit` (014 §3). The deliberate decision *not* to blanket-pin `bids_count` (so
  `increment_bids_count` still works under its own JWT) is correct and documented.
- **Cascade review — no cross-user data loss reachable.** `bids.job_id` and
  `job_shipments.job_id` are `ON DELETE CASCADE` to `jobs`, but **`jobs` has no DELETE policy
  for any client role**, and 015 closed the `public_jobs` route that made an unfiltered
  `DELETE /rest/v1/public_jobs` possible. `jobs.owner_id` is `ON DELETE SET NULL`, so an
  account deletion orphans rather than destroys, and a NULL `owner_id` matches no policy.
  `generation_credits`/`credit_ledger`/`video_jobs`/`maker_profiles` cascade from `auth.users`,
  which no client role can delete from. A maker deleting their own `maker_profiles` row
  (permitted by `Own profile FOR ALL`) destroys nothing else — no FK points at it, and
  `bids.bidder_name` is a snapshot by design (008).
- **`public_jobs` is the only view in the schema**, verified by a repo-wide sweep. Its
  `security_invoker = off` write surface is revoked (015) and its projection carries no
  `owner_id`, `file_url`, `paid_at` or `stripe_session_id`.
- **Storage prefix scoping.** All four `job-files` policies pin `foldername[1]` to the
  caller's uid or to `jobs.owner_id`. 007 §1's forged-`jobs`-row bypass is structurally closed
  — a forged job is necessarily owned by the attacker, so it can only match their own folder.
  I re-tested the `jobs.id = 'video-input'` collision against the current policy: it requires
  `owner_id = foldername[1]`, so it only ever resolves to the attacker's own videos.
- **`jobs.accepted_bid_id` has no cross-job constraint** (the owner may PATCH it to a bid on a
  different job), but all three consumers re-scope the bid with
  `.eq("id",bidId).eq("job_id",jobId)` — `create-checkout-session/index.ts:138`,
  `stripe-webhook/index.ts:180`, `notify-bid-accepted/index.ts:117` — and the dashboard
  compares it only within the same job's own row. No reachable effect, so not raised. A
  `FOREIGN KEY (accepted_bid_id, id) REFERENCES bids(id, job_id)` would make it structural if
  someone is applying fixes anyway.
- **`SECURITY DEFINER` argument validation.** Only the three credit RPCs take caller-supplied
  arguments and they are no longer callable by API roles (026). `grant_generation_credits`
  bounds `p_quantity` to 1..100; `refund_generation_credit` refuses to refund a job that never
  consumed. The other eight are trigger functions with no arguments.
- **Observation A — what public `bids` and `maker_profiles` reads actually expose.** Per the
  briefing I propose no change to the `bids` SELECT policy. For the record, an anon key can
  enumerate: from `bids` — `bidder_id` (a raw `auth.users` UUID), `job_id`, `price`, `note`,
  `created_at`; from `maker_profiles` — `id` (the same UUID), `name`, `type`, `materials`,
  `region`, `rate_per_hour`. **No email address, no storage path, no Stripe identifier is
  reachable by anon anywhere.** The UUID exposure was the precondition for the (now fixed)
  `grant_generation_credits(p_user_id, …)` hole of 2026-08-03; worth remembering as a standing
  precondition for any future function that takes a uid argument, rather than fixing here.
- **Observation B — column exposure to the hired maker.** `Accepted maker reads job` returns
  the whole `jobs` row, so the hired maker sees the buyer's `owner_id`, `paid_at` and
  `stripe_session_id` (a `cs_…` id, inert without a Stripe secret key). 024 moved PII to
  `job_shipments` precisely to avoid this class; these three are the remainder. Low value to a
  semi-trusted counterparty, so not raised — but if `jobs` ever grows another sensitive column
  it lands in this maker-readable projection by default.
