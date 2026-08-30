// PrintBridge dashboard — My Commissions (buyer) + My Bids (maker)
// safeText, safeUrl, STATUS_LABEL, STATUS_CLASS, showToast defined in app.js
// isActiveMakerSub defined in db.js

function fmtDate(iso) {
  const d = new Date(iso);
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

function fmtPrice(min, max) {
  if (min == null && max == null) return "Quote pending";
  if (min == null) return `up to $${max}`;
  if (max == null) return `from $${min}`;
  return `$${min}–$${max}`;
}

// Buyer-side platform fee. THE DECLARATION LIVES IN app.js, which loads on every
// page and always before this file. Do NOT write `const PLATFORM_FEE_RATE` here:
// classic scripts share one global lexical scope, so a second top-level `const`
// of the same name is a SyntaxError that kills THIS ENTIRE FILE at parse time,
// silently. That is exactly what commit 2d0bb47 did — the dashboard and the
// pricing estimator were dead in production for two weeks. Guarded by
// tests/page-scripts.test.js.
// Still the same number in four places — grep PLATFORM_FEE_RATE before changing
// it, because the one in create-checkout-session is the only one that moves money.
const FEE_RATE = typeof PLATFORM_FEE_RATE === "number" ? PLATFORM_FEE_RATE : 0.08;

// ── Accept bid modal ──────────────────────────────────────────────────────────

let _acceptModal = null;

function openAcceptModal({ job, bid, onConfirm }) {
  if (!_acceptModal) {
    const overlay = document.createElement("div");
    overlay.id = "accept-overlay";
    overlay.className = "auth-overlay";

    const modal = document.createElement("div");
    modal.id = "accept-modal";
    modal.className = "auth-modal accept-modal";
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");

    document.body.appendChild(overlay);
    document.body.appendChild(modal);
    _acceptModal = { overlay, modal };

    overlay.addEventListener("click", closeAcceptModal);
  }

  const { overlay, modal } = _acceptModal;
  const makerLabel = bid.bidder_name || "this maker";

  // The buyer sees the same three numbers Stripe will show them. This modal
  // used to show the maker's bid alone and then hand off to a checkout that
  // charged more — terms.html has always said the total "includes the maker's
  // price plus a platform fee", so the fee was disclosed in the terms and
  // nowhere the buyer was actually deciding.
  //
  // Mirrors the second line item in create-checkout-session, which is the one
  // that takes the money; this is display only. Both round half-up at cents,
  // so they agree to the penny.
  const makerPrice = Number(bid.price) || 0;
  const platformFee = Math.round(makerPrice * 100 * FEE_RATE) / 100;
  const buyerTotal = makerPrice + platformFee;

  modal.innerHTML = `
    <p class="signal-label" style="margin-bottom:0.5rem">Accept bid</p>
    <h2 class="accept-title">Hire ${safeText(makerLabel)}?</h2>
    <div class="accept-details">
      <div class="accept-row"><span>Commission</span><strong>${safeText(job.title)}</strong></div>
      <div class="accept-row"><span>Maker</span><strong>${safeText(makerLabel)}</strong></div>
      <div class="accept-row"><span>Maker's price</span><strong>$${safeText(makerPrice.toFixed(2))}</strong></div>
      <div class="accept-row"><span>Platform fee (${Math.round(FEE_RATE * 100)}%)</span><strong>$${safeText(platformFee.toFixed(2))}</strong></div>
      <div class="accept-row accept-total"><span>Total</span><strong>$${safeText(buyerTotal.toFixed(2))}</strong></div>
      <div class="accept-row"><span>Timeline</span><strong>${safeText(String(bid.days_estimate))} day${bid.days_estimate !== 1 ? "s" : ""}</strong></div>
      ${bid.note ? `<div class="accept-row accept-note"><span>Note</span><span>${safeText(bid.note)}</span></div>` : ""}
    </div>
    <p class="accept-info">The maker receives their full price; the platform fee covers payment processing, file hosting and buyer protection. Accepting locks in this maker and starts the payment process. You'll be taken to a secure checkout page.</p>
    <div class="accept-actions">
      <button class="button button-ghost" id="accept-cancel">Cancel</button>
      <button class="button button-primary" id="accept-confirm">Go to payment →</button>
    </div>
    <p class="accept-error" id="accept-error" hidden></p>
  `;

  document.getElementById("accept-cancel").addEventListener("click", closeAcceptModal);
  document.getElementById("accept-confirm").addEventListener("click", async () => {
    const btn = document.getElementById("accept-confirm");
    const err = document.getElementById("accept-error");
    btn.disabled = true;
    btn.textContent = "Preparing checkout…";
    err.hidden = true;

    try {
      await onConfirm();
    } catch (e) {
      btn.disabled = false;
      btn.textContent = "Go to payment →";
      err.textContent = e.message || "Something went wrong. Please try again.";
      err.hidden = false;
    }
  });

  overlay.classList.add("is-open");
  modal.classList.add("is-open");
  document.body.style.overflow = "hidden";
}

function closeAcceptModal() {
  if (!_acceptModal) return;
  _acceptModal.overlay.classList.remove("is-open");
  _acceptModal.modal.classList.remove("is-open");
  document.body.style.overflow = "";
}

// ── Stripe checkout ───────────────────────────────────────────────────────────

function buildShareCard(job) {
  const el = document.createElement("div");
  el.className = "dash-share-card";
  el.innerHTML = `
    <span class="dash-share-label">Show it off</span>
    <button class="button button-light dash-share-copy-btn">Copy link</button>
    <a class="button button-light" href="https://twitter.com/intent/tweet?text=${encodeURIComponent("Just got a custom 3D print made on FotosCraft! fotoscraft.com")}" target="_blank" rel="noopener">Post on X</a>
  `;
  el.querySelector(".dash-share-copy-btn").addEventListener("click", () => {
    navigator.clipboard.writeText(`https://www.fotoscraft.com/marketplace?highlight=${job.id}`)
      .then(() => showToast("Link copied!"))
      .catch(() => showToast("Copy failed — try manually"));
  });
  return el;
}

async function startCheckout(job, bid) {
  const cfg = window.FC_CONFIG || window.PB_CONFIG || {};
  const fnUrl = `${cfg.supabaseUrl}/functions/v1/create-checkout-session`;

  const session = await window.db._client.auth.getSession();
  const token = session.data?.session?.access_token;
  if (!token) throw new Error("Not signed in — please reload and try again.");

  // Send only jobId + bidId — price and other fields are fetched server-side
  const res = await fetch(fnUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jobId: job.id, bidId: bid.id }),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(text || "Checkout failed");
  }

  const { url } = await res.json();
  if (!url) throw new Error("No checkout URL returned");

  // Reserve the bid before redirecting to Stripe. The job is only actually
  // handed to the maker (status + accepted_maker_id) by the stripe-webhook
  // after payment clears — abandoning checkout no longer hires anyone.
  const { error: acceptErr } = await window.db.acceptBid(job.id, bid.id);
  if (acceptErr) throw new Error("Could not confirm bid — please try again.");

  // Notify the maker their bid was selected (fire-and-forget — don't block the redirect)
  if (cfg.supabaseUrl) {
    fetch(`${cfg.supabaseUrl}/functions/v1/notify-bid-accepted`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jobId: job.id, bidId: bid.id }),
    }).catch(() => {});
  }

  window.posthog?.capture("checkout_started", { job_id: job.id });
  window.location.href = url;
}

