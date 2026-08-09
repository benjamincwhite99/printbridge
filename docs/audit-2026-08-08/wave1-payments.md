# Wave 1 — Payment Integrity Audit (FotosCraft)

Scope: `stripe-webhook`, `create-credit-checkout`, `create-checkout-session`,
`20260802120000_generation_credits.sql`, `site/pricing.js` + checkout call sites.
Read-only. Nothing in the repo was modified.

**Findings: 2 HIGH, 2 MEDIUM, 2 LOW. No CRITICAL.**

The price-tampering, metadata-binding, signature-verification and grant-idempotency
questions all come back clean — see "Verified good" at the bottom for the traces. The
real exposure is on the *outbound* side of the money: nothing in this system can take
value back once it has been handed out.

---

## HIGH: A customer can spend credits on GPU time and then charge back — no refund or dispute event is handled anywhere, and the ledger cannot even express a clawback

**File:** `supabase/functions/stripe-webhook/index.ts:109` (and the registration comment at `:20`)
**Attack:**
1. Attacker signs up, buys the ten-pack via `create-credit-checkout` (`pack: "ten"`,
   $60.00, `PACKS.ten` at `create-credit-checkout/index.ts:35`).
2. Webhook grants 10 credits (`stripe-webhook/index.ts:150`).
3. Attacker spends all 10 through `video-worker-proxy` → 10 reconstructions. Each is
   ~37 min of Modal A100 time and ~$1.20 of unrecoverable spend. They download all 10
   STLs from Storage.
4. Attacker files a card dispute (or simply asks for a refund). Stripe reverses the $60
   and adds the $15 dispute fee.
5. `stripe-webhook` returns 200 for every event that is not
   `checkout.session.completed` (`:109`), so `charge.refunded`, `charge.dispute.created`
   and `charge.dispute.closed` are no-ops. The endpoint is registered for
   `checkout.session.completed` only (`:20`), so those events are not even delivered.
   `generation_credits.balance` is untouched; any unspent credits also survive.
6. Repeat with a fresh account and card. Nothing in `credit_ledger` or
   `generation_credits` is per-card or per-identity, so there is no velocity signal.

Manual remediation is blocked too: `credit_ledger.reason` is
`check (reason in ('purchase','consume','refund_failed_run','grant'))`
(`20260802120000_generation_credits.sql:48-49`) — there is no reason value that means
"revoked/charged back", so an operator cannot even record a clawback without shipping a
migration. And `grant_generation_credits` only ever adds; no function subtracts outside
`consume_generation_credit`.

**Impact:** ~$87 of owner loss per cycle ($60 reversed + $15 dispute fee + $12 of
already-burnt Modal compute), plus the attacker keeps 10 printable STLs. Repeatable per
card. At scale it also raises the account's dispute rate, which is what gets a Stripe
account put in review.

**Fix:** Subscribe the endpoint to `charge.refunded`, `charge.dispute.created` and
`charge.dispute.closed`, and add a clawback path. Migration:

```sql
alter table credit_ledger drop constraint credit_ledger_reason_check;
alter table credit_ledger add constraint credit_ledger_reason_check
  check (reason in ('purchase','consume','refund_failed_run','grant','revoke'));

-- Balance may not go negative (existing CHECK), so clamp rather than raise.
create or replace function revoke_generation_credits(
  p_stripe_session_id text, p_reason text default 'revoke'
) returns int
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_user uuid; v_qty int; v_take int; v_balance int;
begin
  select user_id, delta into v_user, v_qty
    from credit_ledger
   where stripe_session_id = p_stripe_session_id and reason = 'purchase';
  if v_user is null then return null; end if;

  -- idempotent: one revoke per session
  begin
    insert into credit_ledger (user_id, delta, reason, stripe_session_id)
    values (v_user, -v_qty, p_reason, p_stripe_session_id || ':revoke');
  exception when unique_violation then
    select balance into v_balance from generation_credits where user_id = v_user;
    return coalesce(v_balance, 0);
  end;

  update generation_credits
     set balance = greatest(0, balance - v_qty), updated_at = now()
   where user_id = v_user
  returning balance into v_balance;
  return v_balance;
end;
$$;
revoke execute on function revoke_generation_credits(text, text) from anon, authenticated, public;
grant  execute on function revoke_generation_credits(text, text) to service_role;
```

and in the webhook, before the `checkout.session.completed` gate:

