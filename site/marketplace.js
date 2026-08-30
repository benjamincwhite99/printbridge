// STATUS_LABEL, STATUS_CLASS defined in db.js / app.js

let jobs = [];
let loadError = null;
let activeFilter = "all";
let activeMaterial = "all";
let activeSort = "newest";
let currentJobId = null;

// A failure here shows an honest error, never invented commissions. The old
// version destructured `error` and then branched on `data` alone, so db.js's
// seed fallback rendered eight fabricated jobs whenever the query failed, with
// nothing on screen or in the console to say so. `makers.js` already checks
// `error` first; this is the same shape.
async function loadJobs() {
  loadError = null;
  if (!window.db) {
    console.error("[marketplace] db module not loaded");
    loadError = new Error("db unavailable");
    jobs = [];
    return;
  }
  const { data, error } = await window.db
    .getJobs({ status: activeFilter, material: activeMaterial, sort: activeSort });

  if (error) {
    console.error("[marketplace] job feed unavailable:", error.message);
    loadError = error;
    jobs = [];
    return;
  }
  // db.getJobs already applied filters when using Supabase; for the local
  // fallback it applies them too.
  jobs = data || [];
}

function filteredJobs() {
  let list = jobs.filter((j) => {
    if (activeFilter !== "all" && j.status !== activeFilter) return false;
    if (activeMaterial !== "all" && !j.materials.includes(activeMaterial)) return false;
    return true;
  });
  if (activeSort === "price_asc") {
    list = list.sort((a, b) => (a.price_min || 9999) - (b.price_min || 9999));
  } else if (activeSort === "bids_desc") {
    // `bids_count`, not `bids`. public_jobs has no `bids` column (006a projects
    // bids_count), so this read undefined on both sides, the comparator returned
    // NaN, and the sort was a no-op that looked correct only because getJobs()
    // had already ordered by bids_count server-side. It broke silently the
    // moment anything reordered the list first — and the localStorage fallback
    // rows carry bids_count too.
    list = list.sort((a, b) => (b.bids_count || 0) - (a.bids_count || 0));
  } else {
    list = list.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  }
  return list;
}

function priceLabel(job) {
  if (job.price_min && job.price_max) return `$${job.price_min}-${job.price_max}`;
  if (job.price_min) return `$${job.price_min}+`;
  return "Quote needed";
}


function jobCard(job) {
  const el = document.createElement("article");
  el.className = "job-card";
  el.dataset.jobId = job.id;

  // Rows written before titles were derived from the brief's first clause carry
  // title === description.slice(0, 65) + "...", so the card printed the same
  // sentence twice. Drop the part the title already said.
  const title = job.title || "";
  let rawDesc = job.description || "";
  const overlap = title.replace(/\.\.\.$/, "").trim();
  // Old rows end mid-word with an ellipsis; show the first clause of that.
  const displayTitle = overlap.split(/[.,;]/)[0].trim() || overlap;
  if (overlap && rawDesc.startsWith(overlap)) {
    rawDesc = rawDesc.slice(overlap.length).replace(/^[\s,;.]+/, "");
  }
  const desc = rawDesc.length > 100 ? rawDesc.slice(0, 100) + "..." : rawDesc;

  el.innerHTML = `
    ${jobStatusHTML(job.status, STATUS_LABEL, STATUS_CLASS, JOB_STATUS_ICON)}
    <h3 class="job-card-title">${safeText(displayTitle)}</h3>
    <p>${safeText(desc)}</p>
    <div class="job-meta">
      <span>${fcIcon("banknote")}${priceLabel(job)}</span>
      <span>${safeText(String(job.bids ?? job.bids_count ?? 0))} bid${(job.bids ?? job.bids_count ?? 0) !== 1 ? "s" : ""}</span>
      <span>${job.timeline_days ? `${fcIcon("clock")}${safeText(String(job.timeline_days))}d` : ""}</span>
      ${(job.materials || []).map((m) => `<span>${safeText(m)}</span>`).join("")}
    </div>
    <button class="job-view-btn">View details</button>
  `;

  el.querySelector(".job-view-btn").addEventListener("click", (e) => {
    e.stopPropagation();
    openDetail(job.id);
  });
  el.addEventListener("click", () => openDetail(job.id));

  return el;
}

