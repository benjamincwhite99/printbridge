// FotosCraft — Supabase Edge Function: release a commission's escrow to the maker
// Deploy: supabase functions deploy release-payout --no-verify-jwt
//
//   The flag is REQUIRED, and for a different reason than usual: this function
//   serves TWO callers. The buyer's browser presents a Supabase JWT, and pg_cron
//   presents a shared secret with no JWT at all (the auto-release sweep below).
//   With JWT verification on at the platform edge, every cron call is rejected
//   before this file runs and the sweep silently never happens — the exact
//   failure mode that left stripe-webhook dead for four days on 2026-08-03.
//   Both paths are authenticated INSIDE this file; see `authorize` below.
//
// Secrets: STRIPE_SECRET_KEY, SUPABASE_SERVICE_ROLE_KEY, POLLER_SECRET
//
// WHY THIS FUNCTION EXISTS AT ALL. Before escrow, "confirm delivery & close job"
// was a direct browser PATCH of `jobs.status` (site/db.js updateJobStatus). Under
// separate charges + transfers, `complete` is the event that moves money, and a
// status any client can write is not an authorisation to pay someone. Migration
// 035 therefore forbids every authenticated role from writing status='complete';
// only a connection with no auth.uid() — service_role, i.e. this file — can.
//
// THE MAKER RECEIVES THE FULL QUOTED PRICE. The 8% platform fee was charged to
// the BUYER as its own line item at checkout (create-checkout-session), not
// deducted here. That is what site/terms.html promises makers, so the transfer
// amount is bids.price and nothing else. If that ever changes, the terms copy
// changes in the same commit.
//
// `source_transaction` IS LOAD-BEARING. Without it a transfer draws on the
// platform's AVAILABLE balance, which for a card charge is still settling —
// releases would fail with `balance_insufficient` for days and look like a bug
// in this code. Pointing the transfer at the charge that funded it makes Stripe
// take the money from that charge's own funds.

import Stripe from "npm:stripe@16";
import { createClient } from "npm:@supabase/supabase-js@2";
import { DEFAULT_ORIGIN, originFor, withCors } from "../_shared/cors.ts";

const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY") ?? "", {
  // @ts-ignore — Stripe types lag behind Deno fetch
  httpClient: Stripe.createFetchHttpClient(),
});

const CORS = {
  "Access-Control-Allow-Origin": DEFAULT_ORIGIN,
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });
}

// Constant-time compare of the cron secret. Same shape as video-job-poller's:
// digest both sides and compare the digests, so the comparison is over
// fixed-length data and cannot leak the secret's length or a matching prefix.
async function secretMatches(presented: string, expected: string): Promise<boolean> {
  if (!expected) return false;              // fail closed on unset config
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(presented)),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ]);
  const x = new Uint8Array(a), y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

type Job = {
  id: string;
  owner_id: string;
  accepted_maker_id: string | null;
  accepted_bid_id: string | null;
  status: string;
  paid_at: string | null;
  stripe_session_id: string | null;
  payout_status: string | null;
};

