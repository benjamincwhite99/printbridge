// FotosCraft dashboard — My Commissions (buyer) + My Bids (maker)

const STATUS_LABEL = {
  needs_quote:    "Awaiting quotes",
  needs_cleanup:  "Needs modeling",
  ready_to_print: "Print-ready",
  routing:        "Open for bids",
  in_progress:    "In progress",
  delivered:      "Delivered",
  complete:       "Complete",
};

const STATUS_CLASS = {
  needs_quote:    "quote",
  needs_cleanup:  "",
  ready_to_print: "ready",
  routing:        "routing",
  in_progress:    "active",
  delivered:      "delivered",
  complete:       "done",
};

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

  modal.innerHTML = `
    <p class="signal-label" style="margin-bottom:0.5rem">Accept bid</p>
    <h2 class="accept-title">Hire ${makerLabel}?</h2>
    <div class="accept-details">
      <div class="accept-row"><span>Commission</span><strong>${job.title}</strong></div>
      <div class="accept-row"><span>Maker</span><strong>${makerLabel}</strong></div>
      <div class="accept-row"><span>Price</span><strong>$${bid.price}</strong></div>
      <div class="accept-row"><span>Timeline</span><strong>${bid.days_estimate} day${bid.days_estimate !== 1 ? "s" : ""}</strong></div>
      ${bid.note ? `<div class="accept-row accept-note"><span>Note</span><span>${bid.note}</span></div>` : ""}
    </div>
    <p class="accept-info">Accepting locks in this maker and starts the payment process. You'll be taken to a secure checkout page.</p>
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

async function startCheckout(job, bid) {
  const cfg = window.FC_CONFIG || {};
  const fnUrl = `${cfg.supabaseUrl}/functions/v1/create-checkout-session`;

  const session = await window.db._client.auth.getSession();
  const token = session.data?.session?.access_token;

  const res = await fetch(fnUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({
      jobId: job.id,
      bidId: bid.id,
      bidderId: bid.bidder_id,
      price: bid.price,
      jobTitle: job.title,
      makerName: bid.bidder_name,
    }),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(text || "Checkout failed");
  }

  const { url } = await res.json();
  if (!url) throw new Error("No checkout URL returned");

  // Accept the bid in DB first, then redirect
  await window.db.acceptBid(job.id, bid.id, bid.bidder_id);
  window.location.href = url;
}

// ── Bid row (inside a job card) ───────────────────────────────────────────────

function buildBidRow(bid, job, isOwner) {
  const row = document.createElement("div");
  row.className = "dash-bid-row";

  const specialty = { model: "Modeler", print: "Print shop", studio: "Studio" }[bid.specialty] || bid.specialty || "";
  const acceptBtn = isOwner && job.status !== "in_progress" && job.status !== "complete"
    ? `<button class="button button-primary dash-accept-btn" data-bid-id="${bid.id}">Accept bid</button>`
    : "";
  const acceptedBadge = job.accepted_bid_id === bid.id
    ? `<span class="dash-accepted-badge">Accepted</span>`
    : "";

  row.innerHTML = `
    <div class="dash-bid-meta">
      <span class="dash-bid-maker">${bid.bidder_name}</span>
      ${specialty ? `<span class="dash-bid-specialty">${specialty}</span>` : ""}
    </div>
    <div class="dash-bid-price">$${bid.price}</div>
    <div class="dash-bid-days">${bid.days_estimate}d</div>
    ${bid.note ? `<div class="dash-bid-note">${bid.note}</div>` : ""}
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
  const sc = STATUS_CLASS[job.status] || "";
  const sl = STATUS_LABEL[job.status] || job.status;
  const bids = job.bids || [];
  const bidCount = bids.length;
  const isDelivered = job.status === "delivered";

  const card = document.createElement("article");
  card.className = "dash-job-card";

  const confirmBtn = isDelivered
    ? `<button class="button button-primary dash-confirm-btn" style="margin-top:0.75rem">Confirm delivery &amp; close job</button>`
    : "";

  card.innerHTML = `
    <div class="dash-job-header">
      <div class="dash-job-top">
        <span class="job-status${sc ? " " + sc : ""}">${sl}</span>
        <span class="dash-job-date">${fmtDate(job.created_at)}</span>
      </div>
      <h3 class="dash-job-title">${job.title}</h3>
      <div class="dash-job-meta">
        <span>${fmtPrice(job.price_min, job.price_max)}</span>
        <span>${job.timeline_days ? `${job.timeline_days}d timeline` : ""}</span>
        ${(job.materials || []).map((m) => `<span class="dash-chip">${m}</span>`).join("")}
      </div>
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

  if (isDelivered) {
    card.querySelector(".dash-confirm-btn").addEventListener("click", async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      btn.textContent = "Closing job…";
      const { error } = await window.db.updateJobStatus(job.id, "complete");
      if (error) {
        btn.disabled = false;
        btn.textContent = "Confirm delivery & close job";
        showToast("Could not update status — please try again.");
      } else {
        btn.remove();
        card.querySelector(".job-status").textContent = STATUS_LABEL.complete;
        card.querySelector(".job-status").className = `job-status ${STATUS_CLASS.complete}`;
        showToast("Job marked complete. Thanks for using FotosCraft!");
      }
    });
  }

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

  return card;
}

// ── Bid card (maker view) ─────────────────────────────────────────────────────

function buildMakerBidCard(bid) {
  const job = bid.jobs || {};
  const sc = STATUS_CLASS[job.status] || "";
  const sl = STATUS_LABEL[job.status] || (job.status || "");
  const isAccepted = job.accepted_bid_id === bid.id;
  const canDeliver = isAccepted && job.status === "in_progress";
  const fileUrl = job.file_url || null;

  const card = document.createElement("article");
  card.className = "dash-job-card";

  const downloadBtn = isAccepted && fileUrl
    ? `<a href="${fileUrl}" download class="button button-ghost dash-file-btn">Download print files</a>`
    : isAccepted
      ? `<p class="dash-no-file">Contact buyer for print files.</p>`
      : "";

  const deliverBtn = canDeliver
    ? `<button class="button button-ghost dash-deliver-btn">Mark as delivered</button>`
    : "";

  card.innerHTML = `
    <div class="dash-job-header">
      <div class="dash-job-top">
        <span class="job-status${sc ? " " + sc : ""}">${sl}</span>
        ${isAccepted ? `<span class="dash-accepted-badge">Your bid accepted</span>` : ""}
        <span class="dash-job-date">${fmtDate(bid.created_at)}</span>
      </div>
      <h3 class="dash-job-title">${job.title || "Commission"}</h3>
      <div class="dash-job-meta">
        <span>Your bid: <strong>$${bid.price}</strong></span>
        <span>${bid.days_estimate}d timeline</span>
        ${bid.specialty ? `<span class="dash-chip">${{ model: "Modeler", print: "Print shop", studio: "Studio" }[bid.specialty] || bid.specialty}</span>` : ""}
      </div>
      ${bid.note ? `<p class="dash-bid-note-display">"${bid.note}"</p>` : ""}
      ${downloadBtn}
      ${deliverBtn}
    </div>
  `;

  if (canDeliver) {
    card.querySelector(".dash-deliver-btn").addEventListener("click", async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      btn.textContent = "Saving…";
      const { error } = await window.db.updateJobStatus(job.id, "delivered");
      if (error) {
        btn.disabled = false;
        btn.textContent = "Mark as delivered";
        showToast("Could not update status — please try again.");
      } else {
        btn.textContent = "Delivered ✓";
        card.querySelector(".job-status").textContent = STATUS_LABEL.delivered;
        card.querySelector(".job-status").className = `job-status ${STATUS_CLASS.delivered}`;
      }
    });
  }

  return card;
}

// ── Tab switching ─────────────────────────────────────────────────────────────

function switchTab(tab) {
  document.querySelectorAll(".dash-tab").forEach((el) => {
    el.classList.toggle("is-active", el.dataset.tab === tab);
    el.setAttribute("aria-selected", el.dataset.tab === tab ? "true" : "false");
  });
  document.getElementById("tab-commissions").hidden = tab !== "commissions";
  document.getElementById("tab-bids").hidden = tab !== "bids";
}

// ── Toast ─────────────────────────────────────────────────────────────────────

function showToast(msg) {
  const t = document.getElementById("pb-toast");
  if (!t) return;
  t.textContent = msg;
  t.classList.add("is-visible");
  setTimeout(() => t.classList.remove("is-visible"), 3500);
}

// ── Init ──────────────────────────────────────────────────────────────────────

document.addEventListener("DOMContentLoaded", async () => {
  // Check for payment success redirect
  const params = new URLSearchParams(location.search);
  if (params.get("payment") === "success") {
    showToast("Payment confirmed! Your commission is now in progress.");
    // Fire maker notification (best-effort; Stripe webhooks are the production path)
    const jobId = params.get("job");
    if (jobId && window.db?._client) {
      window.db._client
        .from("jobs")
        .select("accepted_bid_id, file_url")
        .eq("id", jobId)
        .single()
        .then(({ data }) => {
          if (!data?.accepted_bid_id) return;
          const cfg = window.FC_CONFIG || {};
          return fetch(`${cfg.supabaseUrl}/functions/v1/notify-bid-accepted`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ jobId, bidId: data.accepted_bid_id, fileUrl: data.file_url || null }),
          });
        })
        .catch(() => {});
    }
    history.replaceState({}, "", location.pathname);
  }

  // Tab click handlers
  document.querySelectorAll(".dash-tab").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });

  // Auth guard — require sign-in to see dashboard
  if (window.auth) {
    const load = async () => {
      const user = window.auth.getUser();
      if (!user) {
        window.auth.requireAuth(load);
        return;
      }

      // Load buyer commissions
      const commissionsGrid = document.getElementById("commissions-grid");
      const commissionsEmpty = document.getElementById("commissions-empty");
      const commissionsLoading = document.getElementById("commissions-loading");

      if (commissionsLoading) commissionsLoading.hidden = true;

      const { data: jobs, error: jobErr } = await window.db.getMyJobs(user.id);
      if (jobErr || !jobs || jobs.length === 0) {
        if (commissionsEmpty) commissionsEmpty.hidden = false;
      } else {
        if (commissionsEmpty) commissionsEmpty.hidden = true;
        jobs.forEach((job) => {
          const card = buildJobCard(job);
          commissionsGrid.appendChild(card);
        });
      }

      // Load maker bids
      const bidsGrid = document.getElementById("bids-grid");
      const bidsEmpty = document.getElementById("bids-empty");
      const bidsLoading = document.getElementById("bids-loading");

      if (bidsLoading) bidsLoading.hidden = true;

      const { data: bids, error: bidErr } = await window.db.getBidsByBidder(user.id);
      if (bidErr || !bids || bids.length === 0) {
        if (bidsEmpty) bidsEmpty.hidden = false;
      } else {
        if (bidsEmpty) bidsEmpty.hidden = true;
        bids.forEach((bid) => {
          const card = buildMakerBidCard(bid);
          bidsGrid.appendChild(card);
        });
      }
    };

    // Wait for auth to restore session before loading
    const user = window.auth.getUser();
    if (user) {
      load();
    } else {
      window.auth.onAuthChange((u) => { if (u) load(); });
      // If still no user after a short grace period, open sign-in
      setTimeout(() => { if (!window.auth.getUser()) window.auth.requireAuth(load); }, 400);
    }
  }
});
