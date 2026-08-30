// ponytail: single injection point — covers all pages since app.js loads everywhere
(function () {
  const CONSENT_KEY = "fc_analytics_consent";

  function loadPosthog() {
    const s = document.createElement("script");
    s.src = "https://us-assets.i.posthog.com/static/array.js";
    s.async = true;
    s.onload = () => {
      window.posthog?.init("phc_ApHrXMm8qLz9dyWobCpX9vCqwLLoSHYyUJYUcttkVKgd", {
        api_host: "https://us.i.posthog.com",
        capture_pageview: true,
        // Each of these lazy-loads its own bundle on init: surveys.js 95KB,
        // dead-clicks 17KB, web-vitals 7KB — 119KB on every page including 404,
        // for three features nothing here uses. Pageviews and the explicit
        // capture() calls are the whole analytics surface.
        disable_surveys: true,
        capture_dead_clicks: false,
        capture_performance: false,
      });
    };
    document.head.appendChild(s);
  }

  // Consent gate: PostHog only loads after an explicit Accept, and the choice
  // (either way) is remembered so the banner shows at most once per visitor.
  function showConsentBanner() {
    const banner = document.createElement("div");
    banner.className = "consent-banner";
    banner.setAttribute("role", "region");
    banner.setAttribute("aria-label", "Analytics consent");
    banner.innerHTML = `
      <p>We use analytics to understand how FotosCraft is used. See our <a href="privacy.html">Privacy Policy</a>.</p>
      <div class="consent-actions">
        <button type="button" class="consent-btn" data-consent="decline">Decline</button>
        <button type="button" class="consent-btn consent-btn--primary" data-consent="accept">Accept</button>
      </div>
    `;
    document.body.appendChild(banner);
    requestAnimationFrame(() => banner.classList.add("is-visible"));
    banner.addEventListener("click", (e) => {
      const choice = e.target.closest("[data-consent]")?.dataset.consent;
      if (!choice) return;
      localStorage.setItem(CONSENT_KEY, choice);
      banner.classList.remove("is-visible");
      setTimeout(() => banner.remove(), 250);
      if (choice === "accept") loadPosthog();
    });
  }

  const consent = localStorage.getItem(CONSENT_KEY);
  if (consent === "accept") loadPosthog();
  else if (consent !== "decline") showConsentBanner();
})();

const page = document.body.dataset.page;

const modes = {
  video: {
    title: "Video upload",
    label: "Drop a walk-around video or browse",
    file: "MP4, MOV, or M4V",
    accept: ".mp4,.mov,.m4v",
    brief: "A 6-inch figure of my dog, smooth matte finish, on a stable display base."
  },
  model: {
    title: "Model upload",
    label: "Drop a printable model or browse",
    file: "GLB, STL, OBJ, or 3MF",
    accept: ".glb,.stl,.obj,.3mf",
    brief: "A replacement knob for my espresso machine — tough enough for daily use."
  },
};

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];

// ── Shared utils (used by dashboard.js, marketplace.js, makers.js) ────────────

function safeText(str) {
  const d = document.createElement("div");
  d.textContent = String(str ?? "");
  return d.innerHTML;
}

// Currently unwired — nothing calls this today (2026-08-08 audit). Kept on
// purpose rather than deleted: every href built from interpolated data right
// now uses encodeURIComponent() on a server-generated UUID, which is safe, but
// the first href built from a user-supplied string (a maker's portfolio link,
// a website field) needs exactly this. Reach for it there instead of assuming
// the absence of call sites means the escaping is handled elsewhere.
function safeUrl(str) {
  try {
    const u = new URL(String(str ?? ""));
    return u.protocol === "https:" ? u.href : "#";
  } catch { return "#"; }
}

function daysAgo(iso) {
  const d = Math.floor((Date.now() - new Date(iso)) / 86400000);
  if (d === 0) return "Today";
  if (d === 1) return "1 day ago";
  return `${d} days ago`;
}

function showToast(msg) {
  const toast = document.getElementById("pb-toast");
  if (!toast) return;
  toast.textContent = msg;
  toast.classList.add("is-visible");
  setTimeout(() => toast.classList.remove("is-visible"), 2800);
}

const STATUS_LABEL = {
  needs_cleanup:  "Needs cleanup",
  ready_to_print: "Ready to print",
  needs_quote:    "Needs quote",
  routing:        "Routing to makers",
  in_progress:    "In progress",
  shipped:        "Shipped",
  delivered:      "Delivered",
  complete:       "Complete",
};

const STATUS_CLASS = {
  needs_cleanup:  "",
  ready_to_print: "ready",
  needs_quote:    "quote",
  routing:        "routing",
  in_progress:    "done",
  shipped:        "done",
  delivered:      "done",
  complete:       "done",
};

// The third column of the status table. Names index FC_ICONS in icons.js; an
// unlisted status just yields no mark, because fcIcon() returns "" rather than
// throwing — a status this file has not met yet must still render its card.
const JOB_STATUS_ICON = {
  needs_cleanup:  "wrench",
  ready_to_print: "printer",
  needs_quote:    "circle-help",
  routing:        "route",
  in_progress:    "hourglass",
  shipped:        "truck",
  delivered:      "package-check",
  complete:       "circle-check",
};

// One place builds the inside of a status badge, because there are four callers
// and two of them used to be `badge.textContent = LABEL[…]` — which silently
// drops the mark. Nothing writes a badge's text directly any more; it all comes
// through here.
function jobStatusInner(status, labels, icons) {
  const label = labels[status] || status || "";
  return `${fcIcon(icons[status])}<span>${safeText(label)}</span>`;
}

function jobStatusHTML(status, labels, classes, icons) {
  const cls = classes[status] || "";
  return `<span class="job-status${cls ? " " + cls : ""}">` +
         `${jobStatusInner(status, labels, icons)}</span>`;
}

// The state modifiers a badge can carry, so re-labelling can swap the state
// without knowing what else the element is tagged with.
const STATUS_STATE_CLASSES = new Set(
  ["active", "routing", "done", "delivered", "ready", "quote"]
);

// Live re-label after an action (delivery confirmed, parcel handed over).
//
// Rebuilds the class list rather than assigning over it. The marketplace detail
// badge is `class="detail-job-status job-status"` and is found again by that
// first class on every subsequent open — a flat `badge.className = "job-status
// …"` dropped it, so opening a second job threw on a null badge. Preserving the
// unrelated classes is what keeps that panel reopenable.
//
// The re-arm is what makes the new mark draw itself instead of appearing: the
// badge is replaced in a card that has been on screen for a while, so it has
// missed the observer pass that armed everything else.
function setJobStatus(badge, status, labels, classes, icons) {
  if (!badge) return;
  const cls = classes[status] || "";
  const keep = [...badge.classList].filter(
    (c) => c !== "job-status" && !STATUS_STATE_CLASSES.has(c)
  );
  badge.className = ["job-status", ...keep, cls].filter(Boolean).join(" ");
  badge.innerHTML = jobStatusInner(status, labels, icons);
  window.FigureSheet?.draw?.(badge);
}