// ── Bid row (inside a job card) ───────────────────────────────────────────────

// Every state in which a maker has already been hired and paid for. Mirrors the
// status list in migration 024's "Hired maker reads shipment" policy.
const HIRED_STATUSES = ["in_progress", "shipped", "delivered", "complete"];

// A job is finished as far as the buyer is concerned once the maker has either
// posted it (physical) or handed over the file (digital). Both close to
// `complete` through the same confirm button.
const AWAITING_CONFIRMATION = ["shipped", "delivered"];

// ── Shipping ──────────────────────────────────────────────────────────────────

// The destination block, shown to both sides of the commission.
//
// Every field is user-and-Stripe-supplied and lands here via innerHTML, so all
// of it goes through safeText() — the address arrives from a third party and
// the maker's carrier/tracking is free text typed by another user entirely.
//
// A null shipment is the normal case, not an error: digital ('model')
// commissions are never asked for an address, and nothing exists before
// payment clears. Callers render nothing at all in that case.
function buildShipBlock(shipment, { heading = "Ship to" } = {}) {
  if (!shipment) return "";

  const cityLine = [shipment.city, shipment.state, shipment.postal_code]
    .filter(Boolean).join(", ");

  const lines = [
    shipment.recipient_name,
    shipment.line1,
    shipment.line2,
    cityLine,
    shipment.country,
  ].filter(Boolean);

  if (!lines.length) return "";

  const tracking = shipment.tracking_number
    ? `<div class="dash-ship-tracking">
         <span class="dash-ship-label">Tracking</span>
         <span>${safeText(shipment.carrier || "")} ${safeText(shipment.tracking_number)}</span>
       </div>`
    : "";

  return `
    <div class="dash-ship-block">
      <span class="dash-ship-label">${safeText(heading)}</span>
      <address class="dash-ship-address">${lines.map((l) => safeText(l)).join("<br>")}</address>
      ${shipment.phone ? `<div class="dash-ship-phone">${safeText(shipment.phone)}</div>` : ""}
      ${tracking}
    </div>
  `;
}