```ts
if (event.type === "charge.refunded" || event.type === "charge.dispute.created") {
  const charge = event.data.object as Stripe.Charge & { payment_intent?: string };
  const pi = typeof charge.payment_intent === "string" ? charge.payment_intent : null;
  if (pi) {
    const sessions = await stripe.checkout.sessions.list({ payment_intent: pi, limit: 1 });
    const sid = sessions.data[0]?.id;
    if (sid) {
      const { error } = await supa.rpc("revoke_generation_credits",
        { p_stripe_session_id: sid, p_reason: "revoke" });
      if (error) { console.error("[stripe-webhook] revoke failed", sid, error.message);
                   return new Response("DB error", { status: 500 }); }
    }
  }
  return new Response("ok", { status: 200 });
}
```
(`supa` must be constructed above this block; today it is created at `:127`.)

Note the unique index `uq_credit_ledger_purchase` is `on credit_ledger(stripe_session_id)
where reason = 'purchase'`, so the `:revoke` suffix above is belt-and-braces — a separate
partial unique index on `reason = 'revoke'` is the tidier form.

**Confidence:** CONFIRMED — traced in code; the absence of any non-`checkout.session.completed`
branch is a two-line read at `:109`.

---

## HIGH: The credit grant does not check `event.livemode`, so a payment made with a Stripe test card mints credits that spend real production GPU money

I am explicitly **not** re-flagging "Stripe is in test mode" — that is a settled,
deliberate pre-launch decision per the briefing. The finding is the *coupling*: the
credit grant path has no mode gate of its own, so the value it hands out (real Modal
compute, on the live production project) is decoupled from whether real money moved.

**File:** `supabase/functions/stripe-webhook/index.ts:144-166`
**Attack:** The live site `site/create.html:87` renders a "Buy model credits" button that
calls `buyCredits()` (`site/app.js:609`). Any signed-up user reaches the Stripe Checkout
page created by `create-credit-checkout`. While the registered endpoint and
`STRIPE_SECRET_KEY` are the test-mode pair, paying with `4242 4242 4242 4242` produces a
real `checkout.session.completed` with `payment_status: "paid"`, and lines 144-166 grant
10 credits against the production Supabase project — the same balance
`video-worker-proxy` debits before calling the real Modal worker. Ten free
reconstructions, ~$12 of unrecoverable compute, $0 paid. Nothing between the checkout and
the grant inspects `session.livemode` or `event.livemode`.

**Impact:** Unbounded free GPU spend for anyone who finds the button, bounded only by
`underDailyCap()`'s platform-wide 200 runs/24h ≈ $240/day. Also survives the go-live
switch as a latent hazard: if a test-mode endpoint is ever left registered alongside the
live one, the same path reopens silently.

**Impact if the button is not in fact reachable on production, or the registered endpoint
is live-mode:** none today — but the mode gate is still missing and the go-live checklist
has no code-level enforcement of it.

**Fix:** Make the grant refuse test-mode events unless explicitly opted in, so going live
is not the only thing standing between a test card and real compute:

```ts
const ALLOW_TEST_GRANTS = Deno.env.get("CREDITS_ALLOW_TEST_MODE") === "1";
if (metadata.kind === "credits") {
  if (!event.livemode && !ALLOW_TEST_GRANTS) {
    console.warn(`[stripe-webhook] ignoring test-mode credit grant session=${session.id}`);
    return new Response("ok", { status: 200 });   // 200: do not make Stripe retry
  }
  ...
}
```
Set `CREDITS_ALLOW_TEST_MODE=1` only while deliberately testing, and remove it at launch.
Same guard belongs on the commission path at `:253` if a test-mode session must never
mark a job paid.

**Confidence:** CONFIRMED for the missing `livemode` check (traced at `:144-166`);
PLAUSIBLE for live exploitability, which depends on which endpoint is currently
registered — and I cannot reach Stripe or the DB to confirm that from here.

---

## MEDIUM: Two checkout sessions can be opened on one unpaid job; both charge, the second payment is silently kept and refunded by hand

**File:** `supabase/functions/create-checkout-session/index.ts:124` and
`supabase/functions/stripe-webhook/index.ts:286-293`
**Attack:** The buyer (no attacker needed — this is the ordinary abandoned-checkout
retry) opens the accept modal, gets session A, leaves the tab. `underRateLimit` allows
one call per user per minute (`:43-52`), so 60 seconds later they retry and get session
B. The `job.paid_at` guard at `:124` cannot fire: `paid_at` is null until a webhook lands.
They then complete both sessions.

