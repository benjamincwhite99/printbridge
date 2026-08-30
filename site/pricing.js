// Real-world pricing sourced from service bureau benchmarks (2025-2026):
// FDM rates: $0.10-0.18/g (material + machine time bundled), setup $6-8/job
// Resin: ~$100-150/L raw → $0.42/g at bureau markup, setup $15
// Nylon SLS: $1-3/cm³ at industrial bureaus → $1.20/g avg, setup $45
// Cleanup labor: $37-41/hr (US freelance/studio mid-range)
// Sources: 3dprinting.com, sigmafilament.com, MIT LMP shop, Formlabs SLS guide

const MATERIAL = {
  PLA: {
    label: "PLA (FDM)",
    density: 1.24,
    rate_per_g: 0.10,
    setup: 6,
    fdm: true,
    note: "Most common, good for display pieces and prototypes",
  },
  PETG: {
    label: "PETG (FDM)",
    density: 1.27,
    rate_per_g: 0.13,
    setup: 6,
    fdm: true,
    note: "Better heat & impact resistance than PLA, food-safe options available",
  },
  Resin: {
    label: "Resin (MSLA/SLA)",
    density: 1.10,
    rate_per_g: 0.42,
    setup: 15,
    fdm: false,
    note: "High detail, smooth surface — ideal for figurines, jewelry, dental",
  },
  NylonFDM: {
    label: "Nylon (FDM)",
    density: 1.12,
    rate_per_g: 0.18,
    setup: 8,
    fdm: true,
    note: "Flexible, tough, wear-resistant — requires enclosed printer",
  },
  NylonSLS: {
    label: "Nylon (SLS)",
    density: 0.95,
    rate_per_g: 1.20,
    setup: 45,
    fdm: false,
    note: "Industrial powder-bed process — no supports, excellent for complex geometry",
  },
};

// Infill fraction: FDM only; value = effective material fraction (shell + infill combined)
const INFILL_FRACTION = {
  "0.15": 0.26,
  "0.30": 0.40,
  "0.50": 0.56,
  "1.00": 1.00,
};

const INFILL_LABEL = {
  "0.15": "15% — lightweight / decorative",
  "0.30": "30% — standard",
  "0.50": "50% — structural",
  "1.00": "Solid — maximum strength",
};

const CLEANUP = {
  none:   { label: "None",               hours: 0,    rate: 0  },
  basic:  { label: "Support removal",    hours: 0.75, rate: 37 },
  mesh:   { label: "Mesh cleanup",       hours: 2.5,  rate: 38 },
  sculpt: { label: "Full sculpt/repair", hours: 4.5,  rate: 41 },
};

const SHIPPING = {
  "north-america": { label: "North America", base: 12, per_g: 0.010 },
  "europe":        { label: "Europe",        base: 28, per_g: 0.015 },
  "australia":     { label: "Australia",     base: 35, per_g: 0.018 },
  "rest":          { label: "Rest of world", base: 45, per_g: 0.020 },
};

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

function qtyDiscount(qty) {
  if (qty >= 11) return 0.20;
  if (qty >= 6)  return 0.15;
  if (qty >= 3)  return 0.10;
  return 0;
}

// Estimate solid model volume from longest dimension (cm)
// Empirical: typical organic models (figurines, props) have solid volume ≈ 0.08 × L³
// A 15cm figurine → ~270 cm³ solid → ~134g PLA at 30% infill. Aligns with real prints.
// Defined once in app.js, which loads before this file on pricing.html. A second
// top-level `function` of the same name does NOT throw — the later one silently
// wins — so duplicating it here was the same failure mode as PLATFORM_FEE_RATE
// with none of the noise. Same guard shape as FEE_RATE below.
const solidVolume = typeof solidVolumeCm3 === "function"
  ? solidVolumeCm3
  : (sizeCm) => 0.08 * Math.pow(sizeCm, 3);

function estimateWeightG(sizeCm, materialKey, infillKey) {
  const mat = MATERIAL[materialKey];
  const vol = solidVolume(sizeCm);
  const fill = mat.fdm ? (INFILL_FRACTION[infillKey] || 0.40) : 1.0;
  return vol * mat.density * fill;
}

