// Seed jobs (same source as marketplace.js — kept local to avoid cross-page module deps)
const SEED_JOBS = [
  {
    id: "pb-001",
    title: "Custom desk figure from reference photo",
    description: "6 inch matte resin gift print. Cleanup required around hands, robe folds, and base stability.",
    status: "needs_cleanup",
    price_min: 180, price_max: 260,
    bids: 3, timeline_days: 7,
    materials: ["Resin"], complexity: "complex", region: "North America",
    created_at: "2026-06-13T14:00:00Z",
  },
  {
    id: "pb-002",
    title: "Replacement bracket — nylon tough",
    description: "Two copies of an existing structural bracket. Orientation review for optimal layer strength.",
    status: "ready_to_print",
    price_min: 38, price_max: 52,
    bids: 1, timeline_days: 3,
    materials: ["Nylon", "PETG"], complexity: "simple", region: "North America",
    created_at: "2026-06-14T09:20:00Z",
  },
  {
    id: "pb-003",
    title: "Cosplay badge set — 5 pieces",
    description: "Five badge pieces with paint-ready surface. Multi-material: resin for detail, PLA for backing.",
    status: "needs_quote",
    price_min: null, price_max: null,
    bids: 0, timeline_days: 14,
    materials: ["Resin", "PLA"], complexity: "moderate", region: "North America",
    created_at: "2026-06-14T11:45:00Z",
  },
  {
    id: "pb-004",
    title: "Miniature terrain tiles — 24 hex pieces",
    description: "24 interlocking hex terrain tiles for tabletop gaming. 60mm diameter. No supports required.",
    status: "ready_to_print",
    price_min: 95, price_max: 130,
    bids: 4, timeline_days: 10,
    materials: ["PLA"], complexity: "simple", region: "Europe",
    created_at: "2026-06-12T16:00:00Z",
  },
  {
    id: "pb-005",
    title: "Corporate award trophy — 8 inch",
    description: "Trophy with embossed logo. Needs base stability check and logo topology cleanup from AI draft.",
    status: "needs_cleanup",
    price_min: 75, price_max: 120,
    bids: 2, timeline_days: 5,
    materials: ["Resin", "PLA"], complexity: "moderate", region: "North America",
    created_at: "2026-06-13T10:30:00Z",
  },
  {
    id: "pb-006",
    title: "Prototype enclosure — Raspberry Pi 4",
    description: "FDM enclosure with custom port cutouts and passive ventilation. Two-part snap-fit design.",
    status: "ready_to_print",
    price_min: 28, price_max: 42,
    bids: 2, timeline_days: 4,
    materials: ["PETG"], complexity: "simple", region: "North America",
    created_at: "2026-06-14T13:15:00Z",
  },
  {
    id: "pb-007",
    title: "Jewelry mold set — 4 ring designs",
    description: "Four rings for lost-wax casting. 18mm inner diameter. Surface must be smooth enough for burnout.",
    status: "needs_quote",
    price_min: null, price_max: null,
    bids: 1, timeline_days: 7,
    materials: ["Resin"], complexity: "complex", region: "Europe",
    created_at: "2026-06-13T08:00:00Z",
  },
  {
    id: "pb-008",
    title: "Architectural model — building facade 1:100",
    description: "1:100 scale residential facade. Support-free orientation review. Two colour variants required.",
    status: "routing",
    price_min: 220, price_max: 380,
    bids: 5, timeline_days: 12,
    materials: ["PLA", "PETG"], complexity: "complex", region: "North America",
    created_at: "2026-06-11T14:30:00Z",
  },
];

const STATUS_LABEL = {
  needs_cleanup:  "Needs cleanup",
  ready_to_print: "Ready to print",
  needs_quote:    "Needs quote",
  routing:        "Routing",
};

const STATUS_CLASS = {
  needs_cleanup:  "",
  ready_to_print: "ready",
  needs_quote:    "quote",
  routing:        "routing",
};

// Cleanup hours by complexity (from real freelance benchmarks)
const CLEANUP_HOURS = { simple: 1.5, moderate: 3.0, complex: 5.0 };

// Material rate per gram at service-bureau / maker margin level
const MAT_RATE = { PLA: 0.10, PETG: 0.13, Resin: 0.42, Nylon: 0.18, NylonSLS: 1.20 };

// Rough weight estimate from complexity for quoting purposes
const COMPLEXITY_WEIGHT_G = { simple: 80, moderate: 250, complex: 650 };