// The one place a job actually gets paid out. Everything above is about
// deciding whether to call it; this is what moves money, and it is written to
// be safe to call twice.
// deno-lint-ignore no-explicit-any
async function releaseOne(supa: any, job: Job): Promise<{ ok: boolean; reason: string }> {
  // ── 1. Claim the row ─────────────────────────────────────────────────
  // 'held' -> 'releasing', conditional on it still being 'held'. Exactly one
  // caller can win this, so the buyer clicking confirm at the same moment the
  // sweep fires cannot produce two transfers. A claim that returns no rows is
  // not an error — it means someone else has it, or it is already done.
  const { data: claimed, error: claimErr } = await supa
    .from("jobs")
    .update({ payout_status: "releasing", updated_at: new Date().toISOString() })
    .eq("id", job.id)
    .eq("payout_status", "held")
    .select("id");

  if (claimErr) {
    console.error(`[release-payout] claim failed job=${job.id}: ${claimErr.message}`);
    return { ok: false, reason: "claim_failed" };
  }
  if (!claimed?.length) return { ok: false, reason: "not_claimable" };

  try {
    // ── 2. What to send, and to whom ───────────────────────────────────
    const [{ data: bid }, { data: acct }] = await Promise.all([
      supa.from("bids").select("price").eq("id", job.accepted_bid_id).maybeSingle(),
      supa.from("maker_payout_accounts").select("stripe_account_id, payouts_enabled")
          .eq("user_id", job.accepted_maker_id).maybeSingle(),
    ]);

    if (!bid?.price) throw new Error(`accepted bid ${job.accepted_bid_id} has no price`);
    if (!acct?.stripe_account_id) throw new Error(`maker ${job.accepted_maker_id} has no connected account`);
    if (!acct.payouts_enabled) throw new Error(`maker ${job.accepted_maker_id} payouts not enabled`);

    // ── 3. The charge that funded this ─────────────────────────────────
    // See the header on why source_transaction is not optional.
    if (!job.stripe_session_id) throw new Error("job has no checkout session to transfer from");
    const session = await stripe.checkout.sessions.retrieve(job.stripe_session_id, {
      expand: ["payment_intent"],
    });
    const pi = session.payment_intent;
    const chargeId = typeof pi === "string" ? null : (pi?.latest_charge as string | null) ?? null;
    if (!chargeId) throw new Error(`no charge on session ${job.stripe_session_id}`);

    // ── 4. The transfer ────────────────────────────────────────────────
    // The idempotency key is derived from the job, not from the attempt, so a
    // retry after a dropped response returns the SAME transfer instead of
    // paying the maker twice. This is the brace to the claim's belt: the claim
    // cannot see Stripe, and this cannot see the database.
    const transfer = await stripe.transfers.create(
      {
        amount: Math.round(Number(bid.price) * 100),
        currency: "usd",
        destination: acct.stripe_account_id,
        source_transaction: chargeId,
        transfer_group: job.id,
        metadata: { fc_job_id: job.id, fc_maker_id: job.accepted_maker_id ?? "" },
      },
      { idempotencyKey: `fc-payout-${job.id}` }
    );

    // ── 5. Record it, and close the commission ─────────────────────────
    // status='complete' is written here and nowhere else (migration 035).
    const { error: doneErr } = await supa
      .from("jobs")
      .update({
        payout_status: "released",
        payout_id: transfer.id,
        payout_released_at: new Date().toISOString(),
        status: "complete",
        updated_at: new Date().toISOString(),
      })
      .eq("id", job.id);

    if (doneErr) {
      // The money HAS moved. Losing this write does not lose the transfer —
      // the idempotency key means a retry re-reads the same one — but it must
      // be screamed about, because until it is fixed the job looks unpaid.
      console.error(
        `[release-payout] TRANSFER ${transfer.id} SENT BUT NOT RECORDED job=${job.id}: ` +
        `${doneErr.message} — the maker has been paid; this row still says 'releasing'`
      );
      return { ok: false, reason: "recorded_failed" };
    }

    console.log(`[release-payout] released job=${job.id} transfer=${transfer.id} amount=${bid.price}`);
    return { ok: true, reason: "released" };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    // Park it in 'failed' rather than back in 'held'. 'held' would let the
    // sweep retry it every hour forever against a maker whose KYC is stuck,
    // burning Stripe calls and logging the same failure indefinitely; 'failed'
    // is indexed for exactly this (migration 034) and asks for a human.
    await supa
      .from("jobs")
      .update({ payout_status: "failed", updated_at: new Date().toISOString() })
      .eq("id", job.id)
      .eq("payout_status", "releasing");
    console.error(`[release-payout] FAILED job=${job.id}: ${msg}`);
    return { ok: false, reason: "stripe_failed" };
  }
}