function buildBidRow(bid, job, isOwner) {
  const row = document.createElement("div");
  row.className = "dash-bid-row";

  const specialty = { model: "Modeler", print: "Print shop", studio: "Studio" }[bid.specialty] || bid.specialty || "";
  // Once a maker is hired the other bids are history, so no Accept button.
  // Listing the hired states explicitly rather than excluding two of them:
  // the old `!== "in_progress" && !== "complete"` test left `delivered`
  // showing an Accept button, and 'shipped' would have been a third omission.
  const acceptBtn = isOwner && !HIRED_STATUSES.includes(job.status)
    ? `<button class="button button-primary dash-accept-btn" data-bid-id="${bid.id}">Accept bid</button>`
    : "";
  const acceptedBadge = job.accepted_bid_id === bid.id
    ? `<span class="dash-accepted-badge">Accepted</span>`
    : "";

  row.innerHTML = `
    <div class="dash-bid-meta">
      <span class="dash-bid-maker">${safeText(bid.bidder_name)}</span>
      ${specialty ? `<span class="dash-bid-specialty">${safeText(specialty)}</span>` : ""}
    </div>
    <div class="dash-bid-price">$${safeText(String(bid.price))}</div>
    <div class="dash-bid-days">${safeText(String(bid.days_estimate))}d</div>
    ${bid.note ? `<div class="dash-bid-note">${safeText(bid.note)}</div>` : ""}
    <div class="dash-bid-actions">${acceptedBadge}${acceptBtn}</div>
  `;

  if (isOwner) {
    row.querySelector(".dash-accept-btn")?.addEventListener("click", () => {
      openAcceptModal({
        job,
        bid,
        onConfirm: () => startCheckout(job, bid),
      });
    });
  }

  return row;
}

// ── Job card (buyer view) ─────────────────────────────────────────────────────

function buildJobCard(job) {
  const bids = job.bids || [];
  const bidCount = bids.length;

  const card = document.createElement("article");
  card.className = "dash-job-card";

  // 'shipped' as well as 'delivered' — the physical path ends with the maker
  // handing the parcel to a carrier, and only the buyer can say it arrived.
  // The label says what the button now does. Under escrow it is not a filing
  // action — it hands the maker their money, and the buyer should know that
  // before they click, not after.
  const confirmBtn = AWAITING_CONFIRMATION.includes(job.status)
    ? `<button class="button button-primary dash-confirm-delivery-btn" style="margin-top:0.75rem">Confirm delivery &amp; pay the maker</button>
       <p class="small-note" style="margin-top:0.4rem">Your payment is held by FotosCraft until you confirm. If you don't, it releases automatically 14 days after the maker marks it sent.</p>`
    : "";

  // Only worth showing once a maker can actually see it too — before payment
  // there is no shipment row at all, and the buyer typed the address into
  // Stripe rather than into us, so this is a confirmation, not an input.
  const shipBlock = HIRED_STATUSES.includes(job.status)
    ? buildShipBlock(job.shipment, { heading: "Shipping to" })
    : "";

  card.innerHTML = `
    <div class="dash-job-header">
      <div class="dash-job-top">
        ${jobStatusHTML(job.status, STATUS_LABEL, STATUS_CLASS, JOB_STATUS_ICON)}
        <span class="dash-job-date">${fmtDate(job.created_at)}</span>
      </div>
      <h3 class="dash-job-title">${safeText(job.title)}</h3>
      <div class="dash-job-meta">
        <span>${fcIcon("banknote")}${fmtPrice(job.price_min, job.price_max)}</span>
        <span>${job.timeline_days ? `${fcIcon("clock")}${job.timeline_days}d timeline` : ""}</span>
        ${(job.materials || []).map((m) => `<span class="dash-chip">${safeText(m)}</span>`).join("")}
      </div>
      ${shipBlock}
      ${confirmBtn}
      <button class="dash-expand-btn" aria-expanded="false">
        ${bidCount} bid${bidCount !== 1 ? "s" : ""} <span class="dash-expand-arrow">▾</span>
      </button>
    </div>
    <div class="dash-bids-panel" hidden>
      ${bidCount === 0
        ? `<p class="dash-no-bids">No bids yet. Makers will find this in the marketplace.</p>`
        : `<div class="dash-bids-header"><span>Maker</span><span>Price</span><span>Days</span><span></span></div>`
      }
      <div class="dash-bids-list"></div>
    </div>
  `;

  const expandBtn = card.querySelector(".dash-expand-btn");
  const panel = card.querySelector(".dash-bids-panel");
  const list = card.querySelector(".dash-bids-list");

  expandBtn.addEventListener("click", () => {
    const open = expandBtn.getAttribute("aria-expanded") === "true";
    expandBtn.setAttribute("aria-expanded", String(!open));
    panel.hidden = open;
    card.querySelector(".dash-expand-arrow").textContent = open ? "▾" : "▴";

    if (!open && list.childElementCount === 0 && bids.length > 0) {
      bids.forEach((b) => list.appendChild(buildBidRow(b, job, true)));
    }
  });

  if (job.status === "complete") {
    const expandBtn = card.querySelector(".dash-expand-btn");
    card.querySelector(".dash-job-header").insertBefore(buildShareCard(job), expandBtn);
  }

  if (AWAITING_CONFIRMATION.includes(job.status)) {
    card.querySelector(".dash-confirm-delivery-btn")?.addEventListener("click", async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      btn.textContent = "Releasing payment…";
      // Not a status write any more — this moves money, so it goes through
      // release-payout, which re-derives ownership and the payment state
      // server-side. See db.js releasePayout and migration 035.
      const { error } = await window.db.releasePayout(job.id);
      if (error) {
        btn.disabled = false;
        btn.textContent = "Confirm delivery & pay the maker";
        showToast(error.message || "Error — please try again");
      } else {
        btn.replaceWith(buildShareCard(job));
        setJobStatus(card.querySelector(".job-status"), "complete",
                     STATUS_LABEL, STATUS_CLASS, JOB_STATUS_ICON);
        window.posthog?.capture("delivery_confirmed", { job_id: job.id });
        showToast("Payment released to the maker. Thank you for using FotosCraft.");
      }
    });
  }

  return card;
}

