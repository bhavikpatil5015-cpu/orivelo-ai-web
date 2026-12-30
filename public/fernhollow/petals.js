// Falling petals over the original valley canvas (behind the type). Depth layers, 3D flip, sway,
// cursor repel parallax, and a gust outward while the hero cue/CTA is hovered.
(() => {
  const cv = document.getElementById('petals'); if (!cv) return;
  const ctx = cv.getContext('2d'); if (!ctx) return;
  const COLS = [['#c93a7c', '#ffc2de'], ['#d8466e', '#ffd0d9'], ['#7c4ad0', '#e0cbff'], ['#e2804a', '#ffdcb4'], ['#b0378f', '#ffb3e0']];
  const BLURS = [0, 1.5, 4, 8];
  const lowPower =
    (typeof navigator.hardwareConcurrency === 'number' && navigator.hardwareConcurrency <= 4) ||
    (typeof navigator.deviceMemory === 'number' && navigator.deviceMemory <= 4) ||
    Math.min(innerWidth, innerHeight) <= 767;
  // Pre-render each colour x blur once (per-frame canvas blur filters are expensive).
  const sprites = COLS.map(([a, b]) => BLURS.map(bl => {
    const s = 64, pad = 20, c = document.createElement('canvas'); c.width = c.height = s + pad * 2;
    const g = c.getContext('2d');
    if (!g) return c;
    g.filter = bl ? `blur(${bl}px)` : 'none';
    g.translate(pad + s / 2, pad + s / 2);
    const gr = g.createLinearGradient(0, -s * 0.45, 0, s * 0.45); gr.addColorStop(0, b); gr.addColorStop(1, a);
    g.fillStyle = gr; g.beginPath();
    g.moveTo(0, s * 0.45); g.bezierCurveTo(s * 0.34, s * 0.25, s * 0.3, -s * 0.3, s * 0.04, -s * 0.44);
    g.lineTo(0, -s * 0.38); g.lineTo(-s * 0.04, -s * 0.44); g.bezierCurveTo(-s * 0.3, -s * 0.3, -s * 0.34, s * 0.25, 0, s * 0.45); g.fill();
    return c;
  }));
  let W = 0, H = 0, dpr = 1, P = [], mx = 0.5, my = 0.5, sx = 0, sy = 0, gust = 0, gustT = 0, alpha = 0, last = performance.now();
  const N = () => {
    const area = Math.round(innerWidth * innerHeight / (lowPower ? 26000 : 19000));
    const maxN = lowPower ? 36 : 74;
    const minN = lowPower ? 16 : 28;
    return Math.min(maxN, Math.max(minN, area));
  };
  function make(p, top) {
    p.z = Math.random();                                   // 0 far .. 1 near
    p.size = 9 + Math.pow(p.z, 2) * 44;
    p.x = Math.random() * W; p.y = top ? -60 - Math.random() * H * 0.3 : Math.random() * H;
    p.vy = 18 + p.z * 46 + Math.random() * 10; p.sway = 14 + Math.random() * 30; p.fs = 0.5 + Math.random() * 0.9;
    p.ph = Math.random() * 6.28; p.rot = Math.random() * 6.28; p.vr = (Math.random() - 0.5) * 1.6;
    p.flip = Math.random() * 6.28; p.vf = 1.2 + Math.random() * 2.2; p.c = (Math.random() * COLS.length) | 0;
    p.gx = 0; p.gy = 0; return p;
  }
  function resize() {
    dpr = Math.min(devicePixelRatio || 1, lowPower ? 1 : 1.25);
    W = Math.max(1, innerWidth); H = Math.max(1, innerHeight);
    cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const n = N(); while (P.length < n) P.push(make({}, false)); P.length = n;
  }
  window.__orvGust = (active) => { gustT = active ? 1 : 0; };
  addEventListener('resize', resize, { passive: true }); resize();
  addEventListener('pointermove', e => { mx = e.clientX / W; my = e.clientY / H; }, { passive: true });
  const go = document.getElementById('go');
  if (go) { go.addEventListener('mouseenter', () => { gustT = 1; }); go.addEventListener('mouseleave', () => { gustT = 0; }); }
  const ui = document.getElementById('ui');
  function frame(now) {
    requestAnimationFrame(frame);
    if (window.__orvPaused || document.hidden) { last = now; return; }
    const dt = Math.min(0.05, Math.max(0.001, (now - last) / 1000)); last = now;
    const targetAlpha = ui && ui.classList.contains('on') ? 1 : 0;
    alpha += (targetAlpha - alpha) * Math.min(1, dt * 1.3);
    if (alpha <= 0.01) return;
    gust += (gustT - gust) * Math.min(1, dt * 2.6);
    sx += (mx - 0.5 - sx) * Math.min(1, dt * 3.2); sy += (my - 0.5 - sy) * Math.min(1, dt * 3.2);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const t = now / 1000;
    const invW = W / 2, invH = H / 2;
    for (let i = 0; i < P.length; i++) {
      const p = P[i];
      p.y += p.vy * dt * (1 + gust * 0.65); p.rot += p.vr * dt; p.flip += p.vf * dt;
      const dx = p.x - invW, dy = p.y - invH, dl = Math.hypot(dx, dy) || 1;
      p.gx += ((dx / dl) * gust * 250 * (0.4 + p.z) - p.gx * 1.5) * dt * 1.8;
      p.gy += ((dy / dl) * gust * 155 - p.gy * 1.5) * dt * 1.8;
      p.x += p.gx * dt; p.y += p.gy * dt;
      if (p.y > H + 60 || p.x < -120 || p.x > W + 120) make(p, true);
      const px = p.x + Math.sin(t * p.fs + p.ph) * p.sway - sx * 56 * (0.2 + p.z);
      const py = p.y - sy * 32 * (0.2 + p.z);
      const bl = p.z > 0.88 ? 3 : p.z > 0.72 ? 2 : p.z < 0.12 ? 1 : 0;
      const img = sprites[p.c][bl], s = p.size * img.width / 64;
      const flipCos = Math.abs(Math.cos(p.flip));
      ctx.globalAlpha = alpha * (0.58 + p.z * 0.42) * (0.55 + 0.45 * flipCos);
      ctx.setTransform(dpr, 0, 0, dpr, px * dpr, py * dpr);
      ctx.rotate(p.rot); ctx.scale(0.24 + 0.76 * flipCos, 1);
      ctx.drawImage(img, -s / 2, -s / 2, s, s);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.globalAlpha = 1;
  }
  requestAnimationFrame(frame);
})();
