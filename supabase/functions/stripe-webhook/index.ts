// FotosCraft — Stripe webhook handler
//
// Deploy:   supabase functions deploy stripe-webhook --no-verify-jwt
//
// THE FLAG IS NOT OPTIONAL. Stripe cannot send a Supabase JWT, so deploying
// without it makes the platform reject every delivery at the edge with
// UNAUTHORIZED_NO_AUTH_HEADER before this file runs — payments silently stop
// being recorded, and the Stripe dashboard shows 401s rather than anything
// pointing here. This comment used to omit it, and following it broke exactly
// that on 2026-08-03.
//
// It is safe because the signature check below IS the authentication: an
// unsigned or wrongly-signed request gets 400 and never touches the database.
// Verify after any deploy — a bad signature must come back 400 "Invalid
// signature", not 401:
//   curl -si -X POST .../functions/v1/stripe-webhook \
//     -H 'stripe-signature: t=1,v1=deadbeef' -d '{}' | head -1
// Register: Stripe Dashboard → Developers → Webhooks → Add endpoint
//           URL: https://upzezsbapkcdpaezrmox.supabase.co/functions/v1/stripe-webhook
//           Event to listen for: checkout.session.completed
// Secret:   supabase secrets set STRIPE_WEBHOOK_SECRET=whsec_...

import Stripe from "npm:stripe@16";
import { createClient } from "npm:@supabase/supabase-js@2";

const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY") ?? "", {
  // @ts-ignore
  httpClient: Stripe.createFetchHttpClient(),
});

