/* ============================================================================
   FIGURE SHEET — homepage motion. No libraries; the previous GSAP/ScrollTrigger/
   Lenis trio came off this page with it.

   One authored moment: the register pair on Sheet 2. The specification column
   advances, the figure plate holds, and between lock points the plate drifts
   off register and eases back — the sheet snapping into alignment with the
   sentence that cites it.

   Secondary: figures draw themselves once on entry, the way a drawing is made.
   ========================================================================== */
(() => {
  "use strict";

  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;

  // ── Figures draw on entry ────────────────────────────────────────────────
  // Each stroke gets its own length so the dash animation is uniform in speed
  // rather than uniform in duration.
  const drawables = document.querySelectorAll(".draws");

  if (!reduced && drawables.length) {
    drawables.forEach((fig) => {
      fig.querySelectorAll(".fig-line, .fig-hair, .fig-lead, .fig-face").forEach((el) => {
        let len = 0;
        try { len = el.getTotalLength(); } catch { len = 0; }
        if (!len) return;
        el.style.setProperty("--len", len);
        // stagger by vertical position so the drawing builds, not blinks
        const box = el.getBBox();
        el.style.setProperty("--d", `${Math.min(0.5, Math.max(0, (box.y + 200) / 900)).toFixed(3)}s`);
      });
      fig.classList.add("is-armed");
    });

    const drawIO = new IntersectionObserver((entries) => {
      entries.forEach((e) => {
        if (!e.isIntersecting) return;
        e.target.classList.add("is-drawn");
        drawIO.unobserve(e.target);
      });
    }, { threshold: 0.25 });

    drawables.forEach((fig) => drawIO.observe(fig));
  }

  // ── The register pair ────────────────────────────────────────────────────
  const stack = document.getElementById("plate-stack");
  const steps = [...document.querySelectorAll(".fs-spec-step")];
  if (!stack || steps.length < 2) return;

  const states = [...stack.querySelectorAll(".fs-state")];
  const figTag = document.getElementById("state-fig");
  const nameTag = document.getElementById("state-name");
  const NAMES = ["Your video", "3D model", "Maker check", "Printed"];
  const FIGS = ["Fig. 2A", "Fig. 2B", "Fig. 2C", "Fig. 2D"];

  let current = -1;

  const lock = (i) => {
    if (i === current) return;
    current = i;
    steps.forEach((s, n) => s.classList.toggle("is-locked", n === i));
    states.forEach((s, n) => s.classList.toggle("is-live", n === i));
    if (figTag) figTag.textContent = FIGS[i] || "";
    if (nameTag) nameTag.textContent = NAMES[i] || "";
  };

  // A step owns the plate while its midpoint is nearest the viewport centre.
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
      const i = pick();
      lock(i);

      if (reduced) return;
      // Off-register between locks, back in register at each one.
      const r = steps[i].getBoundingClientRect();
      const t = Math.min(1, Math.max(0, (innerHeight / 2 - r.top) / (r.height || 1)));
      stack.style.transform = `translateY(${(Math.sin(t * Math.PI) * -14).toFixed(2)}px)`;
    });
  };

  addEventListener("scroll", onScroll, { passive: true });
  addEventListener("resize", onScroll, { passive: true });
  onScroll();
})();