The first webhook writes `paid_at`, hires the maker, emails. The second matches zero rows
on `.is("paid_at", null)` (`stripe-webhook:264`), takes the DUPLICATE PAYMENT branch, logs
`REFUND REQUIRED`, and returns 200. The money stays in the Stripe balance with no
automated reversal — the comment at `:284-285` states this outright.

**Impact:** Buyer charged twice for one commission; recovery depends on a human reading
an edge-function log line. Realistically ends as a dispute, which costs the $15 dispute
fee on top of the refund and pushes the dispute rate up. Amount is the full bid price,
unbounded above (`bids_price_positive CHECK (price >= 1)` has no ceiling —
`20260727020000_bid_rate_limit.sql:85`).

**Fix:** Claim the checkout on the job row rather than only checking `paid_at`. The
service role bypasses `jobs_guard_maker_update` (`auth.uid() IS NULL` →
`RETURN NEW`, `20260727100000:93`), so it can write `stripe_session_id` at creation time:

```ts
// after the paid_at check, before creating the session
const { data: existing } = await supa
  .from("jobs").select("stripe_session_id").eq("id", jobId).single();
if (existing?.stripe_session_id) {
  const prior = await stripe.checkout.sessions.retrieve(existing.stripe_session_id);
  if (prior.status === "open") {
    return new Response(JSON.stringify({ url: prior.url }), {
      headers: { ...CORS, "Content-Type": "application/json" } });
  }
}
// ...create session...
await supa.from("jobs").update({ stripe_session_id: session.id }).eq("id", jobId);
```
The webhook already overwrites `stripe_session_id` with the paying session at `:257`, so
nothing downstream changes.

**Confidence:** CONFIRMED — the code comments at `stripe-webhook:274-285` describe this
exact sequence as a live, unresolved condition.

---

## MEDIUM: The 12% platform fee promised in the published terms is never added to the charge — every commission is processed at a negative take rate

**File:** `supabase/functions/create-checkout-session/index.ts:165-175`; contradicted by
`site/terms.html:73`, `site/faq.html:98`, `site/pricing.html:257-258`,
`site/pricing.js:80,128`
**Attack:** No attacker — this is the default path. `site/terms.html:73` states "The total
shown at checkout includes the maker's price plus a platform fee, shown as a line item
before you confirm," and `pricing.js:128` computes `platformFee = afterDiscount * 0.12`.
But `create-checkout-session` builds exactly **one** line item at
`unit_amount: Math.round(bid.price * 100)` with `quantity: 1` — the maker's raw bid and
nothing else. There is no second line item, no `application_fee_amount`, no
`transfer_data`; `PLATFORM_FEE_RATE` exists only inside the marketing calculator
(`pricing.js`) and a duplicate constant in `site/app.js:173`. `docs/E2E-VERIFICATION-2026-07-30.md:210`
confirms payouts are out-of-band with no Connect, so the platform receives `bid.price`
and owes the maker `bid.price`.

**Impact:** Take rate is 0% on the commission side, minus Stripe's 2.9% + $0.30 — i.e. a
loss of roughly $3.20 on a $100 commission if the maker is paid their full bid. The
alternative reading is worse: paying the maker 88% means every maker is shorted 12%
against a price they set themselves, with no line item anywhere in the receipt to point
at. Either way, code and published terms disagree, and the disagreement is about money.

**Fix:** Decide the model, then make the charge state it. If the fee is buyer-side, add
the second line item server-side (never from the client):

```ts
const PLATFORM_FEE_RATE = 0.12;
const feeCents = Math.round(bid.price * 100 * PLATFORM_FEE_RATE);
line_items: [
  { price_data: { currency: "usd",
      product_data: { name: job.title,
        description: bid.bidder_name ? `Commission by ${bid.bidder_name}` : "3D printing commission" },
      unit_amount: Math.round(bid.price * 100) }, quantity: 1 },
  { price_data: { currency: "usd",
      product_data: { name: "FotosCraft platform fee",
        description: "Payment processing, file hosting, and buyer protection" },
      unit_amount: feeCents }, quantity: 1 },
],
```
If instead it is maker-side, change `terms.html:73` / `faq.html:98` /
`pricing.html:257` to say so and keep the deduction at payout. Do not leave the two
descriptions in production simultaneously.

**Confidence:** CONFIRMED — traced end to end; only the *intended* model is ambiguous.

---

## LOW: A session that completes unpaid and later succeeds is never granted — the customer pays and gets nothing

