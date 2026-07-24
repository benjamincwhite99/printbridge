// ponytail: single injection point — covers all pages since app.js loads everywhere
(function () {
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
})();

const page = document.body.dataset.page;

const modes = {
  photo: {
    title: "Photo upload",
    label: "Drop a reference photo or browse",
    file: "JPG, PNG, or WEBP",
    accept: ".jpg,.jpeg,.png,.webp",
    brief: "Mini desk sculpture based on one reference photo, smooth matte finish, stable display base."
  },
  model: {
    title: "Model upload",
    label: "Drop a printable model or browse",
    file: "GLB, STL, OBJ, or 3MF",
    accept: ".glb,.stl,.obj,.3mf",
    brief: "Existing model that needs material selection, printability review, production, and shipment."
  },
  video: {
    title: "Video upload",
    label: "Drop a walk-around video or browse",
    file: "MP4, MOV, or M4V",
    accept: ".mp4,.mov,.m4v",
    brief: "Multi-angle walk-around or turntable video for full photogrammetry reconstruction."
  }
};

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];

// ── Shared utils (used by dashboard.js, marketplace.js, makers.js) ────────────

function safeText(str) {
  const d = document.createElement("div");
  d.textContent = String(str ?? "");
  return d.innerHTML;
}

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
  delivered:      "Delivered",
  complete:       "Complete",
};

const STATUS_CLASS = {
  needs_cleanup:  "",
  ready_to_print: "ready",
  needs_quote:    "quote",
  routing:        "routing",
  in_progress:    "done",
  delivered:      "done",
  complete:       "done",
};