// ── Pricing constants (aligned with pricing.js) ───────────────────────────────
const MATERIAL_PRICING = {
  PLA:      { density: 1.24, rate_per_g: 0.10, setup: 6,  fdm: true  },
  PETG:     { density: 1.27, rate_per_g: 0.13, setup: 6,  fdm: true  },
  ABS:      { density: 1.04, rate_per_g: 0.12, setup: 7,  fdm: true  },
  Resin:    { density: 1.10, rate_per_g: 0.42, setup: 15, fdm: false },
  NylonFDM: { density: 1.12, rate_per_g: 0.18, setup: 8,  fdm: true  },
};
const CLEANUP_PRICING = {
  none:   { hours: 0,    rate: 0  },
  basic:  { hours: 0.75, rate: 37 },
  mesh:   { hours: 2.5,  rate: 38 },
  sculpt: { hours: 4.5,  rate: 41 },
};
const SHIPPING_PRICING = {
  "north-america": { base: 12, per_g: 0.010 },
  "europe":        { base: 28, per_g: 0.015 },
  "australia":     { base: 35, per_g: 0.018 },
  "rest":          { base: 45, per_g: 0.020 },
};

// Buyer-side platform fee — mirrors pricing.js/dashboard.js's PLATFORM_FEE_RATE
// and the charge in create-checkout-session. Keep all copies in sync.
const PLATFORM_FEE_RATE = 0.08;

function solidVolumeCm3(sizeCm) {
  return 0.08 * Math.pow(sizeCm, 3);
}

function computeQuote({ sizeIn, qty, materialKey, cleanup, region }) {
  const sizeCm = sizeIn * 2.54;
  const mat = MATERIAL_PRICING[materialKey] || MATERIAL_PRICING.PLA;
  const vol = solidVolumeCm3(sizeCm);
  const fill = mat.fdm ? 0.40 : 1.0;
  const weightG = vol * mat.density * fill;
  const totalWeightG = weightG * qty;

  const materialCost = totalWeightG * mat.rate_per_g;
  const setupCost = mat.setup;
  const cl = CLEANUP_PRICING[cleanup] || CLEANUP_PRICING.none;
  const cleanupCost = cl.hours * cl.rate * qty;

  const preDiscount = materialCost + setupCost + cleanupCost;
  const discountRate = qty >= 11 ? 0.20 : qty >= 6 ? 0.15 : qty >= 3 ? 0.10 : 0;
  const discountAmt = preDiscount * discountRate;
  const afterDiscount = preDiscount - discountAmt;

  const platformFee = afterDiscount * PLATFORM_FEE_RATE;
  const ship = SHIPPING_PRICING[region] || SHIPPING_PRICING["north-america"];
  const shippingCost = ship.base + totalWeightG * ship.per_g;
  const total = afterDiscount + platformFee + shippingCost;

  return { materialCost, setupCost, cleanupCost, discountRate, discountAmt, platformFee, shippingCost, total };
}

function fmtUsd(n) {
  return "$" + Math.round(n);
}

function initNavigation() {
  $$("[data-nav]").forEach((link) => {
    link.classList.toggle("is-active", link.dataset.nav === page);
  });

  const toggle = $(".nav-toggle");
  if (!toggle) return;
  const setOpen = (open) => {
    document.body.classList.toggle("nav-open", open);
    toggle.setAttribute("aria-expanded", String(open));
  };
  toggle.addEventListener("click", () => {
    setOpen(!document.body.classList.contains("nav-open"));
  });
  // Escape closes it, the way the auth dialog does. Focus goes back to the
  // toggle so the caret is not stranded in a panel that is no longer visible.
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && document.body.classList.contains("nav-open")) {
      setOpen(false);
      toggle.focus();
    }
  });
}

// First clause of a brief, as a job title. Falls back to a word-boundary cut so
// a brief written without punctuation still gets something readable.
function briefTitle(brief) {
  const text = (brief || "").trim();
  if (!text) return "Photo commission";
  const clause = text.split(/[.,;\n]/)[0].trim();
  if (clause.length >= 8 && clause.length <= 60) return clause;
  const capped = text.slice(0, 60);
  const cut = capped.lastIndexOf(" ");
  return cut > 20 ? capped.slice(0, cut) : capped;
}

// Drive the video progress bar. scaleX rather than width so the transition
// composites; also keeps aria-valuenow on the track in step with the fill.
function setVideoProgress(fill, pct) {
  if (!fill) return;
  const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
  fill.style.transform = `scaleX(${clamped / 100})`;
  fill.parentElement?.setAttribute("aria-valuenow", String(clamped));
}

function fitCanvas(canvas) {
  const ratio = window.devicePixelRatio || 1;
  const width = Math.max(1, canvas.clientWidth);
  const height = Math.max(1, canvas.clientHeight);
  if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
  }
  const context = canvas.getContext("2d");
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  return { context, width, height };
}

