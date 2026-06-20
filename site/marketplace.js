const SEED_JOBS = [
  {
    id: "pb-001",
    title: "Custom desk figure from reference photo",
    description: "6 inch matte resin gift print. Cleanup required around hands, robe folds, and base stability. Reference photo provided. Buyer wants smooth matte finish with a stable display base and gift-ready packaging.",
    status: "needs_cleanup",
    price_min: 180, price_max: 260,
    bids: 3,
    timeline_days: 7,
    materials: ["Resin"],
    complexity: "complex",
    region: "North America",
    created_at: "2026-06-13T14:00:00Z",
    mesh_stats: "24.6k verts / 49.3k faces",
    printability: "Needs cleanup",
    large: true,
  },
  {
    id: "pb-002",
    title: "Replacement bracket — nylon tough",
    description: "Two copies of an existing structural bracket. Needs orientation review for optimal layer strength along the load axis. FDM with nylon or PETG. Standard engineering tolerances.",
    status: "ready_to_print",
    price_min: 38, price_max: 52,
    bids: 1,
    timeline_days: 3,
    materials: ["Nylon", "PETG"],
    complexity: "simple",
    region: "North America",
    created_at: "2026-06-14T09:20:00Z",
    mesh_stats: "3.2k verts / 6.4k faces",
    printability: "Watertight STL",
  },
  {
    id: "pb-003",
    title: "Cosplay badge set — 5 pieces",
    description: "Five badge pieces with a paint-ready surface and magnet slots on the reverse. Multi-material preferred: resin for detail pieces, PLA for structural backing. 12 total across 3 character variants.",
    status: "needs_quote",
    price_min: null, price_max: null,
    bids: 0,
    timeline_days: 14,
    materials: ["Resin", "PLA"],
    complexity: "moderate",
    region: "North America",
    created_at: "2026-06-14T11:45:00Z",
    mesh_stats: null,
    printability: "Pending",
  },
  {
    id: "pb-004",
    title: "Miniature terrain tiles — 24 hex pieces",
    description: "Set of 24 interlocking hex terrain tiles for tabletop gaming. Each 60mm diameter with varied elevation. FDM PLA, no supports required. STL files are ready to slice.",
    status: "ready_to_print",
    price_min: 95, price_max: 130,
    bids: 4,
    timeline_days: 10,
    materials: ["PLA"],
    complexity: "simple",
    region: "Europe",
    created_at: "2026-06-12T16:00:00Z",
    mesh_stats: "8.4k verts / 16.8k faces per tile",
    printability: "Watertight STL",
  },
  {
    id: "pb-005",
    title: "Corporate award trophy — 8 inch",
    description: "Corporate trophy with embossed logo on the front face. PLA or resin, painted silver finish expected. Needs base stability check and logo topology cleanup from the AI draft.",
    status: "needs_cleanup",
    price_min: 75, price_max: 120,
    bids: 2,
    timeline_days: 5,
    materials: ["Resin", "PLA"],
    complexity: "moderate",
    region: "North America",
    created_at: "2026-06-13T10:30:00Z",
    mesh_stats: "18.1k verts / 36.2k faces",
    printability: "Non-manifold edges",
  },
  {
    id: "pb-006",
    title: "Prototype enclosure — Raspberry Pi 4",
    description: "FDM enclosure for a Raspberry Pi 4 with custom port cutouts and passive ventilation slots. Two-part snap-fit design. PETG for heat tolerance. Files provided, print test needed.",
    status: "ready_to_print",
    price_min: 28, price_max: 42,
    bids: 2,
    timeline_days: 4,
    materials: ["PETG"],
    complexity: "simple",
    region: "North America",
    created_at: "2026-06-14T13:15:00Z",
    mesh_stats: "5.8k verts / 11.6k faces",
    printability: "Watertight STL",
  },
  {
    id: "pb-007",
    title: "Jewelry mold set — 4 ring designs",
    description: "Four ring designs for lost-wax casting. High resolution resin required. Each ring 18mm inner diameter. Surface must be smooth enough for direct burnout casting with no post-processing sanding.",
    status: "needs_quote",
    price_min: null, price_max: null,
    bids: 1,
    timeline_days: 7,
    materials: ["Resin"],
    complexity: "complex",
    region: "Europe",
    created_at: "2026-06-13T08:00:00Z",
    mesh_stats: null,
    printability: "Pending review",
  },
  {
    id: "pb-008",
    title: "Architectural model — building facade 1:100",
    description: "1:100 scale model of a 6-story residential facade. Needs support-free orientation review. PLA or PETG. Window apertures must be clean and sharp. Two colour variants required.",
    status: "routing",
    price_min: 220, price_max: 380,
    bids: 5,
    timeline_days: 12,
    materials: ["PLA", "PETG"],
    complexity: "complex",
    region: "North America",
    created_at: "2026-06-11T14:30:00Z",
    mesh_stats: "62.4k verts / 124.8k faces",
    printability: "Watertight STL",
  },
];

const STATUS_LABEL = {
  needs_cleanup: "Needs cleanup",
  ready_to_print: "Ready to print",
  needs_quote: "Needs quote",
  routing: "Routing to makers",
};

const STATUS_CLASS = {
  needs_cleanup: "",
  ready_to_print: "ready",
  needs_quote: "quote",
  routing: "routing",
};

