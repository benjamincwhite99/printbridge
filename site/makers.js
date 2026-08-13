// SEED_JOBS, STATUS_LABEL, STATUS_CLASS, isActiveMakerSub, safeText, daysAgo defined in db.js / app.js

// Cleanup hours by complexity (from real freelance benchmarks)
const CLEANUP_HOURS = { simple: 1.5, moderate: 3.0, complex: 5.0 };

// Material rate per gram at service-bureau / maker margin level
const MAT_RATE = { PLA: 0.10, PETG: 0.13, Resin: 0.42, Nylon: 0.18, NylonSLS: 1.20 };

// Rough weight estimate from complexity for quoting purposes
const COMPLEXITY_WEIGHT_G = { simple: 80, moderate: 250, complex: 650 };

// ── Maker subscriptions (Phase 5) ─────────────────────────────────────────
//
// Label and monthly credit allowance for each paid tier, mirroring PLANS in
// supabase/functions/create-subscription-checkout/index.ts. Price appears
// only as static copy on the cards in makers.html. Two sites carrying the
// same three numbers, matching this codebase's existing posture on
// duplicated pricing constants (see PLATFORM_FEE_RATE, kept in step across
// pricing.js/dashboard.js/app.js): the static site and the edge functions
// share no build step, so there is no single source either side could
// import from instead.
const MAKER_PLANS = {
  hobby:  { label: "Hobby",  credits: 10 },
  shop:   { label: "Shop",   credits: 28 },
  studio: { label: "Studio", credits: 85 },
};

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


