/** Bounded, deterministic CSS 3D poses for a ribbon that unfolds into a gallery. */
const clamp = (n: number, min = 0, max = 1) => Math.max(min, Math.min(max, n));
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const smooth = (n: number) => n * n * (3 - 2 * n);

export function ribbonPose(width: number, height: number, index: number, progress: number) {
  const w = Math.max(1, width);
  const h = Math.max(1, height);
  const p = clamp(progress);
  const i = clamp(Math.floor(index), 0, 5);
  const gap = clamp(w * 0.012, 8, 18);
  const cardWidth = Math.max(1, Math.min((w - gap * 2) / 3, (h - gap) / 1.42, 375));
  const cardHeight = cardWidth * 0.71;
  const u = i / 5;
  const phase = u * Math.PI * 1.65 + p * Math.PI * 1.15;
  const q = smooth(clamp((p - 0.14) / 0.84));
  const ribbonX = w * (0.1 + u * 0.8) + Math.sin(phase) * w * 0.055;
  const ribbonY = h * (0.48 + 0.15 * Math.sin(phase));
  const depth = 32 + 115 * Math.cos(phase);
  const gridX = w / 2 + (i % 3 - 1) * (cardWidth + gap);
  const gridY = h / 2 + (Math.floor(i / 3) - 0.5) * (cardHeight + gap);
  return {
    width: cardWidth,
    height: cardHeight,
    x: mix(ribbonX, gridX, q),
    y: mix(ribbonY, gridY, q),
    z: mix(depth, 0, q),
    rotateY: mix(42 * Math.cos(phase), 0, q),
    rotateZ: mix(10 * Math.sin(phase - 0.6), 0, q),
    scale: mix(1.12, 1, q),
  };
}