// ── Bid card (maker view) ─────────────────────────────────────────────────────

function buildMakerBidCard(bid) {
  const job = bid.jobs || {};
  const isAccepted = job.accepted_bid_id === bid.id;
  const specialtyMap = { model: "Modeler", print: "Print shop", studio: "Studio" };
  const specialtyLabel = bid.specialty ? (specialtyMap[bid.specialty] || bid.specialty) : "";

  // Delivery action elements (only shown when this bid is the accepted one)
  // Signed at click time rather than render time — the URL is short-lived and
  // Storage RLS is what actually authorises it, so an unpaid reservation
  // renders the button but can never mint a working link.
  const downloadBtn = isAccepted && job.file_url
    ? `<button class="button button-ghost dash-download-btn" style="margin-top:0.75rem">Download print files</button>`
    : "";
  // The shipment row is what makes this a physical commission: stripe-webhook
  // only creates one when create-checkout-session asked for an address, which
  // it does for every specialty except 'model'. Reading it off the data rather
  // than off bid.specialty means the two can never disagree — if there is
  // somewhere to post it to, this is a job that gets posted.
  const shipment = isAccepted ? (job.shipment || null) : null;
  const shipBlock = buildShipBlock(shipment);

  // Where the maker's money is. Only ever rendered for the hired maker — the
  // payout columns arrive through the same RLS grant as file_url, so a losing
  // bidder has nothing here to render (db.js getBidsByBidder).
  //
  // 'releasing' and 'failed' deliberately read the same to the maker: both mean
  // "we are on it", and neither is something they can act on. The distinction
  // that matters is an operator's, and it lives in the logs and the
  // jobs_payout_attention_idx index, not on this card.
  const payoutBlock = isAccepted && job.payout_status
    ? `<p class="small-note dash-payout-note" style="margin-top:0.5rem">${
        job.payout_status === "released"
          ? `${fcIcon("banknote")}Paid${job.payout_released_at ? ` on ${safeText(fmtSubDate(job.payout_released_at) || "")}` : ""} — on its way to your bank.`
          : job.payout_status === "reversed"
            ? `${fcIcon("circle-x")}This payment was refunded to the buyer.`
            : job.payout_status === "held"
              ? `${fcIcon("lock")}Payment is held by FotosCraft and released when the buyer confirms delivery — or automatically 14 days after you mark it sent.`
              : `${fcIcon("hourglass")}Payment is being released.`
      }</p>`
    : "";

  // Physical work closes out through the tracking form; digital keeps the
  // original one-click "Mark as delivered".
  const shipForm = shipment && job.status === "in_progress"
    ? `<form class="dash-ship-form" style="margin-top:0.75rem">
         <label class="field-label" for="ship-carrier-${bid.id}">Carrier</label>
         <input id="ship-carrier-${bid.id}" class="dash-ship-input" name="carrier"
                type="text" maxlength="60" required placeholder="USPS, UPS, DHL…" autocomplete="off">
         <label class="field-label" for="ship-tracking-${bid.id}">Tracking number</label>
         <input id="ship-tracking-${bid.id}" class="dash-ship-input" name="tracking"
                type="text" maxlength="100" required placeholder="e.g. 9400111899…" autocomplete="off">
         <button class="button button-primary dash-mark-shipped-btn" type="submit">Mark as shipped</button>
       </form>`
    : "";

  const markDeliveredBtn = isAccepted && !shipment && job.status === "in_progress"
    ? `<button class="button button-primary dash-mark-delivered-btn" style="margin-top:0.75rem">Mark as delivered</button>`
    : "";
  const awaitingLabel = isAccepted && AWAITING_CONFIRMATION.includes(job.status)
    ? `<p class="dash-bid-note-display" style="margin-top:0.75rem">Awaiting buyer confirmation</p>`
    : "";

  const card = document.createElement("article");
  card.className = "dash-job-card";

  card.innerHTML = `
    <div class="dash-job-header">
      <div class="dash-job-top">
        ${jobStatusHTML(job.status, STATUS_LABEL, STATUS_CLASS, JOB_STATUS_ICON)}
        ${isAccepted ? `<span class="dash-accepted-badge">Your bid accepted</span>` : ""}
        <span class="dash-job-date">${fmtDate(bid.created_at)}</span>
      </div>
      <h3 class="dash-job-title">${safeText(job.title || "Commission")}</h3>
      <div class="dash-job-meta">
        <span>${fcIcon("banknote")}Your bid: <strong>$${safeText(String(bid.price))}</strong></span>
        <span>${fcIcon("clock")}${safeText(String(bid.days_estimate))}d timeline</span>
        ${bid.specialty ? `<span class="dash-chip">${safeText(specialtyLabel)}</span>` : ""}
      </div>
      ${bid.note ? `<p class="dash-bid-note-display">"${safeText(bid.note)}"</p>` : ""}
      ${shipBlock}
      ${payoutBlock}
      ${downloadBtn}${markDeliveredBtn}${shipForm}${awaitingLabel}
    </div>
  `;

  card.querySelector(".dash-download-btn")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    const url = await window.db.signedUrl(job.file_url);
    btn.disabled = false;
    if (!url) { showToast("Download not available yet"); return; }
    window.open(url, "_blank", "noopener,noreferrer");
  });

  card.querySelector(".dash-ship-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const btn = form.querySelector(".dash-mark-shipped-btn");
    const carrier = form.carrier.value.trim();
    const tracking = form.tracking.value.trim();
    if (!carrier || !tracking) {
      showToast("Carrier and tracking number are both required");
      return;
    }

    btn.disabled = true;
    btn.textContent = "Saving…";
    const { error } = await window.db.markShipped(job.id, carrier, tracking);
    if (error) {
      btn.disabled = false;
      btn.textContent = "Mark as shipped";
      // Surface the server's own message — mark-shipped returns specific ones
      // for a job that has already moved on or was never paid for.
      showToast(error.message || "Error — please try again");
      return;
    }

    form.replaceWith(Object.assign(document.createElement("p"), {
      className: "dash-bid-note-display",
      style: "margin-top:0.75rem",
      textContent: "Awaiting buyer confirmation",
    }));
    setJobStatus(card.querySelector(".job-status"), "shipped",
                 STATUS_LABEL, STATUS_CLASS, JOB_STATUS_ICON);
    window.posthog?.capture("job_shipped", { job_id: job.id });
    showToast("Marked as shipped — the buyer has been emailed the tracking number.");
  });

  if (isAccepted && job.status === "in_progress") {
    card.querySelector(".dash-mark-delivered-btn")?.addEventListener("click", async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      btn.textContent = "Marking…";
      const { error } = await window.db.updateJobStatus(job.id, "delivered");
      if (error) {
        btn.disabled = false;
        btn.textContent = "Mark as delivered";
        showToast("Error — please try again");
      } else {
        btn.replaceWith(Object.assign(document.createElement("p"), {
          className: "dash-bid-note-display",
          style: "margin-top:0.75rem",
          textContent: "Awaiting buyer confirmation",
        }));
        setJobStatus(card.querySelector(".job-status"), "delivered",
                     STATUS_LABEL, STATUS_CLASS, JOB_STATUS_ICON);
        showToast("Job marked as delivered. Awaiting buyer confirmation.");
      }
    });
  }

  return card;
}