async function renderJobs(animate) {
  const grid = document.getElementById("job-grid");
  if (!grid) return;
  grid.innerHTML = "";

  // Re-fetch from DB when filters change (non-animate path = filter change)
  if (!animate) await loadJobs();

  const list = filteredJobs();
  if (!list.length) {
    const empty = document.createElement("p");
    empty.className = "no-jobs-msg";
    // Three distinct states, because they ask for three different reactions:
    // the feed is down (retry), the filters exclude everything (clear them), or
    // nothing has been posted yet (which is what most first visitors will see
    // at launch, and blaming filters nobody set reads as a broken page).
    const filtered = activeFilter !== "all" || activeMaterial !== "all";
    // Fixed strings, no interpolation — safe to build as markup so each can
    // carry the same mark the makers feed uses for its own empty state.
    if (loadError) {
      empty.innerHTML = `${fcIcon("triangle-alert")}<span>Couldn't load commissions just now. Refresh to try again.</span>`;
    } else if (filtered) {
      empty.innerHTML = `${fcIcon("search")}<span>No jobs match the current filters.</span>`;
    } else {
      empty.innerHTML = `${fcIcon("inbox")}<span>No open commissions yet. New ones appear here as buyers post them.</span>`;
    }
    grid.appendChild(empty);
    window.FigureSheet?.draw?.(empty);
    return;
  }

  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  list.forEach((job, i) => {
    const card = jobCard(job);
    if (animate && !reduced) {
      card.classList.add("reveal");
      card.style.setProperty("--reveal-delay", `${i * 0.055}s`);
    } else {
      card.classList.add("reveal", "is-visible");
    }
    grid.appendChild(card);
  });
  window.FigureSheet?.draw?.(grid);

  if (animate && !reduced) {
    const io = new IntersectionObserver(
      (entries) => {
        entries.forEach((e) => {
          if (e.isIntersecting) {
            e.target.classList.add("is-visible");
            io.unobserve(e.target);
          }
        });
      },
      { threshold: 0.08 }
    );
    grid.querySelectorAll(".reveal:not(.is-visible)").forEach((el) => io.observe(el));
  }

  document.getElementById("job-count").textContent = `${list.length} job${list.length !== 1 ? "s" : ""}`;
}

// ── Detail panel ──────────────────────────────────────────

function openDetail(jobId) {
  const job = jobs.find((j) => j.id === jobId);
  if (!job) return;
  currentJobId = jobId;
  populateDetail(job);
  document.getElementById("job-detail").classList.add("is-open");
  document.getElementById("detail-overlay").classList.add("is-open");
  document.body.style.overflow = "hidden";
}

function closeDetail() {
  document.getElementById("job-detail").classList.remove("is-open");
  document.getElementById("detail-overlay").classList.remove("is-open");
  document.body.style.overflow = "";
  currentJobId = null;
}

function populateDetail(job) {
  const panel = document.getElementById("job-detail");

  setJobStatus(panel.querySelector(".detail-job-status"), job.status,
               STATUS_LABEL, STATUS_CLASS, JOB_STATUS_ICON);

  panel.querySelector(".detail-job-title").textContent = job.title;
  panel.querySelector(".detail-job-desc").textContent = job.description;
  panel.querySelector(".detail-price").textContent = priceLabel(job);
  panel.querySelector(".detail-bids").textContent = `${job.bids_count} bid${job.bids_count !== 1 ? "s" : ""}`;
  // `timeline_days` is nullable and only the UI hard-codes a default, so a row
  // inserted straight through the API renders "null days" without this.
  panel.querySelector(".detail-timeline").textContent =
    job.timeline_days ? `${job.timeline_days} days` : "Not specified";
  panel.querySelector(".detail-materials").textContent = job.materials.join(", ");
  panel.querySelector(".detail-complexity").textContent =
    job.complexity.charAt(0).toUpperCase() + job.complexity.slice(1);
  panel.querySelector(".detail-region").textContent = job.region;
  panel.querySelector(".detail-mesh").textContent = job.mesh_stats || "Not available";
  panel.querySelector(".detail-printability").textContent = job.printability || "Pending";
  panel.querySelector(".detail-posted").textContent = daysAgo(job.created_at);

  panel.querySelector(".bid-form").reset();
  applyBidState("form");
}