function initMotionCanvases() {
  const canvases = $$(".motion-canvas").filter((canvas) => getComputedStyle(canvas).display !== "none");
  if (!canvases.length) return;
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const seeds = Array.from({ length: 36 }, (_, index) => ({
    x: (Math.sin(index * 38.23) + 1) / 2,
    y: (Math.cos(index * 17.71) + 1) / 2,
    r: 1.2 + (index % 5) * 0.35,
    phase: index * 0.37
  }));

  function drawNetwork(canvas, time) {
    const { context, width, height } = fitCanvas(canvas);
    context.clearRect(0, 0, width, height);
    context.save();
    context.globalCompositeOperation = "lighter";
    const points = seeds.map((seed) => {
      const drift = reduced ? 0 : Math.sin(time * 0.00045 + seed.phase) * 22;
      return {
        x: seed.x * width + drift,
        y: seed.y * height + Math.cos(time * 0.00036 + seed.phase) * 18,
        r: seed.r
      };
    });

    points.forEach((a, index) => {
      for (let j = index + 1; j < points.length; j += 1) {
        const b = points[j];
        const d = Math.hypot(a.x - b.x, a.y - b.y);
        if (d > 210) continue;
        context.strokeStyle = `rgba(91, 236, 222, ${0.28 * (1 - d / 210)})`;
        context.lineWidth = 1.2;
        context.beginPath();
        context.moveTo(a.x, a.y);
        context.lineTo(b.x, b.y);
        context.stroke();
      }
    });

    points.forEach((point, index) => {
      context.fillStyle = index % 7 === 0 ? "rgba(245, 186, 91, 1)" : "rgba(91, 236, 222, .95)";
      context.beginPath();
      context.arc(point.x, point.y, point.r * 1.6, 0, Math.PI * 2);
      context.fill();
    });

    const cx = width * 0.68;
    const cy = height * 0.46;
    const radius = Math.min(width, height) * 0.18;
    for (let i = 0; i < 3; i += 1) {
      const pulse = reduced ? 0.5 : ((time * 0.00018 + i / 3) % 1);
      context.strokeStyle = `rgba(91, 236, 222, ${0.38 * (1 - pulse)})`;
      context.lineWidth = 1.5;
      context.beginPath();
      context.arc(cx, cy, radius + pulse * 160, 0, Math.PI * 2);
      context.stroke();
    }
    context.restore();
  }

  function drawPrinter(canvas, time) {
    const { context, width, height } = fitCanvas(canvas);
    context.clearRect(0, 0, width, height);
    const cx = width * 0.5;
    const cy = height * 0.52;
    const span = Math.min(width * 0.58, 620);
    const t = reduced ? 0.55 : (Math.sin(time * 0.0012) + 1) / 2;

    context.strokeStyle = "rgba(91, 236, 222, .28)";
    context.lineWidth = 1;
    for (let i = 0; i < 8; i += 1) {
      const y = cy - span * 0.32 + i * span * 0.085;
      context.beginPath();
      context.moveTo(cx - span * 0.5, y);
      context.lineTo(cx + span * 0.5, y);
      context.stroke();
    }

    context.strokeStyle = "rgba(245, 186, 91, .8)";
    context.lineWidth = 2;
    context.strokeRect(cx - span * 0.32, cy - span * 0.22, span * 0.64, span * 0.44);
    context.fillStyle = "rgba(91, 236, 222, .16)";
    context.fillRect(cx - span * 0.22, cy + span * 0.05 - t * span * 0.22, span * 0.44, t * span * 0.32);
    context.fillStyle = "rgba(91, 236, 222, .86)";
    context.fillRect(cx - span * 0.05 + (t - 0.5) * span * 0.5, cy - span * 0.28, span * 0.1, span * 0.08);
  }

  function tick(time) {
    canvases.forEach((canvas) => {
      const scene = canvas.dataset.scene;
      if (scene === "printer") drawPrinter(canvas, time);
      else drawNetwork(canvas, time);
    });
    requestAnimationFrame(tick);
  }

  if (reduced) {
    canvases.forEach((canvas) => {
      const scene = canvas.dataset.scene;
      if (scene === "printer") drawPrinter(canvas, 1200);
      else drawNetwork(canvas, 1200);
    });
    return;
  }

  requestAnimationFrame(tick);
}