function esc(str: string): string {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// A subject line is a mail HEADER, not markup, and the two want opposite things.
// esc() is the wrong tool twice over: it renders "&amp;" to the reader, and it
// leaves CR/LF untouched — the one class of character that can actually mean
// something structural in a header. Resend builds the MIME message from JSON and
// very likely encodes this itself, so this is defence in depth rather than a
// demonstrated injection; it costs one function call and removes the question.
//
// Collapses CR/LF (and the tab that can continue a folded header) to spaces,
// then bounds the result. jobs.title is capped at 120 by migration 013, but it
// is written by the job owner and read by a stranger, so the cap is restated at
// the point of use rather than inherited.
function mailSubject(str: string): string {
  return String(str ?? "").replace(/[\r\n\t]+/g, " ").trim().slice(0, 150);
}

const DOWNLOAD_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days for the maker to grab it

// jobs.file_url holds a storage path now; older rows hold a full public URL
// from when the bucket was public. Accept either.
function toStoragePath(pathOrUrl: string): string {
  const marker = "/storage/v1/object/public/job-files/";
  const i = pathOrUrl.indexOf(marker);
  return i === -1 ? pathOrUrl : decodeURIComponent(pathOrUrl.slice(i + marker.length));
}

// deno-lint-ignore no-explicit-any
async function signedUrl(supa: any, pathOrUrl: string | null): Promise<string | null> {
  if (!pathOrUrl) return null;
  const { data, error } = await supa.storage
    .from("job-files")
    .createSignedUrl(toStoragePath(pathOrUrl), DOWNLOAD_TTL_SECONDS);
  if (error) {
    console.error("[stripe-webhook] createSignedUrl failed:", error.message);
    return null;
  }
  return data?.signedUrl ?? null;
}

// Accounts permitted to receive value from a TEST-MODE Stripe payment.
// Comma-separated emails, matched case-insensitively against the Supabase auth
// account. Empty/unset — the correct production state — denies every test-mode
// grant. This exists so pre-launch E2E does not require opening the door for
// everyone; see the gate in the handler for why it is not a global boolean.
const TEST_MODE_ALLOW_EMAILS = new Set(
  (Deno.env.get("TEST_MODE_ALLOW_EMAILS") ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
);

// Resolve the session's owning Supabase account and decide whether it may be
// paid in test mode. Fails CLOSED on every uncertainty — an unresolvable owner,
// a missing email, a lookup error — because the only thing on the other side of
// a `true` here is real GPU spend against a payment that moved no money.
async function testModeAllowedFor(session: Stripe.Checkout.Session): Promise<boolean> {
  if (TEST_MODE_ALLOW_EMAILS.size === 0) return false;

  const md = (session.metadata ?? {}) as { userId?: string; jobId?: string };
  const supa = createClient(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
  );

  // Credit purchases carry the buyer directly. Commission payments carry only
  // the job, so the account is its owner — the buyer, which is who is being
  // handed value (a maker hired, a signed print-file link mailed out).
  let userId = md.userId;
  if (!userId && md.jobId) {
    const { data: job } = await supa
      .from("jobs").select("owner_id").eq("id", md.jobId).single();
    userId = (job?.owner_id as string | undefined) ?? undefined;
  }
  if (!userId) return false;

  const { data, error } = await supa.auth.admin.getUserById(userId);
  if (error) {
    console.error(`[stripe-webhook] test-mode allowlist lookup failed for ${userId}:`, error.message);
    return false;
  }
  const email = data?.user?.email?.toLowerCase();
  return !!email && TEST_MODE_ALLOW_EMAILS.has(email);
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });

  // 1. Verify Stripe signature — this is the only auth needed
  const sig = req.headers.get("stripe-signature") ?? "";
  const webhookSecret = Deno.env.get("STRIPE_WEBHOOK_SECRET") ?? "";
  const body = await req.text();

  // An unset secret used to be indistinguishable from an attack: `?? ""` made
  // constructEventAsync reject every delivery as unsigned, so a total outage —
  // no secret, no payments ever recorded — presented as the same 400 "Invalid
  // signature" that a forged request gets. Nothing in the product looks wrong
  // and the endpoint even appears to be defending itself correctly.
  //
  // 503 rather than 400 so Stripe treats it as retryable and the deliveries
  // queue up visibly instead of being discarded, and so verify-security.sh #31
  // can tell "configured and gating" apart from "gating because it has nothing
  // to gate with". Same shape as video-worker-proxy's not-configured branch.
  if (!webhookSecret) {
    console.error("[stripe-webhook] STRIPE_WEBHOOK_SECRET is not set — every delivery is being rejected as unsigned and no payment can be recorded");
    return new Response("Webhook secret not configured", { status: 503 });
  }

  let event: Stripe.Event;
  try {
    event = await stripe.webhooks.constructEventAsync(body, sig, webhookSecret);
  } catch (err) {
    console.error("[stripe-webhook] Signature verification failed:", err);
    return new Response("Invalid signature", { status: 400 });
  }

  // Money going backwards. Handled before the `completed` gate below, which
  // previously 200'd every other event type — so a refund or a chargeback was
  // silently a no-op and the credits it paid for stayed spendable.
  //
  // Both event types are handled because they are not the same thing: a
  // `charge.refunded` is us (or Stripe) returning the money, a
  // `charge.dispute.created` is the cardholder taking it. Either way the credits
  // were not paid for. The RPC is idempotent per session, so a charge that
  // fires both only claws back once.
  //
  // NOTE: these must also be subscribed on the endpoint in the Stripe dashboard
  // (or via `stripe listen --events`), otherwise they are never delivered and
  // this branch is unreachable. The endpoint is currently registered for
  // `checkout.session.completed` only.
  if (event.type === "charge.refunded" || event.type === "charge.dispute.created") {
    const charge = event.data.object as Stripe.Charge;
    const pi = typeof charge.payment_intent === "string" ? charge.payment_intent : null;
    if (!pi) return new Response("ok", { status: 200 });

    const supaRev = createClient(
      Deno.env.get("SUPABASE_URL") ?? "",
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
    );
    // The ledger keys on the checkout session, but a dispute arrives keyed on
    // the charge — walk back through the PaymentIntent to find it.
    const sessions = await stripe.checkout.sessions.list({ payment_intent: pi, limit: 1 });
    const sid = sessions.data[0]?.id;
    if (!sid) {
      console.warn(`[stripe-webhook] ${event.type}: no checkout session for ${pi}`);
      return new Response("ok", { status: 200 });
    }

    const { data: balance, error: revErr } = await supaRev.rpc(
      "revoke_generation_credits", { p_stripe_session_id: sid });
    if (revErr) {
      // 5xx so Stripe retries: leaving credits granted against reversed money
      // is the failure worth being loud about.
      console.error(`[stripe-webhook] CLAWBACK FAILED session=${sid} (${event.type}):`, revErr.message);
      return new Response("DB error", { status: 500 });
    }
    console.warn(`[stripe-webhook] ${event.type} session=${sid} — credits revoked, balance=${balance}`);
    return new Response("ok", { status: 200 });
  }

  // Only process completed payments. `async_payment_succeeded` rides along
  // because a session that completes unpaid (delayed capture, some 3DS flows)
  // fires that later instead — without it the customer is charged and never
  // granted. The grant is idempotent on the session id, so a session that emits
  // both events still grants exactly once.
  if (event.type !== "checkout.session.completed" &&
      event.type !== "checkout.session.async_payment_succeeded") {
    return new Response("ok", { status: 200 });
  }

  const session = event.data.object as Stripe.Checkout.Session;

  // `completed` is not `paid` — async payment methods fire this event while
  // the funds are still pending. Only "paid" hands the job over.
  if (session.payment_status !== "paid") {
    console.log(`[stripe-webhook] session ${session.id} completed but unpaid (${session.payment_status})`);
    return new Response("ok", { status: 200 });
  }

  // `paid` in test mode is not paid. A test-mode session reaches this line with
  // payment_status "paid" after a `4242 4242 4242 4242` that moved no money —
  // and everything below hands out real value: a credit is ~$1.20 of Modal GPU
  // time that cannot be clawed back, and a commission marks a job hired and
  // emails a maker a signed link to the print file.
  //
  // Test mode being on is deliberate pre-launch, and that was harmless while a
  // fake payment only marked a fake job paid. It stopped being harmless when
  // credits started buying GPU time: the "Buy model credits" button on
  // create.html is live on www.fotoscraft.com, so until this gate existed any
  // signed-up visitor could mint credits with a test card and spend real money.
  //
  // Default-deny, with a per-ACCOUNT exception rather than a global switch.
  //
  // The first version of this gate was one env var, STRIPE_ALLOW_TEST_MODE=1,
  // flipped on to test and off afterwards. That is the wrong shape: while it is
  // on the hole is open to everyone, and the step that closes it is a thing a
  // human has to remember. A toggle that is dangerous when left on will
  // eventually be left on.
  //
  // So instead: test-mode payments grant value only for accounts named in
  // TEST_MODE_ALLOW_EMAILS (comma-separated). The owner's own account tests
  // forever with nothing to toggle, and every other account — including any
  // visitor who finds the "Buy model credits" button on the live site — gets
  // nothing from a `4242 4242 4242 4242`.
  //
  // Matched on the SUPABASE account email, not `customer_details.email`: the
  // latter is typed into Stripe's form by whoever is paying and is not proof of
  // identity. `metadata.userId` is written server-side from the caller's own
  // verified session, so resolving that id to an email is the authoritative
  // check. Unset (the production default) means no test-mode grant, ever.
  if (!event.livemode) {
    const allowed = await testModeAllowedFor(session);
    if (!allowed) {
      console.warn(`[stripe-webhook] REFUSING test-mode session ${session.id} ` +
                   `(kind=${(session.metadata ?? {}).kind ?? "commission"}) — ` +
                   `no value granted. Add the account to TEST_MODE_ALLOW_EMAILS to allow.`);
      // 200, not 4xx: the event is validly signed and Stripe retrying cannot
      // change the decision.
      return new Response("ok", { status: 200 });
    }
    console.warn(`[stripe-webhook] test-mode session ${session.id} ALLOWED ` +
                 `for an allowlisted test account — granting sandbox value`);
  }

  const metadata = (session.metadata ?? {}) as {
    jobId?: string; bidId?: string;
    kind?: string; userId?: string; quantity?: string;
  };

  const supa = createClient(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? ""
  );

  // ── Generation credits ─────────────────────────────────────────────────────
  // A different product from a commission: no job, no bid, no maker, no
  // shipping. Handled here and returned, before any of the commission logic
  // below reads jobId.
  //
  // Idempotency is the database's job, not this function's. Stripe redelivers,
  // and grant_generation_credits claims a ledger row keyed on
  // stripe_session_id *before* moving the balance — a redelivery loses that
  // race with itself and returns the existing balance unchanged. That is
  // deliberately NOT the processed_stripe_events row used below: that one is
  // keyed on the event id, and Stripe can emit two event ids for one session.
  // Money must be keyed on the session.
  if (metadata.kind === "credits") {
    const quantity = Number(metadata.quantity);
    if (!metadata.userId || !Number.isInteger(quantity) || quantity < 1) {
      console.error("[stripe-webhook] bad credit metadata on session:", session.id, metadata);
      return new Response("Missing metadata", { status: 400 });
    }
    const { data: balance, error: creditErr } = await supa.rpc("grant_generation_credits", {
      p_user_id: metadata.userId,
      p_quantity: quantity,
      p_stripe_session_id: session.id,
    });
    if (creditErr) {
      // 5xx so Stripe retries. A customer who paid and did not get the credit
      // is the worst outcome available here, and it is fully recoverable by
      // replay because the grant is idempotent on the session id.
      console.error("[stripe-webhook] CREDIT GRANT FAILED — customer paid, balance not moved:",
                    session.id, metadata.userId, creditErr.message);
      return new Response("DB error", { status: 500 });
    }
    console.log(`[stripe-webhook] granted ${quantity} credit(s) to ${metadata.userId} ` +
                `session=${session.id} balance=${balance}`);
    return new Response("ok", { status: 200 });
  }

  const { jobId, bidId } = metadata;

  if (!jobId || !bidId) {
    console.error("[stripe-webhook] Missing metadata in session:", session.id);
    return new Response("Missing metadata", { status: 400 });
  }

  // 2. Fetch bid + job from DB. The bid is scoped to the job the same way
  // create-checkout-session does it — unreachable today (metadata is written
  // server-side and the signature is verified), but this is the one place a
  // mismatched bid would set accepted_maker_id to a stranger.
  const [{ data: bid }, { data: job }] = await Promise.all([
    supa.from("bids").select("bidder_id, bidder_name, price, days_estimate").eq("id", bidId).eq("job_id", jobId).single(),
    supa.from("jobs").select("title, file_url, owner_id").eq("id", jobId).single(),
  ]);

  if (!bid?.bidder_id || !job?.title) {
    console.error("[stripe-webhook] Bid or job not found:", { jobId, bidId });
    return new Response("Data not found", { status: 404 });
  }

  // 3. Persist the shipping destination — BEFORE the payment write, which is
  // not an ordering preference but a correctness requirement.
  //
  // The payment write below filters `.is("paid_at", null)` and treats zero rows
  // as the DUPLICATE PAYMENT case, returning 200 early. So if this ran *after*
  // it and failed, the 500 would buy nothing: Stripe's retry would find paid_at
  // already set, take that early return, and never reach here again. The job
  // would be paid, hired, and permanently unshippable. Running first means a
  // failure here 500s while paid_at is still null, and the retry replays both
  // steps cleanly — the payment write was already built to tolerate that.
  //
  // ON CONFLICT DO NOTHING (ignoreDuplicates) rather than a real upsert, for
  // two reasons. A retry must not overwrite carrier/tracking_number/shipped_at
  // that mark-shipped may have written in between — supabase-js upsert replaces
  // the whole row and would reset them to NULL. And in the genuine
  // double-charge case the second session must not rewrite the address the
  // maker is already shipping to.
  //
  // Stripe moved this field: newer API versions expose it as
  // collected_information.shipping_details, older ones as shipping_details.
  // The pinned SDK is stripe@16 but the *account's* API version decides the
  // payload shape, so read both rather than assume. Absent means a digital
  // (specialty = 'model') commission where create-checkout-session never asked
  // — write nothing rather than an empty row.
  // deno-lint-ignore no-explicit-any
  const anySession = session as any;
  const ship = anySession.collected_information?.shipping_details
            ?? anySession.shipping_details;
  const addr = ship?.address;

  if (addr) {
    const { error: shipErr } = await supa
      .from("job_shipments")
      .upsert({
        job_id: jobId,
        recipient_name: ship.name ?? session.customer_details?.name ?? null,
        line1: addr.line1 ?? null,
        line2: addr.line2 ?? null,
        city: addr.city ?? null,
        state: addr.state ?? null,
        postal_code: addr.postal_code ?? null,
        country: addr.country ?? null,
        phone: ship.phone ?? session.customer_details?.phone ?? null,
      }, { onConflict: "job_id", ignoreDuplicates: true });

    if (shipErr) {
      console.error("[stripe-webhook] Failed to record shipping address:", shipErr.message);
      return new Response("DB error", { status: 500 }); // 5xx → Stripe retries
    }
  } else {
    console.log(`[stripe-webhook] no shipping details on session ${session.id} — digital commission`);
  }

  // 4. Record the payment. Until this migration nothing in the DB
  // distinguished a paid job from an abandoned checkout — the webhook only
  // sent mail. This is also what moves the job to in_progress; the client
  // used to do that optimistically before payment.
  //
  // Deliberately NOT guarded by the idempotency row below: writing the same
  // values twice is harmless, whereas claiming idempotency first would mean a
  // transient failure here is never retried and the payment is lost. The
  // `is("paid_at", null)` keeps the original timestamp on a retry.
  //
  // `.select()` is load-bearing — see the zero-row branch below.
  const { data: paidRows, error: payErr } = await supa
    .from("jobs")
    .update({
      paid_at: new Date().toISOString(),
      stripe_session_id: session.id,
      status: "in_progress",
      accepted_bid_id: bidId,
      accepted_maker_id: bid.bidder_id,
      updated_at: new Date().toISOString(),
    })
    .eq("id", jobId)
    .is("paid_at", null)
    .select("id");
  if (payErr) {
    console.error("[stripe-webhook] Failed to record payment:", payErr.message);
    return new Response("DB error", { status: 500 }); // 5xx → Stripe retries
  }

  // A ZERO-ROW UPDATE IS NOT AN ERROR. Without this branch the filter above
  // silently no-ops and the function carries on to email.
  //
  // The 409 in create-checkout-session only refuses a second checkout once
  // paid_at is already set, so two sessions opened before either completes both
  // charge. The first webhook records the payment and hires its maker; the
  // second wrote nothing here, then claimed a fresh idempotency row (its own
  // event id) and emailed the LOSING maker "You got the job — payment has been
  // confirmed" with a 7-day service-role-signed link to the print file, while
  // accepted_maker_id still pointed at the first one. Buyer charged twice, the
  // second charge kept silently, wrong maker holding the file and starting work.
  //
  // 200 rather than 5xx on purpose: Stripe retrying cannot fix a duplicate
  // payment, it just repeats this every few hours. The log line is the signal
  // that a refund is owed — there is no automated refund path yet.
  if (!paidRows?.length) {
    console.error(
      `[stripe-webhook] DUPLICATE PAYMENT — job=${jobId} was already paid. ` +
      `session=${session.id} bid=${bidId} maker=${bid.bidder_id} REFUND REQUIRED. ` +
      `Not emailing: this maker was not hired.`
    );
    return new Response("ok", { status: 200 });
  }

  // 5. Claim the event. This guards only the non-idempotent part — the email.
  // A duplicate here means a retry after the payment was already recorded.
  const { error: seenErr } = await supa
    .from("processed_stripe_events")
    .insert({ id: event.id });
  if (seenErr) {
    if (seenErr.code === "23505") {
      console.log(`[stripe-webhook] event ${event.id} already emailed, skipping`);
      return new Response("ok", { status: 200 });
    }
    console.error("[stripe-webhook] idempotency insert failed:", seenErr.message);
    return new Response("DB error", { status: 500 });
  }

  // 6. Fetch maker email
  const { data: { user: maker } } = await supa.auth.admin.getUserById(bid.bidder_id);
  const makerEmail = maker?.email;
  if (!makerEmail) {
    console.error("[stripe-webhook] Maker email not found for bidder:", bid.bidder_id);
    return new Response("Maker not found", { status: 404 });
  }

  const RESEND_KEY = Deno.env.get("RESEND_API_KEY") ?? "";
  if (!RESEND_KEY) {
    console.error("[stripe-webhook] RESEND_API_KEY not set");
    return new Response("Email config missing", { status: 500 });
  }

  // 7. Send maker notification — file_url comes from DB, not from the caller.
  // The bucket is private now, so mint a time-limited signed URL instead of
  // emailing a permanent public link that anyone could forward or scrape.
  //
  // "From the DB" is not the same as "trustworthy": file_url is a plain column
  // the job owner writes, and we sign it with the SERVICE ROLE, which bypasses
  // Storage RLS entirely. Pointing it at <victim_uid>/... and paying the Stripe
  // minimum would have emailed a 7-day link to someone else's file. Signing is
  // only safe for paths inside the owner's own folder.
  // startsWith alone is a prefix test, not a containment test: <owner>/../<victim>/x
  // satisfies it. Whether that actually escapes depends on whether Storage treats
  // ".." as a literal key segment (harmless) or normalises the path (not
  // harmless) — unverified either way, and the consequence if it normalises is
  // exactly what this check exists to prevent. One segment test removes the
  // question. Split on "/" rather than matching the substring so a legitimate
  // "..." or "a..b" in a filename is not rejected.
  const rawPath = job.file_url ? toStoragePath(job.file_url as string) : null;
  const confined = !!rawPath
    && rawPath.startsWith(`${job.owner_id}/`)
    && !rawPath.split("/").includes("..");
  if (rawPath && !confined) {
    console.error(`[stripe-webhook] refusing to sign out-of-folder path for job=${jobId}: ${rawPath}`);
  }
  const fileUrl = confined ? await signedUrl(supa, rawPath as string) : null;
  const html = `
    <div style="font-family: sans-serif; max-width: 520px; margin: 0 auto;">
      <h2 style="color: #059669;">You got the job!</h2>
      <p>Your bid was accepted for:</p>
      <p style="padding: 0.75rem 1rem; background: #f0fdf4; border-left: 3px solid #059669; border-radius: 4px;">
        <strong>${esc(job.title)}</strong>
      </p>
      <p>Price agreed: <strong>$${bid.price}</strong> &nbsp;·&nbsp; Timeline: <strong>${bid.days_estimate} days</strong></p>
      <p>Payment has been confirmed. Download the print file below and complete the work.</p>
      ${fileUrl
        ? `<a href="${esc(fileUrl)}" style="display:inline-block;margin-top:0.5rem;padding:0.6rem 1.25rem;background:#0f172a;color:white;border-radius:6px;text-decoration:none;font-weight:700;">Download print files →</a>
           <p style="font-size:0.8rem;color:#6b7280;">This download link expires in 7 days — your dashboard always has a fresh one.</p>`
        : `<p style="background:#fef9c3;padding:0.75rem 1rem;border-radius:4px;border-left:3px solid #eab308;">The print files aren't attached to this commission yet — open your dashboard and the buyer's job page will have them once uploaded.</p>`
      }
      ${addr
        // Deliberately not inlined into the email. The address is on the
        // dashboard behind the maker's own login, which is one authenticated
        // surface rather than a copy sitting in a mailbox forever.
        ? `<p style="margin-top:1rem;">When it's printed, open your dashboard for the buyer's shipping address, then post it and enter the carrier and tracking number to close the job out.</p>`
        : `<p style="margin-top:1rem;">This is a digital commission — deliver the file, then mark the job as delivered in your dashboard.</p>`
      }
      <a href="https://www.fotoscraft.com/dashboard.html" style="display:inline-block;margin-top:1rem;padding:0.6rem 1.25rem;background:#059669;color:white;border-radius:6px;text-decoration:none;font-weight:700;">View my dashboard →</a>
      <p style="margin-top: 2rem; font-size: 0.8rem; color: #9ca3af;">FotosCraft — 3D print commissioning marketplace</p>
    </div>
  `;

  const emailRes = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${RESEND_KEY}`,
    },
    body: JSON.stringify({
      from: "FotosCraft <commissions@fotoscraft.com>",
      to: makerEmail,
      subject: mailSubject(`You got the job — ${job.title}`),
      html,
    }),
  });

  if (!emailRes.ok) {
    // Log but don't return 5xx — we don't want Stripe to retry the payment processing
    console.error("[stripe-webhook] Resend failed:", await emailRes.text());
  }

  console.log(`[stripe-webhook] Processed: job=${jobId} bid=${bidId} maker=${makerEmail}`);
  return new Response("ok", { status: 200 });
});