// ── Bidding gate ──────────────────────────────────────────
//
// The maker's profile name is the identity on the bid, so bidding needs a
// profile. This is the friendly half of the gate — migration 008's trigger is
// the enforcing half, because bids go straight to PostgREST and anything the
// browser decides is only a suggestion.

let makerProfile = null;   // the signed-in user's maker_profiles row, or null
let ownJobIds = new Set();  // ids of commissions the signed-in user posted

// `public_jobs` deliberately carries no `owner_id` — migration 006b dropped the
// world-readable `jobs` policy precisely because it leaked columns wholesale, so
// the browse feed cannot say who owns a row and must not start. The buyer's own
// job ids are already theirs to read, so ask for those instead and match on id.
async function refreshOwnJobIds() {
  const user = window.auth?.getUser();
  if (!user || !window.db?.isCloud) { ownJobIds = new Set(); return ownJobIds; }
  const { data, error } = await window.db.getMyJobIds(user.id);
  ownJobIds = error || !data ? new Set() : new Set(data.map((j) => j.id));
  return ownJobIds;
}

async function refreshMakerProfile() {
  const user = window.auth?.getUser();
  // Only a real DB row counts. db.getMakerProfile falls back to localStorage
  // when given no user id, and a stale local profile would show the bid form
  // to someone the trigger is about to turn away.
  const { data } = user && window.db?.isCloud
    ? await window.db.getMakerProfile(user.id)
    : { data: null };
  makerProfile = data?.name ? data : null;
  return makerProfile;
}

// "form" | "gate" | "own" | "submitted" — exactly one panel is visible.
function applyBidState(state) {
  const panel = document.getElementById("job-detail");
  if (!panel) return;
  const user = window.auth?.getUser();
  // Own-commission wins over the profile gate: telling a buyer to set up a maker
  // profile so they can bid on their own job is the wrong instruction entirely.
  if (state === "form" && user && currentJobId && ownJobIds.has(currentJobId)) state = "own";
  else if (state === "form" && user && !makerProfile) state = "gate";

  panel.querySelector(".bid-form-wrap").hidden    = state !== "form";
  panel.querySelector(".bid-gate-msg").hidden     = state !== "gate";
  panel.querySelector(".bid-own-msg").hidden      = state !== "own";
  panel.querySelector(".bid-submitted-msg").hidden = state !== "submitted";

  const nameField = document.getElementById("bid-name");
  if (nameField) {
    nameField.value = makerProfile?.name || (user ? "" : "Sign in to bid");
  }
}

