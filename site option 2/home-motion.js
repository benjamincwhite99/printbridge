// Homepage-only: canvas "morph" logo animation + the two pinned/scrubbed
// scrollytelling sections (morph, pipeline). Everything else on this page
// (hero, thesis, personas, faq, cta) uses the site's existing .reveal /
// initScrollReveals() system in app.js — no GSAP needed for those.
//
// gsap/ScrollTrigger/Lenis are loaded via CDN <script defer> tags before this
// file, in document order, so by the time this runs they're either present
// or they failed to load — no retry/poll loop needed either way.
(function () {
  const root = document.querySelector('[data-fc="morph"]');
  if (!root) return; // not the homepage

  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const libs = window.gsap && window.ScrollTrigger && window.Lenis;
  const mobile = window.innerWidth < 860;

  const canvas = document.querySelector("[data-morph-canvas]");
  const progressBar = document.querySelector("[data-morph-progress]");
  let dpr = 1;
  let morphP = 0;
  let raf = null;
  let visible = true;
  const t0 = performance.now();

  function material() {
    return "#059669";
  }

  function sizeCanvas() {
    if (!canvas) return;
    const r = canvas.getBoundingClientRect();
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.max(2, Math.round(r.width * dpr));
    canvas.height = Math.max(2, Math.round(r.height * dpr));
  }

  function drawMorph(p, time) {
    if (!canvas || !canvas.getContext) return;
    const ctx = canvas.getContext("2d");
    const W = canvas.width, H = canvas.height;
    ctx.clearRect(0, 0, W, H);

    const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
    const ss = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
    const lerp = (a, b, t) => a + (b - a) * t;
    const hex2rgb = (h) => { h = h.replace("#", ""); return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)]; };
    const mix = (c1, c2, t) => { const a = hex2rgb(c1), b = hex2rgb(c2); return `rgb(${Math.round(lerp(a[0], b[0], t))},${Math.round(lerp(a[1], b[1], t))},${Math.round(lerp(a[2], b[2], t))})`; };

    const INK = "#0f172a", ACC = material(), ACC2 = "#0f766e";

    const flatAlpha = 1 - ss(0.05, 0.18, p);
    const group3d = ss(0.11, 0.23, p);
    const tilt = ss(0.13, 0.33, p);
    const wireIn = ss(0.15, 0.30, p);
    const wireOut = ss(0.40, 0.54, p);
    const wireAlpha = wireIn * (1 - wireOut);
    const solidA = ss(0.46, 0.60, p);
    const buildFrac = ss(0.48, 0.80, p);
    const logoT = ss(0.84, 1.0, p);

    const inkRects = [[0, 0, 20, 64], [0, 0, 44, 18], [0, 27, 34, 17]];
    const grnRects = [[8, 8, 20, 64], [8, 8, 44, 18], [8, 35, 34, 17]];
    const LW = 52, LH = 72;

    const cx = W / 2, cy = H / 2;
    const s = (H * 0.5) / LH;
    const lockupScale = lerp(1, 0.8, logoT);
    const idle = reduced ? 0 : Math.sin(time * 0.0009) * (mobile ? 2 : 4) * (1 - logoT);

    const rectsPath = (rects, ox, oy) => { const pth = new Path2D(); rects.forEach(r => pth.rect(r[0] + ox, r[1] + oy, r[2], r[3])); return pth; };

    ctx.save();
    ctx.translate(cx, cy - logoT * H * 0.11 + idle);
    ctx.scale(s * lockupScale, s * lockupScale);
    ctx.translate(-LW / 2, -LH / 2);

    ctx.save();
    ctx.globalAlpha = 0.10 * (1 - logoT);
    ctx.fillStyle = INK;
    ctx.beginPath(); ctx.ellipse(LW / 2, LH + 6, 26, 5, 0, 0, Math.PI * 2); ctx.fill();
    ctx.restore();

    if (flatAlpha > 0.01) {
      ctx.save(); ctx.globalAlpha = flatAlpha;
      ctx.fillStyle = ACC; ctx.fill(rectsPath(grnRects, 0, 0));
      ctx.fillStyle = INK; ctx.fill(rectsPath(inkRects, 0, 0));
      ctx.restore();
    }

    if (group3d > 0.01) {
      ctx.save(); ctx.globalAlpha = group3d;
      const ddx = 10 * tilt * (1 - logoT), ddy = -8 * tilt * (1 - logoT);
      const steps = 10;
      const yTop = 64 * (1 - buildFrac) - 1;
      const frontPath = rectsPath(inkRects, 0, 0);

      if (solidA > 0.01) {
        ctx.save();
        ctx.globalAlpha = group3d * solidA;
        ctx.beginPath(); ctx.rect(-60, yTop, 220, 280); ctx.clip();

        for (let i = steps; i >= 1; i--) {
          const t = i / steps;
          ctx.fillStyle = mix(INK, ACC, 0.18 + 0.32 * (1 - t));
          ctx.fill(rectsPath(inkRects, ddx * t, ddy * t));
        }
        ctx.fillStyle = ACC;
        ctx.fill(frontPath);

        ctx.save();
        ctx.clip(frontPath);
        ctx.strokeStyle = "rgba(255,255,255," + (0.13 * (1 - logoT)).toFixed(3) + ")"; ctx.lineWidth = 0.6;
        for (let ly = 1; ly < 64; ly += 2.4) { ctx.beginPath(); ctx.moveTo(-2, ly); ctx.lineTo(46, ly); ctx.stroke(); }
        ctx.restore();

        ctx.restore();

        if (buildFrac > 0.02 && buildFrac < 0.98) {
          ctx.save();
          ctx.strokeStyle = ACC; ctx.lineWidth = 1.4; ctx.shadowColor = ACC; ctx.shadowBlur = 8;
          ctx.beginPath(); ctx.moveTo(-4, yTop); ctx.lineTo(48, yTop); ctx.stroke();
          ctx.shadowBlur = 0; ctx.fillStyle = ACC;
          const hx = -4 + (Math.sin(time * 0.004) * 0.5 + 0.5) * 50;
          ctx.fillRect(hx - 3, yTop - 3.5, 6, 3.5);
          ctx.restore();
        }
      }

      if (logoT > 0.001) {
        ctx.save(); ctx.globalAlpha = group3d * logoT;
        ctx.fillStyle = ACC; ctx.fill(rectsPath(grnRects, 0, 0));
        ctx.fillStyle = INK; ctx.fill(rectsPath(inkRects, 0, 0));
        ctx.restore();
      }

      if (wireAlpha > 0.01) {
        ctx.save(); ctx.globalAlpha = group3d * wireAlpha;
        ctx.strokeStyle = ACC2; ctx.lineWidth = 0.7; ctx.lineJoin = "round";
        ctx.save(); ctx.globalAlpha *= 0.45; ctx.stroke(rectsPath(inkRects, ddx, ddy)); ctx.restore();
        ctx.stroke(frontPath);
        ctx.beginPath();
        const corners = [[0, 0], [44, 0], [44, 18], [20, 18], [20, 27], [34, 27], [34, 44], [20, 44], [20, 64], [0, 64]];
        corners.forEach(pt => { ctx.moveTo(pt[0], pt[1]); ctx.lineTo(pt[0] + ddx, pt[1] + ddy); });
        ctx.stroke();
        ctx.save(); ctx.clip(frontPath); ctx.globalAlpha *= 0.55;
        for (let ly = 4; ly < 64; ly += 6) { ctx.beginPath(); ctx.moveTo(-2, ly); ctx.lineTo(46, ly); ctx.stroke(); }
        ctx.restore();
        ctx.restore();
      }
      ctx.restore();
    }

    ctx.restore();

    const wm = ss(0.5, 1.0, logoT);
    if (wm > 0.01) {
      ctx.save();
      ctx.globalAlpha = wm;
      const markHalf = (H * 0.5) * lockupScale * 0.5;
      const wy = (cy - logoT * H * 0.11) + markHalf + H * 0.055;
      const fs = Math.round(H * 0.088);
      ctx.fillStyle = INK;
      ctx.textAlign = "center"; ctx.textBaseline = "middle";
      ctx.font = "800 " + fs + "px Inter, system-ui, sans-serif";
      try { ctx.letterSpacing = (-(fs * 0.03)).toFixed(2) + "px"; } catch (e) {}
      ctx.fillText("FotosCraft", cx, wy);
      ctx.restore();
    }
  }

  function updateMorphUI(p) {
    const idx = p < 0.2 ? 0 : p < 0.42 ? 1 : p < 0.84 ? 2 : 3;
    document.querySelectorAll("[data-cap]").forEach(el => {
      const active = +el.getAttribute("data-cap") === idx;
      el.style.background = active ? "var(--color-accent-soft)" : "transparent";
      el.style.borderColor = active ? "color-mix(in oklch, var(--color-accent) 30%, transparent)" : "transparent";
      const b = el.querySelector("b");
      if (b) { b.style.background = active ? "var(--color-accent)" : "var(--color-surface-2)"; b.style.color = active ? "#fff" : "var(--color-subtle)"; }
    });
    const q = document.querySelector("[data-quote-card]");
    if (q) { const show = p > 0.46 && p < 0.9; q.style.opacity = show ? "1" : "0"; q.style.transform = show ? "translateY(0)" : "translateY(16px)"; q.style.transition = "opacity 0.4s var(--ease), transform 0.4s var(--ease)"; }
  }

  function startMorphLoop() {
    visible = true;
    const draw = () => {
      if (visible && !document.hidden) drawMorph(morphP, performance.now() - t0);
      raf = requestAnimationFrame(draw);
    };
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(draw);

    if (canvas && "IntersectionObserver" in window) {
      new IntersectionObserver((entries) => {
        visible = entries.some(e => e.isIntersecting);
      }, { threshold: 0.01 }).observe(canvas);
    }
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) drawMorph(morphP, performance.now() - t0);
    });
  }

  function buildCtaLayers() {
    const box = document.querySelector("[data-cta-layers]");
    if (!box) return;
    let svg = '<svg width="100%" height="100%" preserveAspectRatio="none" style="position:absolute;inset:0;">';
    for (let y = 8; y < 200; y += 7) svg += `<line x1="0" y1="${y}" x2="100%" y2="${y}" stroke="rgba(255,255,255,0.05)" stroke-width="1"/>`;
    svg += "</svg>";
    box.innerHTML = svg;
  }

  function setupMorphScroll() {
    const stage = document.querySelector("[data-morph-stage]");
    const bar = progressBar;
    if (mobile) {
      gsap.to(root, {
        scrollTrigger: {
          trigger: root, start: "top 80%", end: "bottom 20%", scrub: true,
          onUpdate: (self) => { morphP = self.progress; if (bar) bar.style.width = (self.progress * 100) + "%"; updateMorphUI(self.progress); },
        },
      });
      return;
    }
    ScrollTrigger.create({
      trigger: root, start: "top top", end: "+=2400", pin: stage, scrub: 0.4, anticipatePin: 1,
      onUpdate: (self) => { morphP = self.progress; if (bar) bar.style.width = (self.progress * 100) + "%"; updateMorphUI(self.progress); },
    });
  }

  function setupPipelineScroll() {
    const pipeline = document.querySelector('[data-fc="pipeline"]');
    const stage = document.querySelector("[data-pipe-stage]");
    const steps = document.querySelectorAll("[data-pipe-step]");
    const bars = document.querySelectorAll("[data-pipe-bar]");
    const count = document.querySelector("[data-pipe-count]");
    if (!pipeline) return;
    if (mobile) {
      steps.forEach(el => {
        gsap.to(el, { opacity: 1, y: 0, duration: 0.6, ease: "power2.out", scrollTrigger: { trigger: el, start: "top 88%" } });
      });
      return;
    }
    steps.forEach(s => { s.style.opacity = "0.16"; });
    ScrollTrigger.create({
      trigger: pipeline, start: "top top", end: "+=2600", pin: stage, scrub: 0.4, anticipatePin: 1,
      onUpdate: (self) => {
        const p = self.progress;
        const n = steps.length;
        steps.forEach((el, i) => {
          const segStart = i / n;
          const local = Math.max(0, Math.min(1, (p - segStart) / (1 / n)));
          el.style.opacity = (0.16 + 0.84 * local).toFixed(3);
          el.style.transform = `translateY(${(40 * (1 - local)).toFixed(1)}px)`;
          const bar = bars[i];
          if (bar) {
            let fill = bar.firstChild;
            if (!fill) { fill = document.createElement("span"); fill.style.cssText = "position:absolute;left:0;top:0;height:100%;background:var(--color-accent);border-radius:2px;"; bar.appendChild(fill); }
            fill.style.width = (local * 100) + "%";
          }
        });
        const active = Math.min(n, Math.floor(p * n) + 1);
        if (count) count.textContent = String(active).padStart(2, "0");
      },
    });
  }

  sizeCanvas();

  if (reduced || !libs) {
    morphP = 0.94; // static poster: resolved into the FotosCraft logo
    drawMorph(morphP, 0);
    buildCtaLayers();
    if (!libs && !reduced) {
      // GSAP/ScrollTrigger/Lenis failed to load — pipeline steps still need
      // to be visible rather than stuck at their inline opacity:0.16.
      document.querySelectorAll("[data-pipe-step]").forEach(el => { el.style.opacity = "1"; el.style.transform = "none"; });
    }
  } else {
    gsap.registerPlugin(ScrollTrigger);
    if (!mobile) {
      const lenis = new Lenis({ duration: 1.05, easing: (t) => Math.min(1, 1.001 - Math.pow(2, -10 * t)), smoothWheel: true });
      lenis.on("scroll", ScrollTrigger.update);
      gsap.ticker.add((time) => lenis.raf(time * 1000));
    }
    gsap.ticker.lagSmoothing(0);
    setupMorphScroll();
    setupPipelineScroll();
    buildCtaLayers();
    startMorphLoop();
  }

  let rz;
  window.addEventListener("resize", () => {
    clearTimeout(rz);
    rz = setTimeout(() => {
      sizeCanvas();
      if (!raf) drawMorph(morphP, performance.now() - t0);
    }, 150);
  });
})();