function initCreatePage() {
  if (page !== "create") return;

  // The delivered sheet is a different page and must not flash the intake card
  // on its way in. The job is fetched asynchronously; the query parameter is
  // here now, so the class goes synchronously and comes back below if the job
  // turns out not to be finished.
  if (new URLSearchParams(window.location.search).get("videoJob")) {
    document.body.classList.remove("is-intake");
  }

  const refs = {
    requestTitle: $("#request-title"),
    uploadLabel: $("#upload-label"),
    fileName: $("#file-name"),
    ideaText: $("#idea-text"),
    fileInput: $("#file-input"),
    orderStatus: $("#order-status"),
    orderName: $("#order-name"),
    quantityRange: $("#quantity-range"),
    quantityValue: $("#quantity-value"),
    quoteBlock: $("#quote-block"),
    quoteTotal: $("#quote-total"),
    // Quote line items
    qMaterial: $("#q-material"),
    qSetup: $("#q-setup"),
    qCleanup: $("#q-cleanup"),
    qDiscount: $("#q-discount"),
    qDiscountRow: $("#q-discount-row"),
    qPlatform: $("#q-platform"),
    qShipping: $("#q-shipping"),
    // Selects in quote panel
    materialSelect: $("#material-select"),
    cleanupSelect: $("#q-cleanup-select"),
    regionSelect: $("#q-region"),
    // Controls
    checkoutButton: $("#checkout-button"),
    // Video (photogrammetry worker) panel
    videoWorkerPanel: $("#video-worker-panel"),
    runVideoButton: $("#run-video-button"),
    creditBar: $("#credit-bar"),
    creditBalance: $("#credit-balance"),
    buyCreditsButton: $("#buy-credits-button"),
    videoProgress: $("#video-progress"),
    videoProgressFill: $("#video-progress-fill"),
    videoProgressLabel: $("#video-progress-label"),
    videoModelLinks: $("#video-model-links"),
    requestTitle: $("#request-title"),
    quoteTitle: $(".quote-panel .panel-title h2"),
    heroTitle: $(".create-hero h1"),
    heroLead: $(".create-hero .lead"),
    // Generator strip (hidden but kept for internal workflow status)
    engineStatus: $("#engine-status"),
    meshStats: $("#mesh-stats"),
    printabilityStatus: $("#printability-status"),
    textureStatus: $("#texture-status"),
    // Viewer
    studioLayout: $(".studio-layout"),
    outputPanel: $("#output-panel"),
    viewerShell: $(".viewer-shell"),
    glbViewer: $("#glb-viewer"),
    glbCanvas: $("#glb-canvas"),
    viewerBadge: $("#viewer-badge"),
    turntableImg: $("#turntable-img")
  };

  // ponytail: the height slider is gone, so one nominal size drives the quote.
  // Real dimensions get settled with the maker on the brief. Re-add an input
  // here if size ever needs to be priced per-commission again.
  const SIZE_IN = 6;
  // ponytail: no quality selector — this is a print service, so reconstruct at
  // the print tier. Add a select back if cheaper tiers get sold separately.
  const VIDEO_TIER = "print";

  let currentMode = "video";
  let modelViewerPromise = null;
  let modelViewer = null;
  let currentStlUrl = null;       // STL URL returned by the worker
  let currentStlPath = null;      // storage path behind it, so it can be re-signed
  let currentUploadedFile = null; // File object from model-mode upload
  let currentVideoFile = null;    // File object from video-mode upload

  function setMode(mode) {
    currentMode = mode;
    // Mode decides what counts as a finished brief, so the gate is re-read.
    // Deferred because setMode runs during init, before the button is wired.
    queueMicrotask(() => updateRouteAvailability());
    const details = modes[mode];
    refs.requestTitle.textContent = details.title;
    refs.uploadLabel.textContent = details.label;
    refs.fileName.textContent = details.file;
    // Placeholder, not value: a prefilled brief is not an answered one, and the
    // route-to-makers check now insists the customer writes their own.
    refs.ideaText.placeholder = details.brief;
    refs.fileInput.accept = details.accept;
    refs.orderName.textContent = mode === "model" ? "Uploaded model print" : "Video reconstruction";
    if (refs.videoWorkerPanel) refs.videoWorkerPanel.hidden = mode !== "video";
    $$("[data-mode]").forEach((button) => button.classList.toggle("is-active", button.dataset.mode === mode));
  }

  // Output panel and price both stay out of the way until there is an actual
  // model — an empty viewer and a quote for nothing are just noise.
  // `withPreview: false` reveals the quote and checkout without claiming the
  // middle column — a delivered model has no viewer to put there.
  function revealOutput({ withPreview = true } = {}) {
    // There is a model now, so the print spec has something to be about. This
    // is the single exit from the intake card — model mode reaches it on
    // upload, the delivered sheet on load.
    document.body.classList.remove("is-intake");
    refs.outputPanel.hidden = !withPreview;
    refs.studioLayout?.classList.toggle("has-output", withPreview);
    refs.quoteBlock.hidden = false;
    updateQuote();
  }

  function updateQuote(qtyOverride) {
    const qty = qtyOverride ?? Number(refs.quantityRange.value);
    const material = refs.materialSelect?.value || "PLA";
    const cleanup = refs.cleanupSelect?.value || "basic";
    const region = refs.regionSelect?.value || "north-america";

    // Slider clamps itself to its own max; the typed number is the real value
    // and can run past it — the slider is just the quick-pick for small runs.
    refs.quantityRange.value = qty;
    refs.quantityValue.value = qty;

    const r = computeQuote({ sizeIn: SIZE_IN, qty, materialKey: material, cleanup, region });

    if (refs.qMaterial) refs.qMaterial.textContent = fmtUsd(r.materialCost);
    if (refs.qSetup) refs.qSetup.textContent = fmtUsd(r.setupCost);
    if (refs.qCleanup) refs.qCleanup.textContent = r.cleanupCost > 0 ? fmtUsd(r.cleanupCost) : "—";
    if (refs.qDiscountRow) refs.qDiscountRow.hidden = r.discountAmt <= 0;
    if (refs.qDiscount) refs.qDiscount.textContent = r.discountAmt > 0 ? `–${fmtUsd(r.discountAmt)}` : "—";
    if (refs.qPlatform) refs.qPlatform.textContent = fmtUsd(r.platformFee);
    if (refs.qShipping) refs.qShipping.textContent = fmtUsd(r.shippingCost);
    refs.quoteTotal.textContent = Math.round(r.total);
  }

  async function ensureModelViewer() {
    if (!modelViewerPromise) {
      modelViewerPromise = import("./model-viewer.js?v=3").then(({ createModelViewer }) => {
        modelViewer = createModelViewer({
          container: refs.glbViewer,
          canvas: refs.glbCanvas,
          onStatus: (status) => {
            refs.viewerBadge.textContent = status;
          }
        });
        return modelViewer;
      });
    }
    return modelViewerPromise;
  }

  async function setGeneratedPreview(modelUrl) {
    revealOutput();
    if (!modelUrl) {
      refs.viewerBadge.textContent = "Preview unavailable";
      return;
    }
    refs.viewerBadge.textContent = "Loading model…";
    try {
      const viewer = await ensureModelViewer();
      await viewer.load(modelUrl);
    } catch (err) {
      // Silent before: the badge said "Preview unavailable" and the console said
      // nothing, so a broken viewer looked identical to a model with no preview.
      console.error("[create] model preview failed to load:", err);
      refs.viewerBadge.textContent = "Preview unavailable";
    }
  }

  // --- Video reconstruction worker (Supabase Edge Function proxy) ---
  // The browser never talks to the ngrok tunnel directly — the proxy holds
  // the worker's shared secret and only forwards for a signed-in user.

  async function getAccessToken() {
    if (!window.db?._client) return null;
    const { data } = await window.db._client.auth.getSession();
    return data?.session?.access_token || null;
  }

  function videoProxyUrl(params) {
    const supabaseUrl = (window.FC_CONFIG || {}).supabaseUrl;
    if (!supabaseUrl) return null;
    const url = new URL(`${supabaseUrl}/functions/v1/video-worker-proxy`);
    for (const [k, v] of Object.entries(params)) if (v != null) url.searchParams.set(k, v);
    return url.toString();
  }

  async function videoProxyFetch(params, options = {}) {
    const token = await getAccessToken();
    if (!token) throw new Error("Sign in required");
    const url = videoProxyUrl(params);
    if (!url) throw new Error("Video worker is not configured");
    return fetch(url, { ...options, headers: { ...(options.headers || {}), Authorization: `Bearer ${token}` } });
  }

  // Raised when the account has no model credit left, so the caller can offer
  // to sell one instead of showing a failure.
  class NeedsCreditError extends Error {}

  // The video goes to Storage first and the worker is handed a signed URL.
  // It used to stream through the edge function; ~90 MiB through Deno is the
  // wrong shape and the first thing that breaks under real use.
  //
  // Two hours of validity: the worker fetches almost immediately, but the job
  // is queued rather than synchronous and a cold container can take a minute.
  // The URL is single-purpose and expires on its own.
  async function uploadVideoToWorker(file) {
    const { data: { user } } = (await window.db?._client?.auth.getUser()) || { data: {} };
    if (!user) throw new Error("Sign in required");
    const path = await window.db.uploadVideoInput(user.id, file);
    if (!path) throw new Error("Could not upload your video");
    const sourceUrl = await window.db.signedUrl(path, 7200);
    if (!sourceUrl) throw new Error("Could not prepare your video for the worker");

    const res = await videoProxyFetch({ action: "upload" }, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source_url: sourceUrl }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Upload failed (${res.status})`);
    return data;
  }

  async function startVideoJob(uploadResult, tier) {
    const res = await videoProxyFetch({ action: "start" }, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ upload_id: uploadResult.upload_id, input_path: uploadResult.input_path, tier, surface: "auto" }),
    });
    const data = await res.json().catch(() => ({}));
    // 402 is not a failure to report, it is a thing to sell. The credit is
    // debited server-side at exactly this call, so this is the only place the
    // browser can learn the balance ran out.
    if (res.status === 402) throw new NeedsCreditError(data.error || "You need a model credit");
    if (!res.ok) throw new Error(data.error || `Could not start job (${res.status})`);
    return data.id;
  }

  // ── Model credits ──────────────────────────────────────────────────────────

  async function refreshCreditBalance() {
    if (!refs.creditBar || !window.db?._client) return 0;
    const { data: { user } } = (await window.db._client.auth.getUser()) || { data: {} };
    if (!user) { refs.creditBar.hidden = true; return 0; }
    const balance = await window.db.getCreditBalance(user.id);
    refs.creditBar.hidden = false;
    refs.creditBar.dataset.empty = String(balance === 0);
    if (refs.creditBalance) {
      refs.creditBalance.innerHTML = balance > 0
        ? `<strong>${balance}</strong> model credit${balance === 1 ? "" : "s"} remaining`
        : `<strong>No model credits.</strong> $8 per model — refunded if it fails.`;
    }
    return balance;
  }

  async function buyCredits(pack = "single") {
    const token = await getAccessToken();
    if (!token) { showToast("Sign in to buy model credits."); return; }
    const supabaseUrl = (window.FC_CONFIG || {}).supabaseUrl;
    if (!supabaseUrl) { showToast("Payments are not configured."); return; }
    refs.buyCreditsButton && (refs.buyCreditsButton.disabled = true);
    try {
      const res = await fetch(`${supabaseUrl}/functions/v1/create-credit-checkout`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ pack }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.url) throw new Error(data.error || `Checkout failed (${res.status})`);
      window.location.assign(data.url);
    } catch (error) {
      showToast(`Could not start checkout: ${error.message}`);
    } finally {
      refs.buyCreditsButton && (refs.buyCreditsButton.disabled = false);
    }
  }

  // Reconstruction runs up to ~1.5 hours server-side, tracked by the
  // video_jobs table and a scheduled Supabase poller (video-job-poller) —
  // this tab does not need to stay open or poll anything itself. Once
  // started, the user gets an email and can view the result later from
  // dashboard.html's "My video jobs" list.
  async function runVideoWorkerGeneration() {
    if (!currentVideoFile) {
      showToast("Drop a walk-around video first.");
      return;
    }
    refs.runVideoButton.disabled = true;
    if (refs.videoProgress) refs.videoProgress.hidden = false;
    setVideoProgress(refs.videoProgressFill, 0);
    if (refs.videoProgressLabel) refs.videoProgressLabel.textContent = "Uploading video…";
    if (refs.videoModelLinks) refs.videoModelLinks.textContent = "";

    try {
      const uploadResult = await uploadVideoToWorker(currentVideoFile);
      if (refs.videoProgressLabel) refs.videoProgressLabel.textContent = "Starting reconstruction…";
      await startVideoJob(uploadResult, VIDEO_TIER);

      const { data: { user } } = (await window.db?._client?.auth.getUser()) || { data: {} };
      const email = user?.email || "your account email";
      setVideoProgress(refs.videoProgressFill, 100);
      if (refs.videoProgressLabel) {
        refs.videoProgressLabel.textContent = `Started — we'll email ${email} when it's ready.`;
      }
      if (refs.videoModelLinks) {
        refs.videoModelLinks.textContent = "You can close this tab. Check My Commissions on your Account page to view the finished model.";
      }
      refreshCreditBalance();
      // The button stays disabled from here. The credit is debited server-side
      // inside `start`, so a second click on the same video is a second $8 for
      // a reconstruction the customer already has running — and the copy above
      // has just told them to close the tab. Re-arming is therefore per-outcome
      // rather than in a `finally`, which fires on this path too.
    } catch (error) {
      // Out of credits is a purchase prompt, not an error message. The debit
      // happens server-side inside `start`, so nothing was spent here.
      if (error instanceof NeedsCreditError) {
        if (refs.videoProgress) refs.videoProgress.hidden = true;
        await refreshCreditBalance();
        showToast("You need a model credit to start a reconstruction.");
        refs.buyCreditsButton?.focus();
        refs.runVideoButton.disabled = false;
        return;
      }
      if (refs.videoProgressLabel) refs.videoProgressLabel.textContent = `Failed: ${error.message}`;
      if (refs.videoModelLinks) {
        refs.videoModelLinks.textContent = "Nothing was charged for this attempt. If you had a credit debited, it is returned automatically.";
      }
      refreshCreditBalance();
      refs.runVideoButton.disabled = false;
    }
  }

  // Reached from the dashboard's "Open model →" on a finished video job
  // (create.html?videoJob=<id>). The reconstruction already happened — in
  // another session, usually on another day — so this is not the generator with
  // a result pinned to it. It is a different page: a delivered model and the
  // print brief that routes it to makers.
  //
  // `is-delivered-model` is what says so. Everything that starts a
  // reconstruction (mode tabs, drop zone, credit bar, Start reconstruction, the
  // progress track) is dead weight here and CSS removes it. No GLB is fetched
  // or signed on this path at all: reconstructions no longer produce one, and
  // asking for a file that does not exist bought a wasted round trip and a
  // viewer stuck on "Loading model…".
  async function loadVideoJobFromQuery() {
    const jobId = new URLSearchParams(window.location.search).get("videoJob");
    if (!jobId) return;
    // Every exit from here that is not a delivered model has to put the intake
    // card back — init removed it on sight of the parameter so the delivered
    // sheet would not flash, and a page left in neither state is the old
    // three-panel form asking for a print spec with no model behind it.
    const backToIntake = () => document.body.classList.add("is-intake");
    if (!window.db) { backToIntake(); return; }

    // `.catch` rather than a bare await: this is called un-awaited, so a
    // rejected lookup would otherwise strand the page in that neither state.
    const { data: job } = await window.db.getVideoJob(jobId).catch(() => ({}));
    // Gate on the STL, never the preview: the printable file is the product.
    //
    // And on a terminal status, not on stl_path alone. The poller checkpoints
    // stl_path as soon as the file is stored, before it moves the job off
    // `running` — so the path can now be present on a job that is still
    // finishing, and this used to treat that as delivered. Matches
    // dashboard.js's `isReady`, which already checked both.
    const ready = job?.status === "complete" || job?.status === "complete_with_warnings";
    if (!job || !job.stl_path || !ready) { backToIntake(); return; }

    document.body.classList.add("is-delivered-model");
    setMode("video");

    // stl_path is a private-bucket path (migration-006) and needs signing.
    currentStlPath = job.stl_path;
    currentStlUrl = await window.db.signedUrl(job.stl_path);
    currentUploadedFile = null;
    refs.orderStatus.textContent = "Model ready";
    refs.orderName.textContent = "Video reconstruction";
    // Hidden on this page but not decorative: the checkout payload reads its
    // `mesh_stats` and `printability` straight off these two nodes, and leaving
    // them at their markup defaults posts a commission that tells makers "No
    // model yet" about a finished model.
    if (refs.meshStats) refs.meshStats.textContent = job.badge ? `Score ${job.score}/100 (${job.badge})` : "Model ready";
    if (refs.printabilityStatus) refs.printabilityStatus.textContent = job.badge || "Needs slicer check";
    if (refs.requestTitle) refs.requestTitle.textContent = "Your model";
    // "How it works" described the reconstruction that already happened. With
    // the steps gone the panel is a quote, so it says so — and the duplicate
    // "Estimated cost" label under the total goes with it (CSS).
    if (refs.quoteTitle) refs.quoteTitle.textContent = "Estimated cost";
    if (refs.heroTitle) refs.heroTitle.textContent = "Your model is ready.";
    if (refs.heroLead) {
      refs.heroLead.textContent = "Download the printable file, or set the print spec below and let verified makers bid on it.";
    }

    // Reconstructions emit a clay turntable render, not a GLB, so there is no
    // interactive viewer to show — but the render is produced, stored on the
    // job row, and was previously never displayed anywhere, which left the
    // buyer commissioning a print of an object they had never seen. Show it
    // when it exists and fall back to the panel-only layout when it does not.
    const turntableUrl = job.turntable_path
      ? await window.db.signedUrl(job.turntable_path).catch(() => null)
      : null;
    if (turntableUrl && refs.turntableImg) {
      refs.turntableImg.src = turntableUrl;
      refs.turntableImg.hidden = false;
      if (refs.glbViewer) refs.glbViewer.hidden = true;
      if (refs.viewerBadge) {
        refs.viewerBadge.textContent = job.badge ? `${job.badge} · ${job.score}/100` : "Model ready";
      }
      revealOutput({ withPreview: true });
    } else {
      // `:not(.has-output)` lays the sheet out in two columns rather than
      // leaving a column-shaped hole where the viewer would have been.
      revealOutput({ withPreview: false });
    }
    renderDeliveredRecord(job);
    updateRouteAvailability();
  }

  // The delivered file, as the sheet's own title-block stamp. CSS lifts this to
  // the head of the card: the grade is the first thing anyone wants to know
  // about a model they have not seen yet, and it decides whether the rest of
  // the page is worth filling in.
  function renderDeliveredRecord(job) {
    const host = refs.videoModelLinks;
    if (!host) return;
    host.textContent = "";

    const stamp = document.createElement("div");
    stamp.className = "delivered-stamp";

    const label = document.createElement("p");
    label.className = "delivered-stamp-label";
    label.textContent = "Printability";
    stamp.appendChild(label);

    const value = document.createElement("p");
    value.className = "delivered-stamp-value";
    if (job.score != null) {
      value.textContent = String(job.score);
      const outOf = document.createElement("span");
      outOf.textContent = "/100";
      value.appendChild(outOf);
    } else {
      value.textContent = "Ready";
    }
    stamp.appendChild(value);

    if (job.badge) {
      const badge = document.createElement("p");
      badge.className = "delivered-stamp-badge";
      badge.textContent = job.badge;
      stamp.appendChild(badge);
    }
    host.appendChild(stamp);

    if (!currentStlUrl) return;
    // Built as a node, not markup: the href is a signed Storage URL.
    const link = document.createElement("a");
    link.href = currentStlUrl;
    link.textContent = "Download STL";
    link.className = "button button-primary";
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    host.appendChild(link);
  }

  // Routing posts a public commission that makers bid against, so the button
  // stays genuinely disabled until the brief is a brief — not enabled-then-
  // scolded, which makes someone click to discover what they missed.
  // firstMissingField() is the single source of truth and already names the
  // gap, so the note repeats it where the button is.
  function updateRouteAvailability() {
    if (!refs.checkoutButton) return;
    const missing = firstMissingField();
    refs.checkoutButton.disabled = Boolean(missing);
    if (!refs.routeNote) return;
    refs.routeNote.textContent = missing ? missing[0] : "";
    refs.routeNote.hidden = !missing;
  }

  // --- Event listeners ---

  $$("[data-mode]").forEach((button) => button.addEventListener("click", () => setMode(button.dataset.mode)));

  refs.fileInput.addEventListener("change", () => {
    if (!refs.fileInput.files.length) return;
    const file = refs.fileInput.files[0];
    refs.fileName.textContent = file.name;
    currentStlUrl = null;
    currentStlPath = null;
    currentUploadedFile = null;
    // Clear any render from a previous run so a new upload never shows the last
    // model's picture while the new one is still reconstructing.
    if (refs.turntableImg) { refs.turntableImg.hidden = true; refs.turntableImg.removeAttribute("src"); }
    if (refs.glbViewer) refs.glbViewer.hidden = false;

    if (currentMode === "video") {
      currentVideoFile = file;
      if (refs.runVideoButton) refs.runVideoButton.disabled = false;
      if (refs.videoModelLinks) refs.videoModelLinks.textContent = "Video loaded. Click \"Start reconstruction\" to run the worker.";
    } else {
      // Model file uploaded in model mode — load GLB in viewer, show badge for other formats
      currentUploadedFile = file;
      refs.orderStatus.textContent = "Model uploaded";
      refs.orderName.textContent = "Uploaded model print";
      if (refs.engineStatus) refs.engineStatus.textContent = "Uploaded model";
      if (refs.meshStats) refs.meshStats.textContent = file.name;
      if (refs.printabilityStatus) refs.printabilityStatus.textContent = "Pending review";
      if (refs.textureStatus) refs.textureStatus.textContent = "Unknown";

      if (file.name.toLowerCase().endsWith(".glb")) {
        setGeneratedPreview(URL.createObjectURL(file));
      } else {
        revealOutput();
        refs.viewerBadge.textContent = "Model uploaded — GLB preview only";
      }
    }
  });

  // The zone has said "Drop a walk-around video" since it shipped and only ever
  // browsed: a <label> does not accept a file drop, so anyone who actually
  // dragged a video onto it lost the tab to Chrome's video player. Now the drop
  // lands, and it goes through the same change handler as the file picker so
  // there is one intake path rather than two that drift.
  const uploadZone = $(".upload-zone");
  if (uploadZone) {
    const setDragging = (on) => uploadZone.classList.toggle("is-dragging", on);

    uploadZone.addEventListener("dragover", (event) => {
      event.preventDefault();
      // Without this the cursor reads "move", which is a promise to take the
      // file out of wherever it came from.
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
      setDragging(true);
    });
    uploadZone.addEventListener("dragenter", () => setDragging(true));
    // dragleave also fires crossing onto a child, which flickered the armed
    // state the whole way in. Only a pointer that has left the zone counts.
    uploadZone.addEventListener("dragleave", (event) => {
      if (!uploadZone.contains(event.relatedTarget)) setDragging(false);
    });
    uploadZone.addEventListener("dragend", () => setDragging(false));

    uploadZone.addEventListener("drop", (event) => {
      event.preventDefault();
      setDragging(false);
      const file = event.dataTransfer?.files?.[0];
      if (!file) return;
      // `accept` is a file-picker filter; a drop walks straight past it. Same
      // allowlist, read off `modes` so there is no second copy to drift.
      const allowed = modes[currentMode].accept.split(",").map((ext) => ext.trim().toLowerCase());
      if (!allowed.some((ext) => file.name.toLowerCase().endsWith(ext))) {
        showToast(`That one is not ${modes[currentMode].file} — try another file.`);
        return;
      }
      const transfer = new DataTransfer();
      transfer.items.add(file);
      refs.fileInput.files = transfer.files;
      refs.fileInput.dispatchEvent(new Event("change"));
    });

    // A file dropped anywhere but the zone navigates the tab to it, which for a
    // 90 MiB walk-around video means losing the page to a video player with no
    // way back to the upload in progress.
    ["dragover", "drop"].forEach((type) =>
      document.addEventListener(type, (event) => event.preventDefault())
    );
  }

  refs.quantityRange.addEventListener("input", () => updateQuote());
  refs.quantityValue.addEventListener("input", () => {
    const raw = Math.round(Number(refs.quantityValue.value));
    updateQuote(Number.isFinite(raw) && raw >= 1 ? raw : 1);
  });
  refs.materialSelect?.addEventListener("change", () => updateQuote());
  refs.cleanupSelect?.addEventListener("change", () => updateQuote());
  refs.regionSelect?.addEventListener("change", () => updateQuote());

  // Nothing to reconstruct until something is dropped. It used to be live and
  // answer a click with "Drop a walk-around video first" — enabled-then-scolded,
  // the same thing the route button was fixed out of. Off, then on with the file.
  if (refs.runVideoButton) refs.runVideoButton.disabled = true;
  refs.runVideoButton?.addEventListener("click", runVideoWorkerGeneration);
  refs.buyCreditsButton?.addEventListener("click", () => buyCredits("single"));

  function showCommissionSuccess(jobId, jobTitle) {
    const overlay = document.createElement("div");
    overlay.className = "auth-overlay is-open";

    const modal = document.createElement("div");
    modal.className = "auth-modal commission-success-modal is-open";
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    modal.setAttribute("aria-label", "Commission submitted");

    modal.innerHTML = `
      <div class="cs-icon">${fcIcon("circle-check")}</div>
      <p class="signal-label" style="margin-bottom:0.4rem">Commission submitted</p>
      <h2 class="cs-title">You're in the queue.</h2>
      <p class="cs-body">Your commission has been posted to the marketplace. Makers will review the brief and place bids — check your account to track and accept one when you're ready.</p>
      <div class="cs-actions">
        <a href="dashboard.html" class="button button-primary">View my account →</a>
        <button class="button button-ghost cs-dismiss">Start another</button>
      </div>
    `;

    document.body.appendChild(overlay);
    document.body.appendChild(modal);
    document.body.style.overflow = "hidden";
    // Built and inserted long after load, so it has to ask for the draw-in.
    window.FigureSheet?.draw?.(modal);

    const dismiss = () => {
      overlay.classList.remove("is-open");
      modal.classList.remove("is-open");
      document.body.style.overflow = "";
      setTimeout(() => { overlay.remove(); modal.remove(); }, 300);
    };

    modal.querySelector(".cs-dismiss").addEventListener("click", dismiss);
    overlay.addEventListener("click", dismiss);
    document.addEventListener("keydown", function onKey(e) {
      if (e.key === "Escape") { dismiss(); document.removeEventListener("keydown", onKey); }
    });
  }

  // A commission with a blank field is a commission a maker cannot bid on, so
  // the first thing still missing is what the button says. Focus goes to it,
  // because a toast alone leaves people hunting.
  function firstMissingField() {
    if (currentMode === "video") {
      // No focus target for the file cases: the real input is the 1px hidden
      // one behind the drop zone, and focusing that lands the ring nowhere.
      // The precondition is a printable file, not a video file and not a
      // rendered preview. A job opened from the dashboard has neither — it was
      // reconstructed hours ago in another session — so requiring either one
      // made every finished reconstruction unroutable, telling people to
      // "upload a walk-around video" for a model that already exists. The STL
      // is the only thing a maker actually needs.
      if (!currentStlUrl) {
        return [currentVideoFile
          ? "Wait for the reconstruction to finish before routing to makers."
          : "Upload a walk-around video first.", null];
      }
    } else if (!currentUploadedFile) {
      return ["Upload a model file first.", null];
    }
    if (!refs.ideaText.value.trim()) return ["Tell us what it is — makers bid off that description.", refs.ideaText];
    if (!refs.materialSelect?.value) return ["Pick a material.", refs.materialSelect];
    if (!refs.cleanupSelect?.value) return ["Pick how much cleanup it needs.", refs.cleanupSelect];
    if (!refs.regionSelect?.value) return ["Pick where it ships.", refs.regionSelect];
    return null;
  }

  // The note lives with the button rather than in the markup so it cannot be
  // left behind on a page that has no checkout.
  if (refs.checkoutButton) {
    refs.routeNote = document.createElement("p");
    refs.routeNote.className = "small-note route-note";
    refs.routeNote.setAttribute("aria-live", "polite");
    refs.routeNote.hidden = true;
    refs.checkoutButton.insertAdjacentElement("afterend", refs.routeNote);
    refs.checkoutButton.disabled = true;
  }
  // Delegated: the brief's fields are split across the form and the quote aside,
  // and both bubble to here.
  document.addEventListener("input", updateRouteAvailability);
  document.addEventListener("change", updateRouteAvailability);
  updateRouteAvailability();

  refs.checkoutButton.addEventListener("click", () => {
    const missing = firstMissingField();
    if (missing) {
      const [message, field] = missing;
      showToast(message);
      field?.focus?.();
      return;
    }

    const meshText   = refs.meshStats?.textContent;
    const hasModel   = meshText && meshText !== "No model yet" && meshText !== "No model";
    // This drives the maker-facing badge — "Ready to print" or "Needs cleanup"
    // — on every commission in the marketplace. It used to read a label set by
    // an "Approve draft" button that gated nothing, so the badge recorded
    // whether someone had clicked a button, not anything about the model, and
    // anyone could self-certify their own upload as print-ready.
    //
    // The cleanup select is the same claim with something behind it: the buyer
    // has already stated, in the brief a maker bids against, how much cleanup
    // this needs. "None — already print-ready" is that claim; anything else
    // isn't.
    const status = refs.cleanupSelect?.value === "none" ? "ready_to_print" : "needs_cleanup";

    const brief    = refs.ideaText.value.trim();
    const qty      = Number(refs.quantityValue.value);
    // The select's own option text is the maker-facing label — no second map to drift.
    const matLabel = refs.materialSelect?.selectedOptions[0]?.textContent || "PLA";
    // "Shipping to" was a live control whose value was thrown away — every job
    // stored 'North America' regardless of what was picked, so the region
    // filter on the maker feed was sorting on a constant. Read the option's own
    // text for the same reason matLabel does: the four labels are exactly the
    // maker_profiles.region values, whereas the <option value> slugs are not.
    const regionLabel = refs.regionSelect?.selectedOptions[0]?.textContent?.trim() || "North America";
    const budget   = parseInt(refs.quoteTotal.textContent, 10) || null;
    const id       = "pb-u-" + Date.now().toString(36);

    // A title that is just the first 65 characters of the brief is not a title:
    // every marketplace card printed the same sentence twice, once truncated
    // with an ellipsis and once in full. Take the brief's first clause instead,
    // which is where people naturally put the thing itself.
    const title = briefTitle(brief);

    const job = {
      id,
      title,
      description: brief,
      status,
      price_min:    budget ? Math.round(budget * 0.85) : null,
      price_max:    budget ? Math.round(budget * 1.15) : null,
      bids:         0,
      timeline_days: 6,
      materials:    [matLabel],
      complexity:   "moderate",
      region:       regionLabel,
      created_at:   new Date().toISOString(),
      mesh_stats:   hasModel ? meshText : null,
      printability: refs.printabilityStatus?.textContent || "Pending",
      large:        false,
    };

    const doRoute = async () => {
      job.owner_id = window.auth?.getUser()?.id || null;

      // Upload the print file to Supabase Storage so the maker can download it after acceptance
      if (window.db?._client && job.owner_id) {
        try {
          // The model is already in this bucket, so ask Storage to duplicate it
          // rather than moving ~190 MiB through the browser to put a copy
          // beside it. This is the whole reason routing a reconstruction took
          // over a minute.
          if (currentStlPath) {
            job.file_url = await window.db.copyJobFile(currentStlPath, job.owner_id, id, "model.stl");
          }
          if (!job.file_url && currentStlUrl) {
            // Fallback for a copy that was refused, and the only path when the
            // STL came from somewhere other than storage. Re-sign rather than
            // reuse: the URL minted at page load expires in an hour, and this
            // is a page someone can sit on while they write a description — a
            // stale link fetches nothing, file_url stays unset, and the
            // commission posts with no model for makers to bid on.
            const stlUrl = currentStlPath
              ? (await window.db.signedUrl(currentStlPath)) || currentStlUrl
              : currentStlUrl;
            const res = await fetch(stlUrl);
            if (!res.ok) console.warn("[create] STL fetch failed, posting without a file:", res.status);
            if (res.ok) {
              const blob = await res.blob();
              job.file_url = await window.db.uploadJobFile(job.owner_id, id, blob, "model.stl");
            }
          } else if (currentUploadedFile) {
            // The input's `accept` is a file-picker filter, not a control —
            // drag-and-drop and a hand-rolled request both walk past it, and the
            // extension landed in the stored filename verbatim. Same allowlist,
            // read off `modes` so there is no second copy to drift.
            const allowed = modes.model.accept.split(",").map((a) => a.trim().replace(/^\./, ""));
            const raw = currentUploadedFile.name.split(".").pop().toLowerCase();
            const ext = allowed.includes(raw) ? raw : "bin";
            job.file_url = await window.db.uploadJobFile(job.owner_id, id, currentUploadedFile, `model.${ext}`);
          }
        } catch (uploadErr) {
          console.warn("[create] File upload failed, submitting without file:", uploadErr);
        }
      }

      const { error } = await (window.db || { insertJob: async () => ({ error: null }) }).insertJob(job);
      if (error) {
        try {
          const stored = JSON.parse(localStorage.getItem("fc_jobs") || "[]");
          stored.unshift(job);
          localStorage.setItem("fc_jobs", JSON.stringify(stored));
        } catch {}
      }

      refs.orderStatus.textContent   = "Routing to makers";
      window.posthog?.capture("commission_submitted", { job_id: id });
      showCommissionSuccess(id, title);
    };

    // Routing is a network round trip that posts a public commission, so the
    // button has to say it is working and stop accepting clicks. It said
    // nothing until the whole thing had finished — "Routing to makers" is
    // written after the last await — which read as a dead button and could be
    // clicked twice into two commissions.
    const routeWithPending = async () => {
      const btn = refs.checkoutButton;
      const label = btn?.textContent;
      if (btn) { btn.disabled = true; btn.textContent = "Routing…"; }
      try {
        await doRoute();
      } finally {
        if (btn) {
          btn.textContent = label;
          // Re-read the brief rather than assume: if routing failed the form is
          // still complete and the button should come back live.
          updateRouteAvailability();
        }
      }
    };

    if (window.auth) {
      window.auth.requireAuth(routeWithPending);
    } else {
      routeWithPending();
    }
  });

  updateQuote();
  loadVideoJobFromQuery();
  refreshCreditBalance();

  // Coming back from Stripe. The webhook grants the credit, and it may land
  // either side of this redirect, so poll briefly rather than reading once and
  // telling a customer who just paid that they have nothing.
  if (new URLSearchParams(window.location.search).get("credits") === "success") {
    (async () => {
      for (let attempt = 0; attempt < 10; attempt++) {
        if (await refreshCreditBalance() > 0) {
          showToast("Model credits added. Drop a video to start.");
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
      showToast("Payment received — your credits will appear shortly.");
    })();
  }

  // The balance is per-account, so it has to follow sign-in and sign-out
  // rather than being read once at page load.
  window.db?._client?.auth.onAuthStateChange(() => refreshCreditBalance());
}

function initScrollReveals() {
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (reduced) {
    $$(".reveal").forEach((el) => el.classList.add("is-visible"));
    return;
  }
  const io = new IntersectionObserver(
    (entries) => {
      entries.forEach((e) => {
        if (e.isIntersecting) {
          e.target.classList.add("is-visible");
          io.unobserve(e.target);
        }
      });
    },
    { threshold: 0.12 }
  );
  $$(".reveal").forEach((el) => io.observe(el));
}

initNavigation();
initMotionCanvases();
initScrollReveals();
initCreatePage();