async function loadProfile() {
  const user = window.auth?.getUser();
  const { data } = await (window.db || { getMakerProfile: async () => ({ data: null }) })
    .getMakerProfile(user?.id || null);
  if (data) return data;
  // local fallback
  try { return JSON.parse(localStorage.getItem("pb_maker") || "null"); } catch { return null; }
}

async function saveProfile(p) {
  const user = window.auth?.getUser();
  const row = { ...p, id: user?.id || undefined };
  const { error } = await (window.db || { upsertMakerProfile: async () => ({ error: null }) })
    .upsertMakerProfile(row);
  if (error) console.warn("[makers] saveProfile:", error.message);
}

function loadJobs() {
  const jobs = [...SEED_JOBS];
  try {
    const stored = JSON.parse(localStorage.getItem("pb_jobs") || "[]");
    return [...stored, ...jobs];
  } catch { return jobs; }
}

// ── Matching ──────────────────────────────────────────────

function statusMatchesMakerType(status, type) {
  if (type === "modeler")    return ["needs_cleanup", "needs_quote"].includes(status);
  if (type === "print_shop") return ["ready_to_print", "routing"].includes(status);
  return true; // studio sees everything
}

function materialOverlap(jobMaterials, makerMaterials) {
  if (!jobMaterials || !jobMaterials.length) return true;
  // Normalise: job uses "Nylon", maker profile may have "NylonFDM" or "NylonSLS"
  const normalise = (m) => m.replace("FDM", "").replace("SLS", "");
  return jobMaterials.some((jm) =>
    makerMaterials.some((mm) => normalise(mm) === normalise(jm))
  );
}

function matchedJobs(profile) {
  return loadJobs().filter((j) =>
    statusMatchesMakerType(j.status, profile.type) &&
    materialOverlap(j.materials, profile.materials)
  );
}

// ── Bid recommendation ───────────────────────────────────

function suggestBid(job, profile) {
  const rate = profile.rate || 40;
  const complexity = job.complexity || "moderate";

  if (profile.type === "modeler") {
    // Hourly cleanup + 20% studio overhead
    const hours = CLEANUP_HOURS[complexity] || 2.5;
    const base = hours * rate * 1.2;
    return { low: Math.round(base * 0.88), high: Math.round(base * 1.22) };
  }

  if (profile.type === "print_shop") {
    if (job.price_min && job.price_max) {
      return { low: job.price_min, high: job.price_max };
    }
    // Estimate from weight + primary material
    const weightG = COMPLEXITY_WEIGHT_G[complexity] || 250;
    const mat = job.materials[0] || "PLA";
    const matCost = weightG * (MAT_RATE[mat] || 0.10);
    const base = matCost * 2.5 + 12; // 2.5× markup + setup
    return { low: Math.round(base * 0.85), high: Math.round(base * 1.3) };
  }

  // Studio: cleanup + print combined
  if (job.price_min && job.price_max) {
    return { low: job.price_min, high: job.price_max };
  }
  const weightG = COMPLEXITY_WEIGHT_G[complexity] || 250;
  const mat = job.materials[0] || "PLA";
  const matCost = weightG * (MAT_RATE[mat] || 0.10);
  const hours = CLEANUP_HOURS[complexity] || 2.5;
  const laborCost = hours * rate * 0.8;
  const base = matCost * 2.2 + laborCost + 12;
  return { low: Math.round(base * 0.88), high: Math.round(base * 1.2) };
}

// ── Rendering ─────────────────────────────────────────────

function daysAgo(iso) {
  const d = Math.floor((Date.now() - new Date(iso)) / 86400000);
  if (d === 0) return "Today";
  if (d === 1) return "1 day ago";
  return `${d} days ago`;
}

function safeText(str) {
  const d = document.createElement("div");
  d.textContent = String(str ?? "");
  return d.innerHTML;
}

