/* ============================================================================
   FIGURE SHEET — homepage motion. No libraries; the previous GSAP/ScrollTrigger/
   Lenis trio came off this page with it.

   One authored moment: the register pair on Sheet 2. The specification column
   advances, the figure plate holds, and each cited paragraph locks into
   register — the sheet snapping into alignment with the sentence that cites it.
   No transform on the plate: see the note at the lock handler below.

   Secondary: figures draw themselves once on entry, the way a drawing is made.
   ========================================================================== */
(() => {
  "use strict";

  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;

  // ── Figures draw on entry ────────────────────────────────────────────────
  // Each stroke gets its own length so the dash animation is uniform in speed
  // rather than uniform in duration.
  let drawIO = null;
  const observer = () => (drawIO ||= new IntersectionObserver((entries) => {
    entries.forEach((e) => {
      if (!e.isIntersecting) return;
      e.target.classList.add("is-drawn");
      drawIO.unobserve(e.target);
    });
  }, { threshold: 0.25 }));

  // Arms every .draws inside `root` (default: the document). Exposed as
  // FigureSheet.draw so content rendered after load — the dashboard builds its
  // cards from a fetch — joins the same draw-in as the figures instead of
  // needing a second animation system of its own.
  //
  // Idempotent, and deliberately keyed on measurement rather than on the
  // is-armed class: a card rendered into a `hidden` tab panel measures 0 and
  // must stay eligible for a real measurement once that tab is shown.
  const armDraws = (root) => {
    if (reduced) return;
    const scope = root || document;
    const figs = [...(scope.querySelectorAll?.(".draws") || [])];
    if (scope.classList?.contains("draws")) figs.unshift(scope);

    figs.forEach((fig) => {
      if (fig.dataset.fsMeasured === "1") return;
      let measured = 0;
      fig.querySelectorAll(".fig-line, .fig-hair, .fig-lead, .fig-face").forEach((el) => {
        let len = 0;
        try { len = el.getTotalLength(); } catch { len = 0; }
        if (!len) return;
        measured++;
        el.style.setProperty("--len", len);
        // A 24-unit icon is one mark, not a built drawing: no stagger, or the
        // strokes of a 14px glyph arrive visibly out of step with each other.
        if (fig.classList.contains("fc-icon")) { el.style.setProperty("--d", "0s"); return; }
        // stagger by vertical position so the drawing builds, not blinks
        try {
          const box = el.getBBox();
          el.style.setProperty("--d", `${Math.min(0.5, Math.max(0, (box.y + 200) / 900)).toFixed(3)}s`);
        } catch { /* unrendered: the default delay is fine */ }
      });
      if (measured) fig.dataset.fsMeasured = "1";
      fig.classList.add("is-armed");
      observer().observe(fig);
    });
  };

  window.FigureSheet = { draw: armDraws };
  armDraws(document);

  // ── The register pair ────────────────────────────────────────────────────
  const stack = document.getElementById("plate-stack");
  const steps = [...document.querySelectorAll(".fs-spec-step")];
  if (!stack || steps.length < 2) return;

  const states = [...stack.querySelectorAll(".fs-state")];
  const figTag = document.getElementById("state-fig");
  const nameTag = document.getElementById("state-name");
  const NAMES = ["Your video", "3D model", "Approved", "Printed object"];
  const FIGS = ["Step 1", "Step 2", "Step 3", "Step 4"];

  let current = -1;

  const lock = (i) => {
    if (i === current) return;
    current = i;
    steps.forEach((s, n) => s.classList.toggle("is-locked", n === i));
    states.forEach((s, n) => s.classList.toggle("is-live", n === i));
    if (figTag) figTag.textContent = FIGS[i] || "";
    if (nameTag) nameTag.textContent = NAMES[i] || "";
  };

  // The plate is sticky; the diagram simply cross-fades to whichever step is
  // nearest the viewport centre. No transform on the plate itself — that was
  // what made the block feel like it drifted while scrolling.
  const pick = () => {
    const mid = innerHeight / 2;
    let best = 0;
    let bestDist = Infinity;
    steps.forEach((s, i) => {
      const r = s.getBoundingClientRect();
      const d = Math.abs(r.top + r.height / 2 - mid);
      if (d < bestDist) { bestDist = d; best = i; }
    });
    return best;
  };

  let ticking = false;
  const onScroll = () => {
    if (ticking) return;
    ticking = true;
    requestAnimationFrame(() => {
      ticking = false;
      lock(pick());
    });
  };

  addEventListener("scroll", onScroll, { passive: true });
  addEventListener("resize", onScroll, { passive: true });
  onScroll();
})();
