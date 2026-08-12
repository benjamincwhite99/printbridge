# Wave 2 briefing — database + client data optimization

Read `docs/audit-2026-08-08/BRIEFING.md` first for the product, stack, and the list of
settled decisions you must not re-flag. This file adds what is specific to Wave 2.

Wave 1 (security) is complete and deployed at `e6b7183`. Wave 2 is a **performance and
data-access** pass, not a second security pass. Wave 3 will re-audit whatever Wave 2 changes.

---

## THE HARD CONSTRAINT — read this before you look at any code

**`site/db.js:171-274` performs three separate scoped reads instead of one PostgREST embed,
and that is deliberate. It is a security control. Do not report it as an N+1.**

`getBidsByBidder()` used to be `bids.select("*, jobs!bids_job_id_fkey(...)")`. That embed
reads the base `jobs` table through the *bidder's* row-level grant. **Postgres RLS gates
ROWS, not COLUMNS** — so the embed returned the entire `jobs` row (`owner_id`, `paid_at`,
`stripe_session_id`, `accepted_maker_id`) to anyone who had placed a single bid, regardless
of which columns the client named. Naming columns client-side is a request, not a
restriction; a caller can always ask for `*` by hand. That was a CRITICAL, closed by
migration 016, which dropped the policy the embed relied on.

The three reads that replaced it are each scoped to a boundary the database enforces:
- `public_jobs` — a fixed projection with no `file_url` and no ids (migration 006a).
- `jobs.select("id, file_url")` — only the owner's or hired maker's policy can match; a
  plain bidder gets zero rows, and **an empty result is success, not an error**.
- `job_shipments` — same shape, migration 024's "Hired maker reads shipment" policy.

`getShipments()` (`db.js:182`) exists for the same reason and is subject to the same rule.

**The standing rule this comes from: the column list IS the security boundary.** It has
bitten three times — anon reads (006a), client writes (014), bidder reads (016).

So: **any proposal that replaces a scoped read with an embed, widens an RLS policy, removes
an `.eq()` / `.in()` ownership filter, or "consolidates" these queries into one round trip
is out of scope and will be rejected.** You may propose making the three reads *cheaper*
(indexes, fewer columns, caching, avoiding the call when the result cannot matter) — you may
not propose making them into fewer reads.

If you believe you have found a way to get one round trip that is genuinely
column-safe (e.g. a new `SECURITY INVOKER` view or an RPC with a fixed projection), say so
explicitly, name the exact projection, and mark it as requiring Wave 3 sign-off. Do not
present it as a simple refactor.

---

## What Wave 2 actually wants

### Backend
1. **Index coverage vs. real query shapes.** Derive the query shapes from the call sites —
   `site/*.js` and `supabase/functions/*/index.ts` — not from imagination. Note especially:
   all `CREATE INDEX` DDL in this repo lives in the **loose root** `supabase-migration-00N.sql`
   files (003, 005, 006a) plus one unique index in `supabase/migrations/20260727020000`.
   Tables added later — `generation_credits`, `job_shipments`, `credit_refunds`/clawback
   tables, anything in `20260808*` — should be checked for whether their access paths are
   covered at all. Also check whether an index is *usable* by the query as written
   (sort direction, leading column, partial predicate, `contains()` on an array column
   needing GIN, etc.).
2. **RLS policy evaluation cost.** Policies that call `auth.uid()` unwrapped re-evaluate
   per row; `(select auth.uid())` is evaluated once. Policies containing correlated
   subqueries against `jobs` or `bids` run per row. Judge the **final** state of each policy
   — migrations are cumulative and later ones supersede earlier ones. Quantify: which policy
   on which table, what it costs at what row count, and what the rewrite is. A rewrite must
   be **provably logically identical** — if it changes which rows match, it is not a
   performance fix.
3. **N+1 and redundant work in the edge functions.** Loops issuing one query per iteration,
   repeated identical reads within one invocation, reads whose result is discarded, writes
   that could be one statement.
4. **The poller.** `supabase/functions/video-job-poller/index.ts` runs on a cron and does
   work per running job per minute. A reconstruction takes ~37 minutes, so every per-job
   per-minute cost is paid ~37 times per run. Look at what it fetches, what it re-fetches,
   and whether any of it could be conditional.

### Client
`site/db.js`, `site/dashboard.js`, `site/marketplace.js`:
- over-fetching (`select("*")` where the renderer reads four fields; rows fetched then
  filtered in JS that could be filtered server-side without weakening a scope)
- request waterfalls (sequential awaits with no data dependency that could be `Promise.all`)
- caching / duplicate requests (the same read issued twice on one page load, re-reads on
  every render, polling intervals)
- payload size (the `job-files` bucket holds ~95 MiB STLs; anything that moves bytes through
  the browser unnecessarily matters far more than a query plan)

## Measure before optimizing
State the **actual** scale each finding operates at. This is a pre-launch marketplace: the
tables are small. A sequential scan on 40 rows is not a finding. A missing index that will
matter at 100k rows is a finding only if you say so honestly and rank it accordingly. Prefer
findings where you can name the concrete cost — a round trip on the critical render path, a
95 MiB transfer, a per-minute cron query multiplied by 37.

## Other traps
- `site/` is the Cloudflare Pages deploy root. Anything in `site/` is **published**. You are
  read-only, so this only matters for what you propose.
- Editing `app.js` / `db.js` / `dashboard.js` / `styles.css` / `figure-sheet.css` requires
  bumping `?v=N` in **all 11 HTML files** or returning visitors get the cached copy. Factor
  that cost into whether a micro-optimization to those files is worth proposing.
- **Many controls live in the edge functions, not in SQL.** Open the code that would hold a
  control before claiming it is missing. This produced Wave 1's only false positive: an agent
  reported a signed-URL flaw that `stripe-webhook:338-346` already blocks, and its own
  diagnosis was *"I audited the column and the sink but never opened the line joining them."*
- Public read on `bids` is intentional and load-bearing — open bidding is the product's
  pricing edge. Never propose narrowing it.
- `underRateLimit()` fails OPEN and `underDailyCap()` fails CLOSED **by design**. Do not
  "optimize" either failure mode.
- Deno is not installed. Syntax-check with `node --experimental-strip-types --check <file>`.
- You cannot reach the live database and must not use the network. No `EXPLAIN` against prod;
  reason from the migration files and the call sites. Do not propose a verification step that
  requires running SQL against production.

## Constraints on you
**READ-ONLY.** Do not edit, write, or create any file inside the repo except the single
report file named in your task prompt. No `git` mutations, no migrations, no deploys, no
network. A separate serialized writer applies fixes.

## Output format
Write only to the exact path in your task prompt. Order most severe first.

```
## <SEVERITY>: <one-line claim>
**File:** path:LINE
**Cost:** What it actually costs, at what scale, and how you derived that. Name the row
          count or round-trip count. "Could be slow" is not a cost.
**Fix:** The specific change — show the code or SQL.
**Security check:** Does this touch an RLS policy, a column list, an ownership filter, or a
          scoped read? If yes, state exactly why the change cannot widen access. If no,
          say "no data-access change".
**Confidence:** CONFIRMED (traced in code) | PLAUSIBLE (needs runtime measurement)
```

Severities: CRITICAL / HIGH / MEDIUM / LOW.

## Quality bar
Nine security passes and one performance pass have already run over this repo. Generic
advice ("add caching", "consider pagination", "use indexes") is worthless and will be
rejected. **Two real findings beat twenty speculative ones.** "None found" at a severity
level is a good and expected answer.