// ── Pricing constants (aligned with pricing.js) ───────────────────────────────
const MATERIAL_PRICING = {
  PLA:      { density: 1.24, rate_per_g: 0.10, setup: 6,  fdm: true  },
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

  const platformFee = afterDiscount * 0.12;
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
  const canvas = $("#model-canvas");
  if (!canvas) return;

  const refs = {
    requestTitle: $("#request-title"),
    uploadLabel: $("#upload-label"),
    fileName: $("#file-name"),
    ideaText: $("#idea-text"),
    fileInput: $("#file-input"),
    requestStatus: $("#request-status"),
    orderStatus: $("#order-status"),
    orderName: $("#order-name"),
    sizeRange: $("#size-range"),
    quantityRange: $("#quantity-range"),
    sizeValue: $("#size-value"),
    quantityValue: $("#quantity-value"),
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
    cleanupSelect: $("#q-cleanup-select"),
    regionSelect: $("#q-region"),
    // Controls
    rotateToggle: $("#rotate-toggle"),
    approveButton: $("#approve-button"),
    checkoutButton: $("#checkout-button"),
    runWorkerButton: $("#run-worker-button"),
    workerUrlInput: $("#worker-url"),
    resolutionSelect: $("#resolution-select"),
    cutoutSelect: $("#cutout-select"),
    preflightPanel: $("#preflight-panel"),
    modelLinks: $("#model-links"),
    // Video (photogrammetry worker) panel
    photoWorkerPanel: $("#photo-worker-panel"),
    videoWorkerPanel: $("#video-worker-panel"),
    videoTierSelect: $("#video-tier-select"),
    runVideoButton: $("#run-video-button"),
    videoProgress: $("#video-progress"),
    videoProgressFill: $("#video-progress-fill"),
    videoProgressLabel: $("#video-progress-label"),
    videoModelLinks: $("#video-model-links"),
    // Generator strip (hidden but kept for internal workflow status)
    engineStatus: $("#engine-status"),
    meshStats: $("#mesh-stats"),
    printabilityStatus: $("#printability-status"),
    textureStatus: $("#texture-status"),
    // Viewer
    viewerShell: $(".viewer-shell"),
    glbViewer: $("#glb-viewer"),
    glbCanvas: $("#glb-canvas"),
    viewerBadge: $("#viewer-badge")
  };

  const context = canvas.getContext("2d");
  let selectedMaterial = "PLA";
  let rotating = true;
  let angle = 0;
  let viewWidth = 900;
  let viewHeight = 640;
  let currentImageFile = null;
  let currentMode = "photo";
  let previewState = "waiting";
  let workerPreviewImage = null;
  let modelViewerPromise = null;
  let modelViewer = null;
  let currentStlUrl = null;       // STL URL returned by the local worker
  let currentUploadedFile = null; // File object from model-mode upload
  let currentVideoFile = null;    // File object from video-mode upload
  let glbPreviewed = false;       // true once the GLB viewer has successfully loaded a model

  function setMode(mode) {
    currentMode = mode;
    const details = modes[mode];
    refs.requestTitle.textContent = details.title;
    refs.uploadLabel.textContent = details.label;
    refs.fileName.textContent = details.file;
    refs.ideaText.value = details.brief;
    refs.fileInput.accept = details.accept;
    refs.requestStatus.textContent = "Draft";
    refs.orderName.textContent = mode === "model" ? "Uploaded model print" : mode === "video" ? "Video reconstruction" : "Photo commission";
    if (refs.photoWorkerPanel) refs.photoWorkerPanel.hidden = mode !== "photo";
    if (refs.videoWorkerPanel) refs.videoWorkerPanel.hidden = mode !== "video";
    $$("[data-mode]").forEach((button) => button.classList.toggle("is-active", button.dataset.mode === mode));
  }

  function updateQuote() {
    const sizeIn = Number(refs.sizeRange.value);
    const qty = Number(refs.quantityRange.value);
    const cleanup = refs.cleanupSelect?.value || "basic";
    const region = refs.regionSelect?.value || "north-america";

    refs.sizeValue.textContent = sizeIn;
    refs.quantityValue.textContent = qty;

    const r = computeQuote({ sizeIn, qty, materialKey: selectedMaterial, cleanup, region });

    if (refs.qMaterial) refs.qMaterial.textContent = fmtUsd(r.materialCost);
    if (refs.qSetup) refs.qSetup.textContent = fmtUsd(r.setupCost);
    if (refs.qCleanup) refs.qCleanup.textContent = r.cleanupCost > 0 ? fmtUsd(r.cleanupCost) : "—";
    if (refs.qDiscountRow) refs.qDiscountRow.hidden = r.discountAmt <= 0;
    if (refs.qDiscount) refs.qDiscount.textContent = r.discountAmt > 0 ? `–${fmtUsd(r.discountAmt)}` : "—";
    if (refs.qPlatform) refs.qPlatform.textContent = fmtUsd(r.platformFee);
    if (refs.qShipping) refs.qShipping.textContent = fmtUsd(r.shippingCost);
    refs.quoteTotal.textContent = Math.round(r.total);
  }

  function drawWaiting(width, height) {
    context.save();
    const cx = width / 2;
    const cy = height / 2;
    const radius = Math.min(width, height) * 0.22;
    context.strokeStyle = "rgba(15, 23, 42, .16)";
    context.lineWidth = 2;
    for (let i = 0; i < 9; i += 1) {
      context.beginPath();
      context.arc(cx, cy, radius + i * 14, 0, Math.PI * 2);
      context.stroke();
    }
    context.fillStyle = "#0f172a";
    context.font = "900 18px system-ui, sans-serif";
    context.textAlign = "center";
    context.fillText("Awaiting model output", cx, cy - 4);
    context.fillStyle = "#475569";
    context.font = "700 13px system-ui, sans-serif";
    context.fillText("Upload an image and call the worker", cx, cy + 24);
    context.restore();
  }

  function projectPoint(x, y, z, rotation) {
    const sinY = Math.sin(rotation);
    const cosY = Math.cos(rotation);
    const tilt = -0.72;
    const sinX = Math.sin(tilt);
    const cosX = Math.cos(tilt);
    const rx = x * cosY - y * sinY;
    const rz = x * sinY + y * cosY;
    const ry = z * cosX - rz * sinX;
    const rz2 = z * sinX + rz * cosX;
    const scale = 620 / (620 + rz2);
    return { x: viewWidth / 2 + rx * scale, y: viewHeight / 2 + ry * scale + 20 };
  }

  function drawWorkerPreview(width, height) {
    if (!workerPreviewImage || !workerPreviewImage.complete) {
      drawWaiting(width, height);
      return;
    }
    const padding = 22;
    const scale = Math.min((width - padding * 2) / workerPreviewImage.naturalWidth, (height - padding * 2) / workerPreviewImage.naturalHeight);
    const imageWidth = workerPreviewImage.naturalWidth * scale;
    const imageHeight = workerPreviewImage.naturalHeight * scale;
    const x = (width - imageWidth) / 2;
    const y = (height - imageHeight) / 2;
    context.drawImage(workerPreviewImage, x, y, imageWidth, imageHeight);
  }

  function drawModel() {
    const { width, height } = fitCanvas(canvas);
    viewWidth = width;
    viewHeight = height;
    context.clearRect(0, 0, width, height);
    context.fillStyle = "#f8fafc";
    context.fillRect(0, 0, width, height);
    context.strokeStyle = "rgba(51, 65, 85, .12)";
    context.lineWidth = 2;
    for (let x = -2; x < width; x += 64) {
      context.beginPath();
      context.moveTo(x, 0);
      context.lineTo(x, height);
      context.stroke();
    }
    for (let y = -2; y < height; y += 64) {
      context.beginPath();
      context.moveTo(0, y);
      context.lineTo(width, y);
      context.stroke();
    }
    if (previewState === "worker") drawWorkerPreview(width, height);
    else drawWaiting(width, height);
    if (rotating) angle += 0.008;
    requestAnimationFrame(drawModel);
  }

  function hideGlbPreview() {
    refs.viewerShell.classList.remove("has-glb");
    if (modelViewer) modelViewer.hide();
    else refs.glbViewer.hidden = true;
  }

  function resolveWorkerAssetUrl(url, endpoint) {
    if (!url) return "";
    try {
      return new URL(url, endpoint).href;
    } catch {
      return url;
    }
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

  function textureLabel(status) {
    if (status === "baked") return "Baked atlas";
    if (status === "vertex_baked") return "Baked from vertex colors";
    if (status === "failed") return "Vertex color fallback";
    if (status === "not_requested") return "Skipped";
    return "Vertex colors";
  }

  async function setGeneratedPreview(modelUrl, previewUrl) {
    if (modelUrl) {
      try {
        refs.viewerShell.classList.add("has-glb");
        refs.glbViewer.hidden = false;
        const viewer = await ensureModelViewer();
        await viewer.load(modelUrl);
        previewState = "glb";
        glbPreviewed = true;
        return;
      } catch (error) {
        refs.viewerShell.classList.remove("has-glb");
        refs.viewerBadge.textContent = "Preview image fallback";
      }
    }
    hideGlbPreview();
    setWorkerPreview(previewUrl);
  }

  function setWorkerPreview(url) {
    if (!url) return;
    workerPreviewImage = new Image();
    workerPreviewImage.crossOrigin = "anonymous";
    workerPreviewImage.onload = () => {
      previewState = "worker";
    };
    workerPreviewImage.src = url;
  }

  function addModelLinkGroup(title, items) {
    const filtered = [];
    const seen = new Set();
    items.forEach(([label, url]) => {
      if (!url || seen.has(url)) return;
      seen.add(url);
      filtered.push([label, url]);
    });
    if (!filtered.length) return;

    const group = document.createElement("div");
    group.className = "model-link-group";
    const heading = document.createElement("span");
    heading.textContent = title;
    const list = document.createElement("div");
    list.className = "model-link-list";
    filtered.forEach(([label, url]) => {
      const link = document.createElement("a");
      link.href = url;
      link.textContent = label;
      link.target = "_blank";
      link.rel = "noreferrer";
      list.appendChild(link);
    });
    group.append(heading, list);
    refs.modelLinks.appendChild(group);
  }

  function preflightEndpoint(endpoint) {
    try {
      const url = new URL(endpoint);
      url.pathname = url.pathname.replace(/\/generate$/, "/preflight");
      return url.href;
    } catch {
      return endpoint.replace(/\/generate$/, "/preflight");
    }
  }

  function renderPreflight(preflight) {
    if (!refs.preflightPanel || !preflight) return;
    refs.preflightPanel.hidden = false;
    refs.preflightPanel.className = `preflight-panel is-${preflight.status}`;
    const statusText = preflight.status === "pass" ? "Ready" : preflight.status === "warn" ? "Usable with warnings" : "Needs a better image";
    const imageText = preflight.image ? `${preflight.image.width} x ${preflight.image.height}px` : "Image checked";
    const issues = preflight.issues || [];
    refs.preflightPanel.innerHTML = "";
    const head = document.createElement("div");
    head.className = "preflight-head";
    head.innerHTML = `<span>Input preflight</span><strong>${statusText}</strong><em>${preflight.score}/100 · ${imageText}</em>`;
    refs.preflightPanel.appendChild(head);
    if (issues.length) {
      const list = document.createElement("ul");
      issues.slice(0, 4).forEach((issue) => {
        const item = document.createElement("li");
        item.dataset.level = issue.level;
        item.innerHTML = `<strong>${issue.title}</strong><span>${issue.detail}</span>`;
        list.appendChild(item);
      });
      refs.preflightPanel.appendChild(list);
    }
  }

  async function checkPreflight(endpoint, file, cutout) {
    const form = new FormData();
    form.append("image", file);
    form.append("cutout", cutout);
    const response = await fetch(preflightEndpoint(endpoint), { method: "POST", body: form });
    if (!response.ok) return null;
    return response.json();
  }

  async function runWorkerGeneration() {
    if (!currentImageFile) {
      refs.requestStatus.textContent = "Upload image";
      refs.modelLinks.textContent = "Upload a JPG or PNG first.";
      return;
    }
    const endpoint = refs.workerUrlInput.value.trim();
    if (!endpoint) {
      refs.requestStatus.textContent = "No worker";
      refs.modelLinks.textContent = "Add a local or external worker URL.";
      return;
    }
    const form = new FormData();
    form.append("image", currentImageFile);
    form.append("resolution", refs.resolutionSelect.value);
    form.append("cutout", refs.cutoutSelect.value);
    refs.requestStatus.textContent = "Checking input";
    refs.viewerBadge.textContent = "Preflight";
    if (refs.engineStatus) refs.engineStatus.textContent = "Checking image";
    if (refs.meshStats) refs.meshStats.textContent = `${refs.resolutionSelect.value} mesh`;
    if (refs.printabilityStatus) refs.printabilityStatus.textContent = "Pending";
    if (refs.textureStatus) refs.textureStatus.textContent = "Skipped";
    refs.modelLinks.textContent = "Checking image before generation...";
    refs.runWorkerButton.disabled = true;
    hideGlbPreview();
    try {
      const preflight = await checkPreflight(endpoint, currentImageFile, refs.cutoutSelect.value);
      renderPreflight(preflight);
      if (preflight?.status === "fail") {
        refs.requestStatus.textContent = "Input blocked";
        refs.viewerBadge.textContent = "Needs better input";
        if (refs.engineStatus) refs.engineStatus.textContent = "Preflight failed";
        if (refs.printabilityStatus) refs.printabilityStatus.textContent = "Not generated";
        refs.modelLinks.textContent = "Use a clearer image before running model generation.";
        return;
      }
      refs.requestStatus.textContent = "Running";
      refs.viewerBadge.textContent = "Worker queued";
      if (refs.engineStatus) refs.engineStatus.textContent = "Calling worker";
      refs.modelLinks.textContent = "Sending image to worker...";
      const response = await fetch(endpoint, { method: "POST", body: form });
      if (!response.ok) throw new Error(`Worker returned ${response.status}`);
      const result = await response.json();
      const urls = {
        glb: resolveWorkerAssetUrl(result.glb_url || result.model_url, endpoint),
        stl: resolveWorkerAssetUrl(result.print_ready_stl_url || result.stl_url, endpoint),
        preview: resolveWorkerAssetUrl(result.preview_url, endpoint)
      };
      currentStlUrl = urls.stl || null;
      currentUploadedFile = null; // worker output takes precedence over any uploaded file
      refs.requestStatus.textContent = "Generated";
      refs.viewerBadge.textContent = "Worker output ready";
      if (refs.engineStatus) refs.engineStatus.textContent = result.engine || "Compute worker";
      if (refs.meshStats) refs.meshStats.textContent = result.mesh_stats || "Model ready";
      if (refs.printabilityStatus) refs.printabilityStatus.textContent = result.printability || "Needs slicer check";
      if (refs.textureStatus) refs.textureStatus.textContent = textureLabel(result.texture_status);
      refs.orderStatus.textContent = "Model generated";
      refs.orderName.textContent = "AI generated model";
      refs.modelLinks.innerHTML = "";
      await setGeneratedPreview(urls.glb, urls.preview);
      addModelLinkGroup("Print file", [
        ["Print-ready STL", urls.stl]
      ]);
      if (result.enhanced_cleanup?.status === "failed") {
        const note = document.createElement("p");
        note.className = "small-note";
        note.textContent = `Geometry cleanup fallback: ${result.enhanced_cleanup.error}`;
        refs.modelLinks.appendChild(note);
      }
    } catch (error) {
      refs.requestStatus.textContent = "Worker offline";
      refs.viewerBadge.textContent = "No worker output";
      if (refs.engineStatus) refs.engineStatus.textContent = "Worker unavailable";
      if (refs.meshStats) refs.meshStats.textContent = "No model";
      if (refs.printabilityStatus) refs.printabilityStatus.textContent = "Not checked";
      if (refs.textureStatus) refs.textureStatus.textContent = "Not checked";
      refs.modelLinks.textContent = `Worker failed: ${error.message}. Start the worker or point this to external compute.`;
    } finally {
      refs.runWorkerButton.disabled = false;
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

  async function uploadVideoToWorker(file) {
    const form = new FormData();
    form.append("files", file, file.name);
    const res = await videoProxyFetch({ action: "upload" }, { method: "POST", body: form });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `Upload failed (${res.status})`);
    return data;
  }

  async function startVideoJob(uploadResult, tier) {
    const res = await videoProxyFetch({ action: "start" }, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ upload_id: uploadResult.upload_id, input_path: uploadResult.input_path, tier, surface: "auto" }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `Could not start job (${res.status})`);
    return data.id;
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
    const tier = refs.videoTierSelect?.value || "preview";
    refs.runVideoButton.disabled = true;
    if (refs.videoProgress) refs.videoProgress.hidden = false;
    setVideoProgress(refs.videoProgressFill, 0);
    if (refs.videoProgressLabel) refs.videoProgressLabel.textContent = "Uploading video…";
    if (refs.videoModelLinks) refs.videoModelLinks.textContent = "";

    try {
      const uploadResult = await uploadVideoToWorker(currentVideoFile);
      if (refs.videoProgressLabel) refs.videoProgressLabel.textContent = "Starting reconstruction…";
      await startVideoJob(uploadResult, tier);

      const { data: { user } } = (await window.db?._client?.auth.getUser()) || { data: {} };
      const email = user?.email || "your account email";
      setVideoProgress(refs.videoProgressFill, 100);
      if (refs.videoProgressLabel) {
        refs.videoProgressLabel.textContent = `Started — we'll email ${email} when it's ready.`;
      }
      if (refs.videoModelLinks) {
        refs.videoModelLinks.textContent = "You can close this tab. Check My Commissions on your Account page to view the finished model.";
      }
    } catch (error) {
      if (refs.videoProgressLabel) refs.videoProgressLabel.textContent = `Failed: ${error.message}`;
      if (refs.videoModelLinks) {
        refs.videoModelLinks.textContent = "Worker unreachable or job failed — check the tunnel is up and try again.";
      }
    } finally {
      refs.runVideoButton.disabled = false;
    }
  }

  // Reached from dashboard.html's "View model" action on a completed video
  // job (create.html?videoJob=<id>) — loads the already-uploaded glb/stl
  // straight from Storage (no worker/tunnel dependency at this point) and
  // re-enables the normal checkout flow exactly as if just generated.
  async function loadVideoJobFromQuery() {
    const jobId = new URLSearchParams(window.location.search).get("videoJob");
    if (!jobId || !window.db) return;

    const { data: job } = await window.db.getVideoJob(jobId);
    if (!job || !job.glb_path) return;

    setMode("video");
    if (refs.videoProgress) refs.videoProgress.hidden = false;
    if (refs.videoProgressLabel) {
      refs.videoProgressLabel.textContent = `Done — score ${job.score ?? "?"}/100 (${job.badge ?? "n/a"})`;
    }
    setVideoProgress(refs.videoProgressFill, 100);

    currentStlUrl = job.stl_path || null;
    currentUploadedFile = null;
    if (refs.engineStatus) refs.engineStatus.textContent = "Video reconstruction worker";
    if (refs.meshStats) refs.meshStats.textContent = job.badge ? `Score ${job.score}/100 (${job.badge})` : "Model ready";
    if (refs.printabilityStatus) refs.printabilityStatus.textContent = job.badge || "Needs slicer check";
    if (refs.textureStatus) refs.textureStatus.textContent = "Baked atlas";
    refs.orderStatus.textContent = "Model generated";
    refs.orderName.textContent = "Video reconstruction";

    await setGeneratedPreview(job.glb_path, null);
    if (refs.videoModelLinks) refs.videoModelLinks.textContent = "Model loaded from your finished reconstruction — preview above.";
  }

  // --- Event listeners ---

  $$("[data-mode]").forEach((button) => button.addEventListener("click", () => setMode(button.dataset.mode)));

  refs.fileInput.addEventListener("change", () => {
    if (!refs.fileInput.files.length) return;
    const file = refs.fileInput.files[0];
    refs.fileName.textContent = file.name;

    if (currentMode === "video") {
      currentVideoFile = file;
      currentStlUrl = null;
      currentUploadedFile = null;
      glbPreviewed = false;
      hideGlbPreview();
      previewState = "waiting";
      refs.requestStatus.textContent = "Video ready";
      refs.viewerBadge.textContent = "Ready for worker";
      if (refs.videoModelLinks) refs.videoModelLinks.textContent = "Video loaded. Click \"Start reconstruction\" to run the worker.";
    } else if (currentMode === "photo" || file.type.startsWith("image/")) {
      currentImageFile = file;
      currentStlUrl = null;       // new photo resets any previous worker output
      currentUploadedFile = null;
      glbPreviewed = false;
      hideGlbPreview();
      previewState = "waiting";
      refs.requestStatus.textContent = "Photo ready";
      refs.viewerBadge.textContent = "Ready for worker";
      if (refs.textureStatus) refs.textureStatus.textContent = "Waiting";
      refs.modelLinks.textContent = "Image loaded. Generate with the local worker or external compute.";
    } else {
      // Model file uploaded in model mode — load GLB in viewer, show badge for other formats
      currentUploadedFile = file;
      currentStlUrl = null;
      refs.requestStatus.textContent = "Uploaded";
      refs.orderStatus.textContent = "Model uploaded";
      refs.orderName.textContent = "Uploaded model print";
      if (refs.engineStatus) refs.engineStatus.textContent = "Uploaded model";
      if (refs.meshStats) refs.meshStats.textContent = file.name;
      if (refs.printabilityStatus) refs.printabilityStatus.textContent = "Pending review";
      if (refs.textureStatus) refs.textureStatus.textContent = "Unknown";

      if (file.name.toLowerCase().endsWith(".glb")) {
        const objectUrl = URL.createObjectURL(file);
        refs.viewerShell.classList.add("has-glb");
        refs.glbViewer.hidden = false;
        refs.viewerBadge.textContent = "Loading model…";
        ensureModelViewer().then((viewer) => {
          viewer.load(objectUrl).catch(() => {
            refs.viewerShell.classList.remove("has-glb");
            refs.viewerBadge.textContent = "Preview unavailable";
          });
        });
      } else {
        refs.viewerBadge.textContent = "Model uploaded — GLB preview only";
      }
    }
  });

  [refs.sizeRange, refs.quantityRange].forEach((input) => input?.addEventListener("input", updateQuote));
  refs.cleanupSelect?.addEventListener("change", updateQuote);
  refs.regionSelect?.addEventListener("change", updateQuote);

  $$(".material").forEach((button) => button.addEventListener("click", () => {
    $$(".material").forEach((item) => item.classList.remove("is-selected"));
    button.classList.add("is-selected");
    selectedMaterial = button.dataset.material;
    updateQuote();
  }));

  $$(".preset-button").forEach((button) => button.addEventListener("click", () => {
    $$(".preset-button").forEach((item) => item.classList.remove("is-selected"));
    button.classList.add("is-selected");
    refs.workerUrlInput.value = button.dataset.workerUrl;
  }));

  refs.runWorkerButton.addEventListener("click", runWorkerGeneration);
  refs.runVideoButton?.addEventListener("click", runVideoWorkerGeneration);

  refs.rotateToggle.addEventListener("click", () => {
    rotating = !rotating;
    refs.rotateToggle.textContent = rotating ? "Pause preview" : "Resume preview";
  });

  refs.approveButton.addEventListener("click", () => {
    refs.orderStatus.textContent = "Model approved";
    refs.requestStatus.textContent = "Approved";
    refs.viewerBadge.textContent = "Approved";
  });

  function showCommissionSuccess(jobId, jobTitle) {
    const overlay = document.createElement("div");
    overlay.className = "auth-overlay is-open";

    const modal = document.createElement("div");
    modal.className = "auth-modal commission-success-modal is-open";
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    modal.setAttribute("aria-label", "Commission submitted");

    modal.innerHTML = `
      <div class="cs-icon" aria-hidden="true">
        <svg width="36" height="36" viewBox="0 0 36 36" fill="none">
          <circle cx="18" cy="18" r="18" fill="var(--color-accent-soft)"/>
          <path d="M11 18.5l5 5 9-10" stroke="var(--color-primary)" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>
        </svg>
      </div>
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

  refs.checkoutButton.addEventListener("click", () => {
    if ((currentMode === "photo" || currentMode === "video") && !glbPreviewed) {
      showToast("Generate and preview your 3D model before routing to makers.");
      return;
    }
    const isApproved = refs.orderStatus.textContent === "Model approved";
    const meshText   = refs.meshStats?.textContent;
    const hasModel   = meshText && meshText !== "No model yet" && meshText !== "No model";

    let status;
    if (isApproved)    status = "ready_to_print";
    else if (hasModel) status = "needs_cleanup";
    else               status = "needs_quote";

    const brief    = refs.ideaText.value.trim();
    if (!brief && !hasModel) { showToast("Please describe your commission or upload a model."); return; }
    const size     = Number(refs.sizeRange.value);
    const qty      = Number(refs.quantityRange.value);
    const matLabel = { PLA: "PLA", Resin: "Resin", NylonFDM: "Nylon" }[selectedMaterial] || "PLA";
    const complexity = size > 9 ? "complex" : size > 6 ? "moderate" : "simple";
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
      description: brief || "Custom commission routed from FotosCraft.",
      status,
      price_min:    budget ? Math.round(budget * 0.85) : null,
      price_max:    budget ? Math.round(budget * 1.15) : null,
      bids:         0,
      timeline_days: size > 8 ? 10 : size > 5 ? 6 : 4,
      materials:    [matLabel],
      complexity,
      region:       "North America",
      created_at:   new Date().toISOString(),
      mesh_stats:   hasModel ? meshText : null,
      printability: refs.printabilityStatus?.textContent || "Pending",
      large:        size > 9,
    };

    const doRoute = async () => {
      job.owner_id = window.auth?.getUser()?.id || null;

      // Upload the print file to Supabase Storage so the maker can download it after acceptance
      if (window.db?._client && job.owner_id) {
        try {
          if (currentStlUrl) {
            const res = await fetch(currentStlUrl);
            if (res.ok) {
              const blob = await res.blob();
              job.file_url = await window.db.uploadJobFile(job.owner_id, id, blob, "model.stl");
            }
          } else if (currentUploadedFile) {
            const ext = currentUploadedFile.name.split(".").pop().toLowerCase() || "bin";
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
      refs.requestStatus.textContent = "Maker match";
      window.posthog?.capture("commission_submitted", { job_id: id });
      showCommissionSuccess(id, title);
    };

    if (window.auth) {
      window.auth.requireAuth(doRoute);
    } else {
      doRoute();
    }
  });

  updateQuote();
  requestAnimationFrame(drawModel);
  loadVideoJobFromQuery();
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