function makerJobCard(job, profile) {
  const bid = suggestBid(job, profile);
  const sc = STATUS_CLASS[job.status] || "";
  const sl = STATUS_LABEL[job.status] || job.status;
  const complexity = job.complexity || "moderate";
  const complexityLabel = complexity.charAt(0).toUpperCase() + complexity.slice(1);

  const el = document.createElement("article");
  el.className = "maker-job-card";

  el.innerHTML = `
    <div class="maker-card-top">
      <div class="job-status${sc ? " " + sc : ""}">${sl}</div>
      <span class="maker-card-age">${daysAgo(job.created_at)}</span>
    </div>
    <h3 class="maker-card-title">${safeText(job.title)}</h3>
    <p class="maker-card-desc">${safeText(job.description)}</p>
    <div class="maker-card-chips">
      <span>${safeText(complexityLabel)}</span>
      <span>${safeText(String(job.timeline_days))}d timeline</span>
      ${(job.materials || []).map((m) => `<span>${safeText(m)}</span>`).join("")}
      <span>${safeText(job.region)}</span>
    </div>
    <div class="maker-bid-row">
      <div class="maker-bid-suggest">
        <span class="maker-bid-label">Suggested bid</span>
        <span class="maker-bid-range">$${bid.low}–$${bid.high}</span>
      </div>
      <a href="marketplace.html?highlight=${encodeURIComponent(job.id)}" class="button button-primary maker-bid-btn">Bid on this</a>
    </div>
  `;

  return el;
}

function renderFeed(profile) {
  const feed = document.getElementById("maker-feed");
  const empty = document.getElementById("feed-empty");
  if (!feed) return;

  feed.innerHTML = "";
  const jobs = matchedJobs(profile);

  if (!jobs.length) {
    if (empty) empty.hidden = false;
    return;
  }
  if (empty) empty.hidden = true;

  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  jobs.forEach((job, i) => {
    const card = makerJobCard(job, profile);
    if (!reduced) {
      card.classList.add("reveal");
      card.style.setProperty("--reveal-delay", `${i * 0.06}s`);
    } else {
      card.classList.add("reveal", "is-visible");
    }
    feed.appendChild(card);
  });

  if (!reduced) {
    const io = new IntersectionObserver(
      (entries) => {
        entries.forEach((e) => {
          if (e.isIntersecting) { e.target.classList.add("is-visible"); io.unobserve(e.target); }
        });
      },
      { threshold: 0.08 }
    );
    feed.querySelectorAll(".reveal:not(.is-visible)").forEach((el) => io.observe(el));
  }
}

function typeLabel(type) {
  return { modeler: "model provider", print_shop: "print shop", studio: "hybrid studio" }[type] || type;
}

function showFeed(profile) {
  document.getElementById("view-register").hidden = true;
  const feedView = document.getElementById("view-feed");
  feedView.hidden = false;

  document.getElementById("feed-greeting").textContent =
    `Welcome, ${profile.name}.`;

  const jobCount = matchedJobs(profile).length;
  document.getElementById("feed-summary").textContent =
    `${jobCount} job${jobCount !== 1 ? "s" : ""} match your profile as a ${typeLabel(profile.type)} working with ${profile.materials.join(", ")}.`;

  renderFeed(profile);
}

function showForm() {
  document.getElementById("view-register").hidden = false;
  document.getElementById("view-feed").hidden = true;
}

// ── Form submit ───────────────────────────────────────────

function handleFormSubmit(e) {
  e.preventDefault();

  const name = document.getElementById("mk-name").value.trim();
  const type = document.querySelector('input[name="mk-type"]:checked')?.value;
  const materials = [...document.querySelectorAll('input[name="mk-material"]:checked')].map((el) => el.value);
  const region = document.getElementById("mk-region").value;
  const rate = parseInt(document.getElementById("mk-rate").value, 10) || 40;

  if (!name || !type || !materials.length) {
    const err = document.getElementById("form-error");
    if (err) { err.textContent = "Please fill in your name, maker type, and at least one material."; err.hidden = false; }
    return;
  }

  const profile = { name, type, materials, region, rate_per_hour: rate, rate, created_at: new Date().toISOString() };

  const doSave = async () => {
    await saveProfile(profile);
    showFeed(profile);
  };

  if (window.auth) {
    window.auth.requireAuth(doSave);
  } else {
    doSave();
  }
}

// ── Init ──────────────────────────────────────────────────

document.addEventListener("DOMContentLoaded", async () => {
  const profile = await loadProfile();

  const editBtn = document.getElementById("btn-edit-profile");
  if (editBtn) editBtn.addEventListener("click", () => { showForm(); });

  const form = document.getElementById("maker-form");
  if (form) form.addEventListener("submit", handleFormSubmit);

  if (profile) {
    showFeed(profile);
  } else {
    showForm();
  }
});