// `subActive` decides which bid affordance renders — the suggested-bid
// number and the live "Bid on this" link for a subscribed maker, or a
// subscribe CTA for one who isn't. This is COSMETIC ONLY: the trigger behind
// every real bid insert (`bids_require_subscription`, migration
// 20260812010000) does not read this flag or anything else the browser
// computed — it calls has_active_maker_sub() itself, server-side, and
// rejects with "a maker subscription is required to bid" if that disagrees
// with what this card showed. Getting `subActive` wrong here draws the wrong
// button; it cannot grant or block an actual bid.
function makerJobCard(job, profile, subActive) {
  const sc = STATUS_CLASS[job.status] || "";
  const sl = STATUS_LABEL[job.status] || job.status;
  const complexity = job.complexity || "moderate";
  const complexityLabel = complexity.charAt(0).toUpperCase() + complexity.slice(1);

  const el = document.createElement("article");
  el.className = "maker-job-card";

  // Suggesting a number is itself a bid affordance, so it is gated the same
  // as the button below — an unsubscribed maker never sees what to bid,
  // only where to go to be able to.
  const bidBlock = subActive
    ? (() => {
        const bid = suggestBid(job, profile);
        return `
    <div class="maker-bid-row">
      <div class="maker-bid-suggest">
        <span class="maker-bid-label">Suggested bid</span>
        <span class="maker-bid-range">$${bid.low}–$${bid.high}</span>
      </div>
      <a href="marketplace.html?highlight=${encodeURIComponent(job.id)}" class="button button-primary maker-bid-btn">Bid on this</a>
    </div>`;
      })()
    : `
    <div class="maker-bid-row">
      <div class="maker-bid-suggest">
        <span class="maker-bid-label">Bidding requires a plan</span>
      </div>
      <a href="#plans" class="button button-primary maker-bid-btn">Subscribe to bid</a>
    </div>`;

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
    ${bidBlock}
  `;

  return el;
}

function renderFeed(profile, jobs, subActive) {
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
    const card = makerJobCard(job, profile, subActive);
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

// Cache of the last rendered feed so an auth change (sign in, sign out, or
// the subscription poll after a Stripe redirect) can redraw the bid
// affordance on the cards already on screen without a second job fetch.
let _feedProfile = null;
let _feedJobs = [];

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

  _feedProfile = profile;
  _feedJobs = jobs;

  const sub = await renderSubscriptionUI();
  renderFeed(profile, jobs, isActiveMakerSub(sub));
}

function showForm() {
  document.getElementById("view-register").hidden = false;
  document.getElementById("view-feed").hidden = true;
}

// ── Subscriptions (Phase 5) ────────────────────────────────────────────────
// isActiveMakerSub is defined in db.js and shared with dashboard.js — see the
// comment there for why this is a display predicate only, never the gate.

// auth.getUser() is a cached local read that is not populated until the first
// onAuthStateChange event fires; the credit bar in app.js (refreshCreditBalance)
// hits the Supabase client directly for the same reason, and this mirrors it
// so the ?sub=success poll below does not spend its early attempts reading a
// user that has not landed yet.
async function currentUser() {
  if (!window.db?._client) return null;
  const { data: { user } } = (await window.db._client.auth.getUser()) || { data: {} };
  return user || null;
}

function fmtMkDate(iso) {
  if (!iso) return null;
  return new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

// Sets each plan card's button to whichever of the three states applies.
// "Switch plan" rather than "Subscribe" once a maker is already paying for a
// different tier, because create-subscription-checkout refuses a second
// subscription outright (409 — "You already have an active subscription. Use
// Manage billing to change or cancel it") — Stripe's billing portal is the
// only place a plan change actually happens. A legacy row is deliberately
// NOT treated as "already paying" here: it carries no stripe_subscription_id,
// so checkout works normally for a grandfathered maker who wants to opt into
// a paid tier for the credit allowance.
function renderPlanCards(sub) {
  const active = isActiveMakerSub(sub);
  const payingPlan = active && sub.plan !== "legacy" ? sub.plan : null;
  document.querySelectorAll(".mk-plan-btn").forEach((btn) => {
    const planKey = btn.dataset.plan;
    btn.disabled = false;
    if (payingPlan === planKey) {
      btn.textContent = "Current plan";
      btn.dataset.mode = "current";
      btn.disabled = true;
    } else if (payingPlan) {
      btn.textContent = "Switch plan";
      btn.dataset.mode = "switch";
    } else {
      btn.textContent = "Subscribe";
      btn.dataset.mode = "subscribe";
    }
  });
}

// The credit-bar-style status line above the plan grid: current plan,
// renewal or cancellation date, and the shared credit balance. Legacy makers
// get told plainly that they're grandfathered rather than being offered a
// "Manage billing" button that can only 404 — create-billing-portal 404s any
// account with no stripe_customer_id, and a legacy row never has one.
async function renderSubStatusBar(sub, user) {
  const bar = document.getElementById("mk-sub-status");
  const line = document.getElementById("mk-sub-line");
  const creditsLine = document.getElementById("mk-sub-credits");
  const manageBtn = document.getElementById("mk-manage-billing-btn");
  if (!bar) return;

  if (!user || !sub) {
    bar.hidden = true;
    return;
  }

  const label = MAKER_PLANS[sub.plan]?.label || sub.plan;

  if (sub.plan === "legacy") {
    if (line) line.textContent = "Legacy plan — bidding is free for your account, no subscription required.";
    if (manageBtn) manageBtn.hidden = true;
  } else if (isActiveMakerSub(sub)) {
    const date = fmtMkDate(sub.current_period_end);
    if (line) {
      line.textContent = sub.cancel_at_period_end && date
        ? `${label} plan — ends ${date}`
        : date
          ? `${label} plan — renews ${date}`
          : `${label} plan — active`;
    }
    if (manageBtn) manageBtn.hidden = false;
  } else {
    if (line) line.textContent = `${label} plan — not active (${sub.status})`;
    if (manageBtn) manageBtn.hidden = false;
  }

  const balance = await window.db.getCreditBalance(user.id);
  if (creditsLine) {
    creditsLine.textContent = `${balance} model credit${balance === 1 ? "" : "s"} remaining`;
  }

  bar.hidden = false;
}

// Single entry point that reads the signed-in maker's subscription once and
// updates both pieces of UI that depend on it. Returns the row (or null) so
// callers that also need to gate the job feed do not have to fetch it again.
async function renderSubscriptionUI() {
  const user = await currentUser();
  const sub = user ? await window.db.getMakerSubscription(user.id) : null;
  renderPlanCards(sub);
  await renderSubStatusBar(sub, user);
  return sub;
}

async function handlePlanSubscribe(planKey, btn) {
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = "Redirecting…";
  try {
    const session = await window.db._client.auth.getSession();
    const token = session.data?.session?.access_token;
    if (!token) throw new Error("Not signed in — please reload and try again.");
    const cfg = window.FC_CONFIG || window.PB_CONFIG || {};
    if (!cfg.supabaseUrl) throw new Error("Payments are not configured.");
    const res = await fetch(`${cfg.supabaseUrl}/functions/v1/create-subscription-checkout`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ plan: planKey }),
    });
    const data = await res.json().catch(() => ({}));
    // The edge function already returns a maker-readable `error` for every
    // rejection that matters here — 503 ("This plan is not available yet")
    // when its Stripe price isn't configured, 409 when a subscription already
    // exists — so there is nothing status-code-specific to add on top.
    if (!res.ok || !data.url) throw new Error(data.error || `Could not start checkout (${res.status})`);
    window.location.href = data.url;
  } catch (err) {
    btn.disabled = false;
    btn.textContent = label;
    if (typeof showToast === "function") showToast(err.message || "Could not start checkout.");
  }
}

async function openBillingPortal(btn) {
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
    if (typeof showToast === "function") showToast(err.message || "Could not open billing.");
  }
}

function wireSubscriptionUI() {
  document.querySelectorAll(".mk-plan-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const action = btn.dataset.mode === "switch"
        ? () => openBillingPortal(btn)
        : () => handlePlanSubscribe(btn.dataset.plan, btn);
      if (window.auth) window.auth.requireAuth(action);
      else action();
    });
  });

  const manageBtn = document.getElementById("mk-manage-billing-btn");
  if (manageBtn) {
    manageBtn.addEventListener("click", () => {
      const action = () => openBillingPortal(manageBtn);
      if (window.auth) window.auth.requireAuth(action);
      else action();
    });
  }
}

// Coming back from Stripe. The webhook is what actually writes
// maker_subscriptions (create-subscription-checkout does none of the writes
// itself — see its header comment), and it may land either side of this
// redirect, so poll briefly rather than reading once and telling a maker who
// just paid that nothing happened. Same pattern as app.js's `?credits=success`
// handler (app.js:1170-1181) and dashboard.js's `?payment=success` handler.
function handleSubscriptionCheckoutRedirect() {
  if (new URLSearchParams(window.location.search).get("sub") !== "success") return;
  history.replaceState({}, "", location.pathname + location.hash);
  (async () => {
    for (let attempt = 0; attempt < 10; attempt++) {
      const sub = await renderSubscriptionUI();
      if (isActiveMakerSub(sub)) {
        if (_feedProfile) renderFeed(_feedProfile, _feedJobs, true);
        if (typeof showToast === "function") showToast("Subscription active — you can bid on jobs now.");
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
    if (typeof showToast === "function") showToast("Payment received — your plan will activate shortly.");
  })();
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

  wireSubscriptionUI();

  if (profile) {
    await showFeed(profile);
  } else {
    showForm();
    await renderSubscriptionUI();
  }

  // Subscription state is per-account, so it has to follow sign-in and
  // sign-out rather than being read once at load — mirrors how app.js's
  // credit bar and dashboard.js's tabs both re-run on auth change.
  if (window.auth) {
    window.auth.onAuthChange(async () => {
      const sub = await renderSubscriptionUI();
      if (_feedProfile) renderFeed(_feedProfile, _feedJobs, isActiveMakerSub(sub));
    });
  }

  handleSubscriptionCheckoutRedirect();
});
