# FotosCraft — Audit Briefing (read this fully before you start)

## Repo
`/Users/benjaminwhite/Documents/Codex/2026-06-12/looking-to-make-this-how-would/outputs/printbridge`

All paths below are relative to that directory. **This is the ONLY directory in scope.**
The parent directory is an unrelated ML/reconstruction research repo — ignore it.

## What the product is
FotosCraft: a 3D-print commissioning marketplace.
A buyer uploads a **video**, a GPU worker reconstructs it into a printable **STL**, then
makers **bid** to print it, buyer pays via **Stripe**, maker ships.

Stack — deliberately boring:
- **Frontend:** static site, vanilla JS, no framework, no build step. Everything in `site/`.
  `site/` is the deploy root on **Cloudflare Pages**. Anything in `site/` is PUBLIC.
- **Backend:** Supabase (Postgres + RLS + Auth + Storage) and Deno **Edge Functions**
  in `supabase/functions/*/index.ts`.
- **GPU:** reconstruction runs on **Modal** behind a worker reached through an ngrok
  tunnel. The browser NEVER talks to it — only `video-worker-proxy` does, holding
  `X-Worker-Key` server-side.

## Cost model — this is the crux of the whole audit
**One reconstruction run is ~37 minutes of Modal GPU time and ~$1.20 of real money,
and it is unrecoverable once spent.** A credit sells for $8.

There is no way to claw back compute. So every path that can cause a run to start is a
path that can spend the owner's money. Treat "an authenticated user can trigger N runs
for free" as a **critical** finding, not a nitpick. Same for "an unauthenticated user
can trigger 1 run."

Existing defences you must evaluate rather than assume (all in
`supabase/functions/video-worker-proxy/index.ts`):
1. Supabase JWT required — no anonymous access.
2. `underRateLimit()` — 1 call/user/action/minute via a PK collision on `request_log`.
   **Fails OPEN** by design.
3. `underDailyCap()` — platform-wide 200 runs/24h. **Fails CLOSED** by design.
4. `consume_generation_credit()` — atomic debit before the worker call, guarded by a
   `balance >= 0` CHECK; refunded if the run never starts.
5. `WORKER_FILES` allowlist on the `file` action — blocks path traversal.

Ask hard questions of these. Examples of the *kind* of thing that matters: can the
per-user limiter be evaded with concurrent requests inside the same minute (it inserts
then checks — is that actually atomic under load)? Does the daily cap counting
`video_jobs` rows undercount runs that started but failed to insert (the ORPHANED RUN
branch)? Can `upload` be used to fill the worker's disk without ever calling `start`?
Is there any route to `start` that bypasses the proxy?

## Ground truth — DO NOT re-flag these. They are settled decisions.
Flagging any of these marks your report as low quality.

1. **`site/config.js` is committed on purpose** and contains the Supabase **anon** key
   and the Stripe **publishable** key. Both are designed to ship to every browser. RLS
   and Stripe key scoping are what constrain them. This is correct. (A `service_role`
   key or `sk_` key appearing there WOULD be critical — check, but the current two are fine.)
2. **Stripe is in test mode on purpose.** Pre-launch. Going live is a deliberate
   remaining step, not a vulnerability.
3. **The Stripe webhook IS registered and signature-verified.** Several stale docs claim
   otherwise. Do not repeat that claim.
4. **Public read on `bids` is intentional and load-bearing.** Open bidding is the
   product's pricing edge. Never propose tightening the bids SELECT policy.
5. **Supabase linter warnings about trigger functions / `search_path` are false
   positives here** — `20260728164500_pin_function_search_path.sql` already pins them.
6. **`glb_path` is a retained column for old rows.** The GLB was deliberately removed
   from the pipeline on 2026-08-04. `#glb-viewer` on create.html is NOT dead code — it
   previews user-uploaded GLBs in Model mode.
7. **Assets are cache-busted with `?v=N` across 11 HTML files.** Not a bug.

## Constraints on you
- **READ-ONLY. Do not edit, write, or create any file inside the repo.** Do not run
  `git` commands that mutate anything. Do not run migrations. Do not deploy.
  You are producing a report; a separate serialized pass applies fixes.
- **You cannot reach the live database.** The Supabase SQL editor is unreachable from
  this environment. Audit statically from the migration files. Do not propose a
  verification step that requires running SQL against prod.
- **Do not use the network.** No fetching, no probing live endpoints.

## Migration reading order
`supabase/migrations/` is the source of truth and is **cumulative** — a later migration
frequently supersedes an earlier one. Read them in filename order and reason about the
FINAL state. Reporting a policy that migration 004 created but migration 019 replaced is
a false positive. There are also loose `supabase-migration-00N.sql` files in the repo
root that predate the `supabase/migrations/` directory — treat the directory as canonical.

## Useful existing artifacts
- `verify-security.sh` — an existing 36-check script. Read it to see what is already covered.
- `security-report.md` — findings from a previous audit round.
- `../../memory-security.md` — project security history (note: two levels up, outside the repo).
- `docs/` — handoff notes and E2E verification records.

## Output — this is a strict requirement
Write your findings to the exact path given in your task prompt. Nothing else.
Use this format, ordered most severe first:

```
## <SEVERITY>: <one-line claim>
**File:** path/to/file.ts:LINE
**Attack:** Concrete steps. Who the attacker is, what they send, what they get.
           If you cannot write a concrete exploit path, it is not a finding — cut it.
**Impact:** What it costs (money / data exposed / accounts affected).
**Fix:** The specific change. Show the code or SQL.
**Confidence:** CONFIRMED (I traced it in the code) | PLAUSIBLE (needs runtime proof)
```

Severities: CRITICAL / HIGH / MEDIUM / LOW.

## Quality bar — read this twice
This codebase has already survived **eight** security passes. The obvious things are
done. A report full of "consider adding rate limiting" or "ensure inputs are validated"
is worthless and will be rejected.

**A finding requires a concrete exploit path you traced through actual code.** Cite
file and line. If you find nothing at a severity level, write "None found" — that is a
perfectly good and expected answer, and far more useful than padding.

I would rather have **two real findings** than twenty speculative ones. Depth over breadth.
Spend your effort tracing the money-spending paths and the auth boundaries end to end.
