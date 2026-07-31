// SEED_JOBS, STATUS_LABEL, STATUS_CLASS, safeText, daysAgo defined in db.js / app.js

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
  // The column is rate_per_hour; everything downstream reads profile.rate.
  // Without this the DB round-trip silently reset every maker to $40/hr.
  if (data) return { ...data, rate: data.rate_per_hour ?? data.rate ?? 40 };
  // local fallback
  try { return JSON.parse(localStorage.getItem("pb_maker") || "null"); } catch { return null; }
}

async function saveProfile(p) {
  const user = window.auth?.getUser();
  // Send only real columns. This used to spread the whole form object, which
  // carried a `rate` key that maker_profiles does not have — so every single
  // upsert failed with PGRST204 and the table stayed empty in production while
  // profiles lived only in localStorage. That is why bids had to ask makers to
  // type their own name. Anything added to the form needs a column here.
  const row = {
    id: user?.id || undefined,
    name: p.name,
    type: p.type,
    materials: p.materials,
    region: p.region,
    rate_per_hour: p.rate_per_hour ?? p.rate ?? 40,
  };
  const { error } = await (window.db || { upsertMakerProfile: async () => ({ error: null }) })
    .upsertMakerProfile(row);
  if (error) {
    console.warn("[makers] saveProfile:", error.message);
    if (typeof showToast === "function") showToast("Couldn't save profile to cloud — please try again.");
    return false;
  }
  return true;
}

// The feed has to come from the same place the marketplace reads, or a maker is
// shown commissions that do not exist while the real ones stay hidden — which is
// exactly what SEED_JOBS + a localStorage key nothing writes any more was doing.
async function loadJobs() {
  const { data, error } = await window.db.getJobs();
  if (error) {
    // Better an honest empty feed than seed jobs a maker would waste a bid on.
    console.warn("[makers] job feed unavailable:", error.message);
    return [];
  }
  return data || [];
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

async function matchedJobs(profile) {
  const jobs = await loadJobs();
  return jobs.filter((j) =>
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

function renderFeed(profile, jobs) {
  const feed = document.getElementById("maker-feed");
  const empty = document.getElementById("feed-empty");
  if (!feed) return;

  feed.innerHTML = "";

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

async function showFeed(profile) {
  document.getElementById("view-register").hidden = true;
  const feedView = document.getElementById("view-feed");
  feedView.hidden = false;

  document.getElementById("feed-greeting").textContent =
    `Welcome, ${profile.name}.`;

  // One fetch, then both the count and the cards read the same array — asking
  // twice used to mean two round trips that could disagree.
  const jobs = await matchedJobs(profile);
  document.getElementById("feed-summary").textContent =
    `${jobs.length} job${jobs.length !== 1 ? "s" : ""} ${jobs.length === 1 ? "matches" : "match"} your profile as a ${typeLabel(profile.type)} working with ${profile.materials.join(", ")}.`;

  renderFeed(profile, jobs);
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

  const err = document.getElementById("form-error");
  const failWith = (msg) => { if (err) { err.textContent = msg; err.hidden = false; } };

  if (!name || !type || !materials.length) {
    failWith("Please fill in your name, maker type, and at least one material.");
    return;
  }
  // Matches the maker_profiles_name_len constraint. Failing here beats a
  // Postgres check violation, and beats a bid insert that inherits the name
  // and then trips the bids constraint instead.
  if (name.length > 60) {
    failWith("Keep the name to 60 characters or fewer.");
    return;
  }

  const profile = { name, type, materials, region, rate_per_hour: rate, rate };

  const doSave = async () => {
    // This name is what buyers see on every bid, so a failed save must not
    // look like a success — the maker would go bid and be turned away by the
    // trigger with no idea why.
    if (!(await saveProfile(profile))) {
      failWith("Couldn't save your profile — you won't be able to bid until it saves. Please try again.");
      return;
    }
    if (err) err.hidden = true;
    await showFeed(profile);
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
    await showFeed(profile);
  } else {
    showForm();
  }
});