// ── Video job card (server-tracked reconstruction, no tab-open needed) ───────

const VIDEO_JOB_STATUS_LABEL = {
  running: "Processing",
  complete: "Ready",
  complete_with_warnings: "Ready (with warnings)",
  failed: "Failed",
  stalled: "Stalled",
};

const VIDEO_JOB_STATUS_ICON = {
  running:                "hourglass",
  complete:               "circle-check",
  complete_with_warnings: "triangle-alert",
  failed:                 "circle-x",
  stalled:                "circle-pause",
};

const VIDEO_JOB_STATUS_CLASS = {
  running: "active",
  complete: "done",
  complete_with_warnings: "done",
  failed: "quote",
  stalled: "quote",
};

function buildVideoJobCard(job) {
  const isReady = job.status === "complete" || job.status === "complete_with_warnings";
  const pct = Math.round(job.pct || 0);

  const card = document.createElement("article");
  card.className = "dash-job-card";

  const progressLine = job.status === "running"
    ? `<p class="dash-job-meta">${safeText(job.stage_label || "Working")} — ${pct}%</p>`
    : "";
  const errorLine = job.error_message
    ? `<p class="dash-bid-note-display">${safeText(job.error_message)}</p>`
    : "";
  // One action, and it opens the create page rather than the file directly.
  // A dashboard button can hand over a download; it cannot hand over the flow
  // that routes a model to makers, and that flow is the whole marketplace. The
  // create page carries both and now works with or without a preview, so this
  // is gated on stl_path alone — never on glb_path, which was null for run
  // fc-044b6368 and would otherwise strand a finished model behind a missing
  // thumbnail.
  const openBtn = isReady && job.stl_path
    ? `<a href="create.html?videoJob=${encodeURIComponent(job.id)}" class="button button-primary" style="margin-top:0.75rem;display:inline-block">Open model →</a>`
    : "";

  card.innerHTML = `
    <div class="dash-job-header">
      <div class="dash-job-top">
        ${jobStatusHTML(job.status, VIDEO_JOB_STATUS_LABEL,
                        VIDEO_JOB_STATUS_CLASS, VIDEO_JOB_STATUS_ICON)}
        <span class="dash-job-date">${fmtDate(job.created_at)}</span>
      </div>
      <h3 class="dash-job-title">Video reconstruction — ${safeText(job.tier)}</h3>
      <div class="dash-job-meta">
        ${job.score != null ? `<span>Score ${safeText(String(job.score))}/100${job.badge ? ` (${safeText(job.badge)})` : ""}</span>` : ""}
      </div>
      ${progressLine}
      ${errorLine}
      ${openBtn}
    </div>
  `;

  return card;
}