async function submitBid(e) {
  e.preventDefault();
  const job = jobs.find((j) => j.id === currentJobId);
  if (!job) return;

  const doSubmit = async () => {
    // Re-read rather than trust the cached copy: they may have just signed in,
    // or set the profile up in another tab off the gate's CTA.
    if (!(await refreshMakerProfile())) {
      applyBidState("gate");
      showToast("Set up your maker profile first");
      return;
    }

    const price     = parseFloat(document.getElementById("bid-price").value) || 0;
    const days      = parseInt(document.getElementById("bid-days").value, 10) || 1;
    const specialty = document.getElementById("bid-specialty").value;
    const note      = document.getElementById("bid-note").value.trim();
    const user      = window.auth?.getUser();

    // No bidder_name: it is derived from maker_profiles by a trigger
    // (migration 008) and anything sent here is discarded.
    const bid = {
      job_id:       currentJobId,
      bidder_id:    user?.id || null,
      price,
      days_estimate: days,
      specialty,
      note,
    };

    const { error } = await (window.db || { insertBid: async () => ({ error: null }) }).insertBid(bid);
    if (error) {
      // The trigger's message is the useful one when it fires.
      const msg = error.message || "";
      // Migration 030: bid inserts can require an active maker subscription.
      // Whether the gate is armed is a live toggle the client is deliberately
      // unable to read up front (platform_flags is unreadable by anon and
      // authenticated on purpose, so nobody outside can tell when the paywall
      // is off) — this catch is the only place a blocked maker ever learns
      // why, so it has to land them on the plans, not just name the problem.
      // Checked ahead of /maker profile/i on purpose: "maker subscription" is
      // close enough in wording that it's worth staying first in line rather
      // than trusting the two phrases never collide.
      if (/maker subscription is required/i.test(msg)) {
        showToast("A maker subscription is required to bid — opening plans");
        // A new tab keeps whatever they typed into the bid form, so try that
        // first. But this runs AFTER an await, which is past the point a
        // browser still counts the click as a user gesture, so the popup
        // blocker may well refuse it — and a blocked tab is the worst outcome
        // here: the toast says "opening plans", nothing opens, and the one
        // message that could turn a blocked bid into a subscription is lost.
        //
        // `noopener` is deliberately NOT passed. Per spec window.open returns
        // null WHENEVER noopener is set, success or not, so with it there is no
        // way to tell "blocked" from "opened" and the fallback below would fire
        // on every call and double-navigate. The destination is same-origin and
        // static, so there is nothing for an opener reference to abuse.
        const tab = window.open("makers.html#plans", "_blank");
        if (!tab) window.location.href = "makers.html#plans";
        return;
      }
      if (/maker profile/i.test(msg)) {
        showToast("Set up your maker profile first");
        applyBidState("gate");
        return;
      }
      // Migration 010: one bid per maker per job, one bid per minute overall.
      // Both surface as raw Postgres errors, which say nothing useful.
      showToast(
        /bids_one_per_maker_per_job|duplicate key/i.test(msg) ? "You've already bid on this job"
        : /one bid per minute/i.test(msg)                     ? "One bid per minute — try again shortly"
        : "Error submitting bid — try again"
      );
      return;
    }

    window.posthog?.capture("bid_placed", { job_id: currentJobId });

    // Update local count
    const newCount = (job.bids_count ?? job.bids ?? 0) + 1;
    job.bids_count = newCount;
    job.bids = newCount;

    const panel = document.getElementById("job-detail");
    applyBidState("submitted");
    panel.querySelector(".detail-bids").textContent = `${newCount} bid${newCount !== 1 ? "s" : ""}`;

    showToast("Bid submitted");
    renderJobs(false);
  };

  if (window.auth) {
    window.auth.requireAuth(doSubmit);
  } else {
    await doSubmit();
  }
}

// ── Filter bar ────────────────────────────────────────────

function initFilterBar() {
  document.querySelectorAll(".filter-pill[data-status]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".filter-pill[data-status]").forEach((b) => b.classList.remove("is-active"));
      btn.classList.add("is-active");
      activeFilter = btn.dataset.status;
      renderJobs(false);
    });
  });

  document.querySelectorAll(".filter-pill[data-material]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".filter-pill[data-material]").forEach((b) => b.classList.remove("is-active"));
      btn.classList.add("is-active");
      activeMaterial = btn.dataset.material;
      renderJobs(false);
    });
  });

  const sortEl = document.getElementById("filter-sort");
  if (sortEl) sortEl.addEventListener("change", () => { activeSort = sortEl.value; renderJobs(false); });
}

// ── Toast ─────────────────────────────────────────────────


// ── Init ──────────────────────────────────────────────────

document.addEventListener("DOMContentLoaded", async () => {
  await loadJobs();
  initFilterBar();

  // Signing in, or coming back from makers.html in another tab, has to flip
  // the gate — otherwise the panel keeps showing "Sign in to bid" to someone
  // who is now signed in with a profile.
  window.auth?.onAuthChange(async () => {
    await Promise.all([refreshMakerProfile(), refreshOwnJobIds()]);
    if (currentJobId) applyBidState("form");
  });
  await Promise.all([refreshMakerProfile(), refreshOwnJobIds()]);

  document.getElementById("detail-close").addEventListener("click", closeDetail);
  document.getElementById("detail-overlay").addEventListener("click", closeDetail);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeDetail(); });

  const bidForm = document.querySelector(".bid-form");
  if (bidForm) bidForm.addEventListener("submit", submitBid);

  renderJobs(true);

  const params = new URLSearchParams(location.search);
  const highlight = params.get("highlight");
  if (highlight) setTimeout(() => openDetail(highlight), 400);
});