const handler = async (req: Request): Promise<Response> => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  if (req.method !== "POST") {
    return new Response("Method not allowed", { status: 405, headers: CORS });
  }

  const supa = createClient(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? ""
  );

  const url = new URL(req.url);

  // ── The cron sweep ───────────────────────────────────────────────────
  // Secret-gated, no user context. Pays out every job whose auto-release
  // window has passed. That window is 14 days and is set by the DATABASE
  // (jobs_start_release_clock, migration 035) when the maker marks the job
  // shipped or delivered — not here. Escrow without it is a trap for the
  // maker: "the buyer never clicks confirm" is the default outcome of a
  // finished job, not the rare one.
  //
  // `limit(50)` is deliberate. A sweep that tries to pay every overdue job in
  // one invocation is the one that hits the platform's wall-clock timeout
  // halfway through, and the half it did not reach is invisible. Little and
  // often; the next run picks up the rest.
  if (url.searchParams.get("action") === "sweep") {
    const presented = req.headers.get("x-release-secret") ?? "";
    if (!(await secretMatches(presented, Deno.env.get("POLLER_SECRET") ?? ""))) {
      return json(401, { error: "Unauthorized" });
    }
    const { data: due, error } = await supa
      .from("jobs")
      .select("id, owner_id, accepted_maker_id, accepted_bid_id, status, paid_at, stripe_session_id, payout_status")
      .eq("payout_status", "held")
      .lte("auto_release_at", new Date().toISOString())
      .limit(50);

    if (error) {
      console.error(`[release-payout] sweep query failed: ${error.message}`);
      return json(500, { error: "sweep failed" });
    }

    let released = 0;
    for (const job of (due ?? []) as Job[]) {
      const r = await releaseOne(supa, job);
      if (r.ok) released++;
    }
    console.log(`[release-payout] sweep: ${due?.length ?? 0} due, ${released} released`);
    return json(200, { due: due?.length ?? 0, released });
  }

  // ── The buyer confirming delivery ────────────────────────────────────
  const token = req.headers.get("authorization")?.replace("Bearer ", "").trim();
  if (!token) return json(401, { error: "Unauthorized" });

  const { data: { user }, error: authErr } = await supa.auth.getUser(token);
  if (authErr || !user) return json(401, { error: "Unauthorized" });

  const body = await req.json().catch(() => ({}));
  const jobId = typeof body?.jobId === "string" ? body.jobId : "";
  if (!jobId) return json(400, { error: "jobId is required" });

  const { data: job, error: jobErr } = await supa
    .from("jobs")
    .select("id, owner_id, accepted_maker_id, accepted_bid_id, status, paid_at, stripe_session_id, payout_status")
    .eq("id", jobId)
    .maybeSingle();

  if (jobErr) {
    console.error(`[release-payout] job lookup failed job=${jobId}: ${jobErr.message}`);
    return json(500, { error: "Could not close the commission" });
  }

  // One 403 for every authorisation failure — not yours, not paid, not
  // delivered. Distinguishing them tells a prober which job ids exist and what
  // state they are in. Same posture as mark-shipped.
  const releasable = job
    && job.owner_id === user.id
    && !!job.paid_at
    && ["shipped", "delivered"].includes(job.status);
  if (!releasable) return json(403, { error: "This commission can't be closed yet" });

  const result = await releaseOne(supa, job as Job);
  if (result.ok) return json(200, { ok: true });

  // Already released, or another caller holds the claim. The buyer's intent is
  // satisfied either way, so this is a success from where they are standing.
  if (result.reason === "not_claimable") {
    const settled = ["released", "releasing"].includes(job?.payout_status ?? "");
    if (settled) return json(200, { ok: true, note: "already closing" });
    // payout_status was never 'held' — this job was never actually paid for.
    return json(403, { error: "This commission can't be closed yet" });
  }
  return json(500, { error: "Could not close the commission" });
};

Deno.serve((req: Request) => handler(req).then((res) => withCors(res, req)));