// ── Maker subscription status (Phase 5) ───────────────────────────────────────
// isActiveMakerSub is defined in db.js and shared with makers.js — see the
// comment there for why this is a display predicate only. Nothing here
// decides whether a bid is actually accepted; the `bids_require_subscription`
// trigger (migration 20260812010000) does that server-side and does not read
// this status line.

function fmtSubDate(iso) {
  if (!iso) return null;
  return new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

// Same three states as makers.js's status bar: legacy (grandfathered, no
// Stripe customer, so no Manage billing button — create-billing-portal 404s
// that account on purpose), an active paid plan, or no subscription at all
// (a maker who has bid but never subscribed, or a browsing account that has
// not placed a bid yet — "View plans" routes to makers.html#plans, the same
// anchor the database trigger's own error hint points at).
async function renderMakerSubStatus(user) {
  const bar = document.getElementById("dash-sub-status");
  const line = document.getElementById("dash-sub-line");
  const creditsLine = document.getElementById("dash-sub-credits");
  const manageBtn = document.getElementById("dash-manage-billing-btn");
  const plansLink = document.getElementById("dash-view-plans-link");
  if (!bar) return;

  if (!user) { bar.hidden = true; return; }

  const sub = await window.db.getMakerSubscription(user.id);

  if (!sub) {
    if (line) line.textContent = "No maker plan yet.";
    if (creditsLine) creditsLine.textContent = "";
    if (manageBtn) manageBtn.hidden = true;
    if (plansLink) plansLink.hidden = false;
    bar.hidden = false;
    return;
  }

  const label = { hobby: "Hobby", shop: "Shop", studio: "Studio" }[sub.plan] || sub.plan;

  if (sub.plan === "legacy") {
    if (line) line.textContent = "Legacy plan — bidding is free for your account, no subscription required.";
    if (manageBtn) manageBtn.hidden = true;
    if (plansLink) plansLink.hidden = true;
  } else if (isActiveMakerSub(sub)) {
    const date = fmtSubDate(sub.current_period_end);
    if (line) {
      line.textContent = sub.cancel_at_period_end && date
        ? `${label} plan — ends ${date}`
        : date
          ? `${label} plan — renews ${date}`
          : `${label} plan — active`;
    }
    if (manageBtn) manageBtn.hidden = false;
    if (plansLink) plansLink.hidden = true;
  } else {
    if (line) line.textContent = `${label} plan — not active (${sub.status})`;
    if (manageBtn) manageBtn.hidden = false;
    if (plansLink) plansLink.hidden = true;
  }

  const balance = await window.db.getCreditBalance(user.id);
  if (creditsLine) {
    creditsLine.textContent = `${balance} model credit${balance === 1 ? "" : "s"} remaining`;
  }

  bar.hidden = false;
}

// Four states, and the difference between the last two matters to a maker who
// is waiting: "we haven't got your details" is their move, "Stripe is checking
// your details" is not. Collapsing them into one "not ready yet" is how support
// questions get created.
//
// These booleans are a MIRROR of Stripe's answer (migration 034) and are never
// the authority — the bid gate asks the database. So this can be optimistic and
// slightly stale without any risk beyond a confusing line of copy, which is why
// create-connect-onboarding refreshes it on every visit.
async function renderMakerPayoutStatus(user) {
  const bar = document.getElementById("payouts");
  const line = document.getElementById("dash-payout-line");
  const note = document.getElementById("dash-payout-note");
  const setupBtn = document.getElementById("dash-payout-setup-btn");
  const country = document.getElementById("dash-payout-country");
  if (!bar) return;

  if (!user) { bar.hidden = true; return; }

  const { data: acct } = await window.db.getPayoutAccount(user.id);

  if (!acct) {
    if (line) line.textContent = "Payouts aren't set up yet.";
    if (note) note.textContent = "Buyers pay FotosCraft, and we pay you when they confirm delivery. Stripe handles the details — pick where you're paid, it can't be changed later.";
    if (country) country.hidden = false;
    if (setupBtn) { setupBtn.hidden = false; setupBtn.textContent = "Set up payouts"; }
  } else if (!acct.details_submitted) {
    if (line) line.textContent = "Payout setup is unfinished.";
    if (note) note.textContent = "Stripe still needs a few details before you can be paid.";
    if (country) country.hidden = true;
    if (setupBtn) { setupBtn.hidden = false; setupBtn.textContent = "Finish setup"; }
  } else if (!acct.payouts_enabled) {
    if (line) line.textContent = "Stripe is reviewing your details.";
    // Stripe's own words, when it gave any. Rendered via textContent — this
    // string comes from an upstream API and is not ours to trust as markup.
    if (note) {
      note.textContent = acct.disabled_reason
        ? `Stripe says: ${acct.disabled_reason}`
        : "This usually takes a few minutes. You'll be able to bid as soon as it clears.";
    }
    if (country) country.hidden = true;
    if (setupBtn) { setupBtn.hidden = false; setupBtn.textContent = "Check status"; }
  } else {
    if (line) line.textContent = "Payouts are active.";
    if (note) note.textContent = "You'll receive the full price you quote. Payment is released when the buyer confirms delivery, or automatically 14 days after you mark a job sent.";
    if (country) country.hidden = true;
    if (setupBtn) { setupBtn.hidden = false; setupBtn.textContent = "Payout settings"; }
  }

  bar.hidden = false;
}

// Both "set up" and "payout settings" are the same call — the function decides
// whether the maker needs onboarding or their Express dashboard, because only
// the server knows the account's real state.
async function openPayoutSetup(btn) {
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = "Opening…";
  const country = document.getElementById("dash-payout-country");
  const { data, error } = await window.db.startPayoutSetup(
    country && !country.hidden ? country.value : null
  );
  if (error || !data?.url) {
    btn.disabled = false;
    btn.textContent = label;
    showToast(error?.message || "Could not open payout setup");
    return;
  }
  // Same-tab, deliberately: Stripe's onboarding sends the maker back to
  // return_url when they finish, and that round trip only works if they were
  // never in a popup the browser may have blocked.
  window.location.href = data.url;
}

async function openMakerBillingPortal(btn) {
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = "Opening…";
  try {
    const session = await window.db._client.auth.getSession();
    const token = session.data?.session?.access_token;
    if (!token) throw new Error("Not signed in — please reload and try again.");
    const cfg = window.FC_CONFIG || window.PB_CONFIG || {};
    if (!cfg.supabaseUrl) throw new Error("Payments are not configured.");
    const res = await fetch(`${cfg.supabaseUrl}/functions/v1/create-billing-portal`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 404) throw new Error("No billing account yet — subscribe to a plan first.");
    if (!res.ok || !data.url) throw new Error(data.error || `Could not open billing (${res.status})`);
    window.location.href = data.url;
  } catch (err) {
    btn.disabled = false;
    btn.textContent = label;
    showToast(err.message || "Could not open billing.");
  }
}

// ── Tab switching ─────────────────────────────────────────────────────────────

function switchTab(tab) {
  document.querySelectorAll(".dash-tab").forEach((el) => {
    el.classList.toggle("is-active", el.dataset.tab === tab);
    el.setAttribute("aria-selected", el.dataset.tab === tab ? "true" : "false");
  });
  document.getElementById("tab-commissions").hidden = tab !== "commissions";
  document.getElementById("tab-bids").hidden = tab !== "bids";
  document.getElementById("tab-video-jobs").hidden = tab !== "video-jobs";
  // Two of the three panels are `hidden` at render time, and getTotalLength()
  // on an unrendered element is 0 — so those marks were never measured. Now
  // that this panel is laid out, they can be.
  window.FigureSheet?.draw?.(document.getElementById(`tab-${tab}`));
}

// ── Toast ─────────────────────────────────────────────────────────────────────


// ── Init ──────────────────────────────────────────────────────────────────────

document.addEventListener("DOMContentLoaded", async () => {
  // Check for payment success redirect
  const params = new URLSearchParams(location.search);
  if (params.get("payment") === "success") {
    // Maker notification is sent by the Stripe webhook (stripe-webhook edge function)
    showToast("Payment confirmed! Your commission is now in progress.");
    history.replaceState({}, "", location.pathname);
  }

  // Tab click handlers
  document.querySelectorAll(".dash-tab").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });

  const LOADING_IDS = ["commissions-loading", "bids-loading", "video-jobs-loading"];
  const SIGNED_OUT_COPY = "Sign in to see this.";

  const manageBillingBtn = document.getElementById("dash-manage-billing-btn");
  if (manageBillingBtn) {
    manageBillingBtn.addEventListener("click", () => openMakerBillingPortal(manageBillingBtn));
  }

  const payoutSetupBtn = document.getElementById("dash-payout-setup-btn");
  if (payoutSetupBtn) {
    payoutSetupBtn.addEventListener("click", () => openPayoutSetup(payoutSetupBtn));
  }

  // Stripe sends the maker back to #payouts when onboarding finishes, and to
  // ...#payouts&refresh=1 when the single-use link expired mid-flow. Either way
  // the bids tab is the one that has the bar on it — landing on Commissions
  // after a KYC round trip reads as "did that work?".
  if (location.hash === "#payouts") switchTab("bids");

  function setSignedOutState() {
    LOADING_IDS.forEach((id) => {
      const el = document.getElementById(id);
      if (!el) return;
      if (!el.dataset.loadingCopy) el.dataset.loadingCopy = el.textContent;
      el.textContent = SIGNED_OUT_COPY;
      el.hidden = false;
    });
    const subBar = document.getElementById("dash-sub-status");
    if (subBar) subBar.hidden = true;
    const payoutBar = document.getElementById("payouts");
    if (payoutBar) payoutBar.hidden = true;
  }

  function clearSignedOutState() {
    LOADING_IDS.forEach((id) => {
      const el = document.getElementById(id);
      if (el?.dataset.loadingCopy) el.textContent = el.dataset.loadingCopy;
    });
  }

  // Auth guard — require sign-in to see dashboard
  if (window.auth) {
    // Both onAuthChange and requireAuth below are wired to load(), and Supabase
    // fires more than one auth event per sign-in, so load() gets called several
    // times over. Keeping both registrations is deliberate — either one alone
    // has a path where the tabs never leave their loading copy — so instead the
    // overlapping calls collapse here into one round of queries.
    let loading = false;
    const load = async () => {
      if (loading) return;
      loading = true;
      try {
        await loadOnce();
      } finally {
        loading = false;
      }
    };

    const loadOnce = async () => {
      const user = window.auth.getUser();
      if (!user) {
        // The three tabs otherwise sit on "Loading your commissions…" forever
        // behind the sign-in dialog — a spinner for work that will never start.
        // Say what is actually true instead.
        setSignedOutState();
        window.auth.requireAuth(load);
        return;
      }
      clearSignedOutState();
      renderMakerSubStatus(user);
      renderMakerPayoutStatus(user);

      // load() can run more than once for a single sign-in — Supabase emits both
      // INITIAL_SESSION and SIGNED_IN. Every grid below appends, so without this
      // the same commission renders two or three times (and worse the longer the
      // page lives), which reads as duplicate orders on the screen where the
      // buyer is about to pay.
      ["commissions-grid", "bids-grid", "video-jobs-grid"].forEach((id) => {
        document.getElementById(id)?.replaceChildren();
      });

      // All three tabs at once. They share no data — one reads jobs the user
      // owns, one reads bids the user placed, one reads their reconstructions —
      // but they used to be awaited one after another, so first paint was as
      // deep as the three added together. getMyJobs and getBidsByBidder are
      // each internally two levels deep (a read, then the scoped shipment/file
      // reads that depend on its ids), so serially this page was five network
      // waits from sign-in; concurrently it is two.
      //
      // This is scheduling only. Each call is the same query with the same
      // scope as before — nothing is merged, no filter is dropped, and in
      // particular the three scoped reads inside getBidsByBidder stay exactly
      // as they are (see the comment at db.js:214 for why they are not one
      // embed). Rendering stays in the original order below.
      const [
        { data: jobs, error: jobErr },
        { data: bids, error: bidErr },
        { data: videoJobs, error: videoJobErr },
      ] = await Promise.all([
        window.db.getMyJobs(user.id),
        window.db.getBidsByBidder(user.id),
        window.db.getMyVideoJobs(user.id),
      ]);

      // Load buyer commissions
      const commissionsGrid = document.getElementById("commissions-grid");
      const commissionsEmpty = document.getElementById("commissions-empty");
      const commissionsLoading = document.getElementById("commissions-loading");

      if (commissionsLoading) commissionsLoading.hidden = true;

      if (jobErr || !jobs || jobs.length === 0) {
        if (commissionsEmpty) commissionsEmpty.hidden = false;
      } else {
        if (commissionsEmpty) commissionsEmpty.hidden = true;
        jobs.forEach((job) => {
          const card = buildJobCard(job);
          commissionsGrid.appendChild(card);
        });
        window.FigureSheet?.draw?.(commissionsGrid);
      }

      // Load maker bids
      const bidsGrid = document.getElementById("bids-grid");
      const bidsEmpty = document.getElementById("bids-empty");
      const bidsLoading = document.getElementById("bids-loading");

      if (bidsLoading) bidsLoading.hidden = true;

      if (bidErr || !bids || bids.length === 0) {
        if (bidsEmpty) bidsEmpty.hidden = false;
      } else {
        if (bidsEmpty) bidsEmpty.hidden = true;
        bids.forEach((bid) => {
          const card = buildMakerBidCard(bid);
          bidsGrid.appendChild(card);
        });
        window.FigureSheet?.draw?.(bidsGrid);
      }

      // Load video reconstruction jobs
      const videoJobsGrid = document.getElementById("video-jobs-grid");
      const videoJobsEmpty = document.getElementById("video-jobs-empty");
      const videoJobsLoading = document.getElementById("video-jobs-loading");

      if (videoJobsLoading) videoJobsLoading.hidden = true;

      if (videoJobErr || !videoJobs || videoJobs.length === 0) {
        if (videoJobsEmpty) videoJobsEmpty.hidden = false;
      } else {
        if (videoJobsEmpty) videoJobsEmpty.hidden = true;
        videoJobs.forEach((job) => {
          const card = buildVideoJobCard(job);
          videoJobsGrid.appendChild(card);
        });
        window.FigureSheet?.draw?.(videoJobsGrid);
      }
    };

    // Wait for auth to restore session before loading
    const user = window.auth.getUser();
    if (user) {
      load();
    } else {
      window.auth.onAuthChange((u) => { if (u) load(); });
      // If still no user after a short grace period, open sign-in. This path
      // skips load(), so the tabs never leave their loading copy on their own.
      setTimeout(() => {
        if (window.auth.getUser()) return;
        setSignedOutState();
        window.auth.requireAuth(load);
      }, 400);
    }
  }
});