**File:** `supabase/functions/stripe-webhook/index.ts:117-120` and `:20`
**Attack:** `create-credit-checkout:99` pins `payment_method_types: ["card"]`, so this is
narrow today. But if a card session ever lands in `payment_status: "unpaid"` (delayed
capture, some 3DS flows) the webhook logs and returns 200 — correct — and then nothing
ever revisits it, because the endpoint is registered for `checkout.session.completed`
only and there is no `checkout.session.async_payment_succeeded` handler. The customer's
$8-$60 is captured with no credit granted, and no log line marks it as owed.

**Impact:** Customer paid, received nothing; silent, and unrecoverable without a manual
Stripe-side reconciliation. Bounded to card-edge cases while `payment_method_types` stays
`["card"]`; becomes routine the moment a bank-debit or BNPL method is added.

**Fix:** Subscribe to `checkout.session.async_payment_succeeded` and route it through the
same handler:

```ts
if (event.type !== "checkout.session.completed" &&
    event.type !== "checkout.session.async_payment_succeeded") {
  return new Response("ok", { status: 200 });
}
```
The grant is already idempotent on `stripe_session_id`, so a session that fires both
events grants exactly once. Also log the unpaid case at `error` rather than `log` so it
is visible.

**Confidence:** CONFIRMED (code path); PLAUSIBLE that it can trigger with card-only.

---

## LOW: A start that the worker actually began but reported ambiguously refunds the credit while the GPU keeps running

**File:** `supabase/functions/video-worker-proxy/index.ts:285-298`, `:261-265`
**Attack:** `refundStart()` fires on three conditions: the outbound `fetch` throwing
(`:263`), a non-2xx or unparseable worker response (`:286`), and an id mismatch (`:296`).
All three assume "no reconstruction is running", but only the id mismatch reliably means
that. The ngrok tunnel dropping *after* the worker accepted `/api/jobs` — or the worker
returning 200 with a body that fails `JSON.parse` — refunds the credit while the run
proceeds. No `video_jobs` row is inserted on those branches, so `underDailyCap()` (which
counts `video_jobs`) undercounts the run too, and the poller never sees it to terminate it.

**Impact:** ~$1.20 of Modal compute per occurrence, charged to nobody, and invisible to
the daily cap. Not attacker-triggerable on demand — the attacker does not control the
tunnel — so this is loss-under-flakiness rather than an exploit. It compounds with the
daily-cap undercount, which belongs to the GPU-abuse agent's scope.

**Fix:** Do not refund on ambiguity; record the run and let the poller adjudicate. On the
`!workerResp.ok || !jobId` and unreachable branches, insert the `video_jobs` row as
`running` keyed on `runId` when the failure is a transport failure rather than an explicit
4xx from the worker, and let `giveUpIfStale` (`video-job-poller:210`) refund after three
hours of silence — that path is already idempotent. Refund immediately only on an explicit
worker 4xx, which is the one signal that means "I did not start it."

**Confidence:** PLAUSIBLE — needs runtime proof that the worker can begin a run and still
produce a non-OK/unparseable response.

---

## Verified good — traced, no finding

Answering the eight questions in the task directly, so the negatives are on record.

1. **Price tampering — clean.** `create-checkout-session:172` takes `unit_amount` from
   `bid.price` read out of the DB with `.eq("id", bidId).eq("job_id", jobId)` (`:134-139`),
   which is the same scoped lookup the webhook repeats at `stripe-webhook:180`. The client
   sends only `{jobId, bidId}` (`site/dashboard.js:123`). `quantity` is the literal `1` in
   both functions — never client-supplied, so `quantity: -1` / `999999` have no entry
   point. `create-credit-checkout:91-95` maps a pack *name* to a server-side table and
   rejects anything not an own-property of `PACKS`, so `pack: "constructor"` /
   `"__proto__"` return 400 rather than resolving to a truthy object.
   The bid lookup cannot be pointed at a cheaper bid on a *different* job because of the
   `job_id` equality; pointing it at a cheaper bid on the *same* job is the product (the
   buyer chooses the maker), and price and `bidder_id` come from that same row, so the
   money and the hire can never disagree. There is no UPDATE policy on `bids` at all
   (`20260726230000_bidder_name_from_profile.sql:61`), so a maker cannot raise the price
   between display and charge.
2. **Signature verification — clean.** `constructEventAsync(body, sig, webhookSecret)` at
   `stripe-webhook:102`, where `body` is the raw `await req.text()` from `:83` and is never
   re-serialized. No DB client is constructed and no side effect occurs before `:102` —
   the earliest write is at `:150`/`:220`. The `?? ""` secret default is handled: `:95-98`
   returns 503 on an unset secret rather than letting verification proceed vacuously.