function fmt(n) {
  return "$" + n.toFixed(2);
}

function calculate() {
  const sizeCm   = parseFloat(document.getElementById("calc-size").value)    || 10;
  const qty      = Math.max(1, parseInt(document.getElementById("calc-qty").value, 10) || 1);
  const matKey   = document.getElementById("calc-material").value;
  const infill   = document.getElementById("calc-infill").value;
  const cleanup  = document.getElementById("calc-cleanup").value;
  const region   = document.getElementById("calc-region").value;

  const mat         = MATERIAL[matKey];
  const weightG     = estimateWeightG(sizeCm, matKey, infill);
  const totalWeightG = weightG * qty;

  const materialCost = totalWeightG * mat.rate_per_g;
  const setupCost    = mat.setup;
  const cleanupCost  = CLEANUP[cleanup].hours * CLEANUP[cleanup].rate * qty;

  const preDiscount  = materialCost + setupCost + cleanupCost;
  const discountRate = qtyDiscount(qty);
  const discountAmt  = preDiscount * discountRate;
  const afterDiscount = preDiscount - discountAmt;

  const platformFee  = afterDiscount * FEE_RATE;
  const shippingCost = SHIPPING[region].base + totalWeightG * SHIPPING[region].per_g;
  const total        = afterDiscount + platformFee + shippingCost;

  return {
    matKey,
    sizeCm,
    qty,
    weightG: Math.round(weightG),
    totalWeightG: Math.round(totalWeightG),
    materialCost,
    setupCost,
    cleanupCost,
    discountRate,
    discountAmt,
    afterDiscount,
    platformFee,
    shippingCost,
    total,
    infill,
    region,
    cleanup,
  };
}

function updateDisplay(r) {
  const set = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.textContent = val;
  };

  set("out-weight",   `~${r.weightG}g per part · ${r.totalWeightG}g total`);
  set("out-material", fmt(r.materialCost));
  set("out-setup",    fmt(r.setupCost));
  set("out-cleanup",  r.cleanupCost > 0 ? fmt(r.cleanupCost) : "—");
  set("out-discount", r.discountAmt > 0 ? `–${fmt(r.discountAmt)} (${Math.round(r.discountRate * 100)}% qty)` : "—");
  set("out-platform", fmt(r.platformFee));
  set("out-shipping", fmt(r.shippingCost));

  const totalEl = document.getElementById("out-total");
  if (totalEl) {
    totalEl.textContent = fmt(r.total);
    totalEl.classList.add("bump");
    setTimeout(() => totalEl.classList.remove("bump"), 300);
  }

  // Show/hide infill row based on material
  const infillRow = document.getElementById("infill-row");
  if (infillRow) {
    infillRow.hidden = !MATERIAL[r.matKey].fdm;
  }

  // Update material note
  const noteEl = document.getElementById("material-note");
  if (noteEl) {
    noteEl.textContent = MATERIAL[r.matKey].note;
  }

  // Update size label
  const sizeLabel = document.getElementById("size-label");
  if (sizeLabel) {
    sizeLabel.textContent = `${r.sizeCm} cm`;
  }

  // Discount row visibility
  const discountRow = document.getElementById("discount-row");
  if (discountRow) discountRow.hidden = r.discountAmt <= 0;
}

function initPricingCalculator() {
  const inputs = ["calc-size", "calc-qty", "calc-material", "calc-infill", "calc-cleanup", "calc-region"];
  inputs.forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.addEventListener("input", () => updateDisplay(calculate()));
  });

  const cta = document.getElementById("calc-cta");
  if (cta) {
    cta.addEventListener("click", () => {
      const r = calculate();
      const params = new URLSearchParams({
        size: r.sizeCm,
        material: r.matKey,
        budget: Math.round(r.total),
      });
      window.location.href = `create.html?${params}`;
    });
  }

  // Initial render
  updateDisplay(calculate());
}

document.addEventListener("DOMContentLoaded", initPricingCalculator);
