# Wave 2 + 3 brief — paste this into a fresh session

Wave 1 (security) is complete and deployed. Waves 2 and 3 are not started.
Everything below is the starting prompt; the context it references is in this directory.

---

Continuing a security + optimization pass on FotosCraft.
Repo: `/Users/benjaminwhite/Documents/Codex/2026-06-12/looking-to-make-this-how-would/outputs/printbridge`
(its own git repo, separate from the parent ML research repo — the parent is NOT in scope).

**Read first, in this order:**
1. `docs/audit-2026-08-08/SUMMARY.md` — what Wave 1 found, fixed, and deliberately deferred.
2. `docs/audit-2026-08-08/BRIEFING.md` — the scoping doc the Wave 1 agents used. Reuse it;
   it front-loads the settled decisions so agents don't re-flag them.
3. The five `wave1-*.md` reports in the same directory, as needed for detail.

**State:** Wave 1 is committed and fully deployed (`6d77f79`, `1ac4206`). Working tree is
clean of audit work. Do not revert anything from those commits.

## What I want done

**Wave 2 — database + client data optimization.**
- Backend: index coverage vs. actual query shapes, RLS policy evaluation cost, N+1 patterns
  in the edge functions, and anything the poller does once per minute per running job.
- Client: over-fetching, request waterfalls, and caching in `site/db.js`, `site/dashboard.js`,
  `site/marketplace.js`.

**Wave 3 — security re-verification of Wave 2's diff only.** Not a fresh audit. Diff against
the Wave 1 reports and confirm no optimization widened an RLS policy, dropped an `.eq()`
ownership filter, or replaced a scoped read with an embed.

## Method

- Use the installed subagents by name: `database-optimizer`, `postgres-pro`, `sql-pro`,
  `performance-engineer`, then `security-auditor` for Wave 3.
- **Audit agents are READ-ONLY. Apply fixes with a single serialized writer.** Parallel
  writers corrupt this repo — that constraint held Wave 1 together and still applies.
- Measure before optimizing. Several "obvious" wins here are load-bearing security controls
  (see below).

## The trap that will bite Wave 2 specifically

**The biggest apparent win in this codebase is a security regression.**

`site/db.js:171-274` deliberately performs three separate scoped reads instead of one
PostgREST embed. It looks like a textbook N+1 and a performance agent will "fix" it.

It is not a bug. An embed there reads the base `jobs` table through the *bidder's* row-level
grant, and RLS has **no column dimension** — so the embed returned `owner_id`, `paid_at`,
`stripe_session_id` and `accepted_maker_id` to anyone who had placed a single bid. That was a
real CRITICAL (migration 016). The code carries comments explaining exactly this.

**Put this in the Wave 2 agent prompts directly. Do not leave it for Wave 3 to catch.**

Related standing rule from earlier passes: *the column list IS the security boundary* — it
has bitten three times (anon reads in 006a, client writes in 014, bidder reads in 016).

## Other traps

- Editing `app.js` / `db.js` / `dashboard.js` / `styles.css` / `figure-sheet.css` requires
  bumping `?v=N` in **all 11 HTML files**, or it is a silent no-op for returning visitors.
- `site/` is the Cloudflare Pages deploy root — anything placed there is **published**.
  Put documents in `docs/`.
- Migrations are cumulative; judge the **final** state. A policy created in 004 and replaced
  in 019 must be judged on 019.
- Many controls live in edge functions, not SQL. Open the code that would hold a control
  before reporting it missing — this produced Wave 1's only false positive.
- Deno is not installed: `node --experimental-strip-types --check <file>`.
- `supabase db push` / `secrets set` / `secrets unset` are hard-blocked by the auto-mode
  classifier and do not clear on retry. Ask the user to run them.
- `stripe-webhook`, `notify-bid-placed`, `video-job-poller` deploy with `--no-verify-jwt`.

## Two Wave 1 items still open (not Wave 2 work, but don't let them get lost)

1. `charge.refunded`, `charge.dispute.created`, `checkout.session.async_payment_succeeded`
   are not subscribed on Stripe endpoint `we_1Tz3QPJyxvg6iKfnuW8EbFCr`. Deployed clawback
   code, undelivered events — silent no-op.
2. The poller's new failure path (boolean `refundCredit`, reworded emails) has not been
   observed end-to-end; it only runs when a job fails or is quality-rejected.