3. **Idempotency — clean, per side effect.** Credit grant: `uq_credit_ledger_purchase` on
   `stripe_session_id where reason = 'purchase'`, claimed *before* the balance moves
   (`20260802120000:97-105`) — deliberately keyed on the session, not the event, because
   one session can produce two event ids. Job transition: `.is("paid_at", null)`
   (`stripe-webhook:264`) keeps the first timestamp and the zero-row branch at `:286`
   stops the function before the email. Maker email: guarded by the
   `processed_stripe_events` PK insert at `:297-307`, checked for `23505`. Shipping
   address: `ignoreDuplicates: true` on `job_id` (`:232`), so a retry cannot wipe
   `mark-shipped`'s carrier/tracking. Replay by a captured payload is bounded by Stripe's
   default 300-second signature tolerance and would in any case hit all four guards.
4. **Event-to-user binding — clean.** `metadata.userId` is written at
   `create-credit-checkout:123` from `user.id`, which comes from
   `supa.auth.getUser(token)` at `:74`. The request body is parsed at `:82` and only
   `pack` is read from it — there is no path for a client-supplied `userId`. Granting to
   an arbitrary account would require creating a Stripe session with the secret key.
5. **Amount-to-quantity — clean.** `metadata.quantity` is `String(pack.quantity)`
   (`:124`), set in the same call that set `unit_amount: pack.cents`, so the two cannot
   diverge. `grant_generation_credits` re-validates `1 <= p_quantity <= 100`
   (`20260802120000:93`). The webhook's own check is `Number.isInteger(quantity) &&
   quantity >= 1` (`:146`) with no upper bound — harmless today since the only writer caps
   at 10, but adding `|| quantity > 100` there costs nothing and keeps the two validators
   aligned. Direct RPC is closed: `20260803050000` revokes EXECUTE from `anon`/
   `authenticated` explicitly (not just `PUBLIC`) on all three credit functions and flips
   the schema default privileges.
6. **Payment-status trust — half clean.** `session.payment_status !== "paid"` is checked
   at `:117` before anything is granted or any job is transitioned. The refund/dispute
   half is the HIGH finding above; the async-success half is the LOW finding above.
7. **Job-payment path — clean.** `paid_at`, `stripe_session_id` and `accepted_maker_id`
   are all written only by the service role; the owner is blocked from touching them by
   `jobs_guard_maker_update` (`20260727100000:97-104`, `RAISE EXCEPTION 'payment state is
   set by the payment webhook only'`), and the hired maker is blocked from an even wider
   tuple at `:116-128`. So no buyer can mark a job paid without a webhook. The money and
   the hire come from one row: `stripe-webhook:180` reads `bidder_id` and `price` from the
   same scoped bid the checkout priced, and `:259-260` writes `accepted_bid_id` and
   `accepted_maker_id` from it together in one UPDATE. The client-side
   `db.acceptBid()` (`site/db.js:280`) can only set `accepted_bid_id`, and the webhook
   overwrites it with the bid that was actually paid — so a client that accepts bid X and
   pays bid Y ends up hired to Y, which is the correct resolution. (`status` is *not* in
   the owner's guarded tuple, so a buyer can set `status='in_progress'` on an unpaid job;
   that grants no file access — Storage and the maker dashboard key on
   `accepted_maker_id` — so it is cosmetic and belongs to the RLS agent's scope, not this
   one.)
8. **Refund/credit interaction — clean.** I could not construct a sequence ending with
   more credits than were bought. `refund_generation_credit` refuses to refund a job with
   no matching `consume` row for the same user (`20260802120000:150-156`), and the partial
   unique index on `(video_job_id, reason)` makes the second refund a no-op — which is the
   normal path, since the poller re-runs every minute. Consume and refund are one row each
   per `video_job_id`, and `video_job_id` is server-generated per start
   (`video-worker-proxy:206`), so a retry is always a new id and always a new debit. The
   poller only ever refunds on branches that also write a terminal status (`failed`,
   `stalled`, delivery-failed at `video-job-poller:301-319`, `:348-368`), and it selects
   only `status = 'running'`, so a refunded job cannot be re-adjudicated. Crucially, the
   `failed` branch never uploads an STL, so "refunded *and* holding the deliverable" is not
   reachable — except in the deliberate delivery-failed case at `:301`, where the owner
   eats the compute by design and the customer receives nothing.