let jobs = [];
let activeFilter = "all";
let activeMaterial = "all";
let activeSort = "newest";
let currentJobId = null;

async function loadJobs() {
  const { data, error } = await (window.db || { getJobs: async () => ({ data: null }) })
    .getJobs({ status: activeFilter, material: activeMaterial, sort: activeSort });

  if (data) {
    // db.getJobs already applied filters when using Supabase; for local fallback it also applies them
    jobs = data;
  } else {
    // Pure fallback if db module not loaded
    jobs = [...SEED_JOBS];
    try {
      const stored = JSON.parse(localStorage.getItem("pb_jobs") || "[]");
      jobs = [...stored, ...jobs];
    } catch {}
  }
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
    list = list.sort((a, b) => b.bids - a.bids);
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

function daysAgo(iso) {
  const diff = Math.floor((Date.now() - new Date(iso)) / 86400000);
  if (diff === 0) return "Today";
  if (diff === 1) return "1 day ago";
  return `${diff} days ago`;
}

function safeText(str) {
  const d = document.createElement("div");
  d.textContent = String(str ?? "");
  return d.innerHTML;
}

function jobCard(job) {
  const el = document.createElement("article");
  el.className = "job-card";
  el.dataset.jobId = job.id;

  const sc = STATUS_CLASS[job.status] || "";
  const sl = STATUS_LABEL[job.status] || job.status;
  const rawDesc = job.description || "";
  const desc = rawDesc.length > 100 ? rawDesc.slice(0, 100) + "..." : rawDesc;

  el.innerHTML = `
    <div class="job-status${sc ? " " + sc : ""}">${sl}</div>
    <h3 class="job-card-title">${safeText(job.title)}</h3>
    <p>${safeText(desc)}</p>
    <div class="job-meta">
      <span>${priceLabel(job)}</span>
      <span>${safeText(String(job.bids ?? job.bids_count ?? 0))} bid${(job.bids ?? job.bids_count ?? 0) !== 1 ? "s" : ""}</span>
      <span>${safeText(String(job.timeline_days))}d</span>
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
    empty.textContent = "No jobs match the current filters.";
    grid.appendChild(empty);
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
  const sc = STATUS_CLASS[job.status] || "";
  const sl = STATUS_LABEL[job.status] || job.status;

  const badge = panel.querySelector(".detail-job-status");
  badge.className = `job-status${sc ? " " + sc : ""}`;
  badge.textContent = sl;

  panel.querySelector(".detail-job-title").textContent = job.title;
  panel.querySelector(".detail-job-desc").textContent = job.description;
  panel.querySelector(".detail-price").textContent = priceLabel(job);
  panel.querySelector(".detail-bids").textContent = `${job.bids} bid${job.bids !== 1 ? "s" : ""}`;
  panel.querySelector(".detail-timeline").textContent = `${job.timeline_days} days`;
  panel.querySelector(".detail-materials").textContent = job.materials.join(", ");
  panel.querySelector(".detail-complexity").textContent =
    job.complexity.charAt(0).toUpperCase() + job.complexity.slice(1);
  panel.querySelector(".detail-region").textContent = job.region;
  panel.querySelector(".detail-mesh").textContent = job.mesh_stats || "Not available";
  panel.querySelector(".detail-printability").textContent = job.printability || "Pending";
  panel.querySelector(".detail-posted").textContent = daysAgo(job.created_at);

  panel.querySelector(".bid-submitted-msg").hidden = true;
  panel.querySelector(".bid-form-wrap").hidden = false;
  panel.querySelector(".bid-form").reset();
}

async function submitBid(e) {
  e.preventDefault();
  const job = jobs.find((j) => j.id === currentJobId);
  if (!job) return;

  const doSubmit = async () => {
    const name      = document.getElementById("bid-name").value.trim() || "Anonymous";
    const price     = parseFloat(document.getElementById("bid-price").value) || 0;
    const days      = parseInt(document.getElementById("bid-days").value, 10) || 1;
    const specialty = document.getElementById("bid-specialty").value;
    const note      = document.getElementById("bid-note").value.trim();
    const user      = window.auth?.getUser();

    const bid = {
      job_id:       currentJobId,
      bidder_id:    user?.id || null,
      bidder_name:  name,
      price,
      days_estimate: days,
      specialty,
      note,
    };

    const { error } = await (window.db || { insertBid: async () => ({ error: null }) }).insertBid(bid);
    if (error) { showToast("Error submitting bid — try again"); return; }

    // Update local count
    const newCount = (job.bids_count ?? job.bids ?? 0) + 1;
    job.bids_count = newCount;
    job.bids = newCount;

    const panel = document.getElementById("job-detail");
    panel.querySelector(".bid-submitted-msg").hidden = false;
    panel.querySelector(".bid-form-wrap").hidden = true;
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

function showToast(msg) {
  const toast = document.getElementById("pb-toast");
  if (!toast) return;
  toast.textContent = msg;
  toast.classList.add("is-visible");
  setTimeout(() => toast.classList.remove("is-visible"), 2800);
}

// ── Init ──────────────────────────────────────────────────

document.addEventListener("DOMContentLoaded", async () => {
  await loadJobs();
  initFilterBar();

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
