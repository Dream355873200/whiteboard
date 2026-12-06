import type { BrushConfig, BrushPreset } from '../protocol/types';

/** Mulberry32 deterministic PRNG so pencil/watercolor grain matches identically across clients. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface StrokeRenderInput {
  offsetX: number;
  offsetY: number;
  scaleX?: number;
  scaleY?: number;
  points: number[][]; // [dx, dy, pressure(0..255), tiltX, tiltY]
  strokeColor: string;
  strokeWidth: number;
  opacity: number;
  brush?: BrushConfig;
}

/**
 * Deterministic multi-brush stroke renderer.
 * Supports:
 *  - pen: smooth variable-width calligraphic ink based on stylus pressure
 *  - pencil: grainy textured dabs responding to pressure & stylus tilt (side-shading)
 *  - highlighter: translucent flat-nib chisel marker with multiply blending
 *  - watercolor: soft layered wash dabs with pressure-controlled spread & opacity
 *  - willow: willow-leaf brush — ribbon outline with graceful entry/exit taper to a sharp tip
 */
export function renderBrushStroke(ctx: CanvasRenderingContext2D, input: StrokeRenderInput): void {
  const { points, strokeColor, strokeWidth, opacity, offsetX, offsetY } = input;
  if (!points || points.length === 0) return;

  const sx = input.scaleX ?? 1;
  const sy = input.scaleY ?? 1;
  const preset: BrushPreset = input.brush?.preset ?? 'pen';
  const seed = input.brush?.seed ?? 1;

  const absPts = points.map((p) => [
    offsetX + p[0] * sx,
    offsetY + p[1] * sy,
    Math.max(0.05, Math.min(1, (p[2] ?? 128) / 255)),
    p[3] ?? 0,
    p[4] ?? 0,
  ]);

  ctx.save();
  switch (preset) {
    case 'pen':
      drawVariableWidthPen(ctx, absPts, strokeColor, strokeWidth, opacity);
      break;
    case 'pencil':
      drawPencil(ctx, absPts, strokeColor, strokeWidth, opacity, seed);
      break;
    case 'highlighter':
      drawHighlighter(ctx, absPts, strokeColor, strokeWidth, opacity);
      break;
    case 'watercolor':
      drawWatercolor(ctx, absPts, strokeColor, strokeWidth, opacity, seed);
      break;
    case 'willow':
      drawWillow(ctx, absPts, strokeColor, strokeWidth, opacity);
      break;
  }
  ctx.restore();
}

/**
 * 柳叶笔 (willow-leaf brush): builds a closed ribbon outline around the path whose width
 * follows stylus pressure, tapers gently at entry and sweeps to a sharp leaf tip at exit.
 * Pure geometric outline fill — fully deterministic across clients, zero randomness.
 */
function drawWillow(
  ctx: CanvasRenderingContext2D,
  pts: number[][],
  color: string,
  baseWidth: number,
  opacity: number
): void {
  ctx.globalAlpha = opacity;
  ctx.fillStyle = color;

  const n = pts.length;
  if (n === 1) {
    const r = Math.max(0.5, baseWidth * 0.35);
    ctx.beginPath();
    ctx.arc(pts[0][0], pts[0][1], r, 0, Math.PI * 2);
    ctx.fill();
    return;
  }

  const widthAt = (i: number): number => {
    const p = pts[i][2];
    let w = baseWidth * (0.32 + p * 1.35);
    // Gentle entry taper (leaf stem grows out of the pen-down point)
    const taperIn = Math.min(3, n - 1);
    if (i < taperIn) w *= (i + 1) / (taperIn + 1);
    // Long graceful exit sweep to a sharp willow tip
    const taperOut = Math.max(4, Math.min(n - 1, Math.round(baseWidth * 2.4) + 6));
    const fromEnd = n - 1 - i;
    if (fromEnd < taperOut) w *= Math.max(0.05, fromEnd / taperOut);
    return Math.max(0.12, w);
  };

  // Build left/right offset outlines along the path normals
  const left: number[][] = new Array(n);
  const right: number[][] = new Array(n);
  for (let i = 0; i < n; i++) {
    const prev = pts[Math.max(0, i - 1)];
    const next = pts[Math.min(n - 1, i + 1)];
    let dx = next[0] - prev[0];
    let dy = next[1] - prev[1];
    const len = Math.hypot(dx, dy);
    if (len < 1e-6) {
      dx = 1;
      dy = 0;
    } else {
      dx /= len;
      dy /= len;
    }
    const halfW = widthAt(i) * 0.5;
    left[i] = [pts[i][0] - dy * halfW, pts[i][1] + dx * halfW];
    right[i] = [pts[i][0] + dy * halfW, pts[i][1] - dx * halfW];
  }

  ctx.beginPath();
  ctx.moveTo(left[0][0], left[0][1]);
  for (let i = 1; i < n; i++) ctx.lineTo(left[i][0], left[i][1]);
  for (let i = n - 1; i >= 0; i--) ctx.lineTo(right[i][0], right[i][1]);
  ctx.closePath();
  ctx.fill();
}

function drawVariableWidthPen(
  ctx: CanvasRenderingContext2D,
  pts: number[][],
  color: string,
  baseWidth: number,
  opacity: number
): void {
  ctx.globalAlpha = opacity;
  ctx.fillStyle = color;
  ctx.strokeStyle = color;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  const widthForPressure = (p: number) => Math.max(0.75, baseWidth * (0.28 + p * 1.22));

  if (pts.length === 1) {
    const r = widthForPressure(pts[0][2]) * 0.5;
    ctx.beginPath();
    ctx.arc(pts[0][0], pts[0][1], r, 0, Math.PI * 2);
    ctx.fill();
    return;
  }

  // Draw directly through exact sampled points with smooth per-segment pressure interpolation.
  // Because segments pass strictly through every vertex (not midpoint-cut Bezier),
  // live drawing and committed strokes are pixel-identical (true WYSIWYG handwriting).
  for (let i = 1; i < pts.length; i++) {
    const p0 = pts[i - 1];
    const p1 = pts[i];
    const w0 = widthForPressure(p0[2]);
    const w1 = widthForPressure(p1[2]);
    const dist = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);

    // If pressure changes noticeably over a long segment, subdivide smoothly so width transitions cleanly.
    if (dist > 3 && Math.abs(w1 - w0) > 0.35) {
      const steps = Math.min(12, Math.ceil(dist / 2.5));
      for (let s = 0; s < steps; s++) {
        const t0 = s / steps;
        const t1 = (s + 1) / steps;
        const tm = (t0 + t1) * 0.5;
        ctx.lineWidth = w0 + (w1 - w0) * tm;
        ctx.beginPath();
        ctx.moveTo(p0[0] + (p1[0] - p0[0]) * t0, p0[1] + (p1[1] - p0[1]) * t0);
        ctx.lineTo(p0[0] + (p1[0] - p0[0]) * t1, p0[1] + (p1[1] - p0[1]) * t1);
        ctx.stroke();
      }
    } else {
      ctx.lineWidth = (w0 + w1) * 0.5;
      ctx.beginPath();
      ctx.moveTo(p0[0], p0[1]);
      ctx.lineTo(p1[0], p1[1]);
      ctx.stroke();
    }
  }
}

function drawPencil(
  ctx: CanvasRenderingContext2D,
  pts: number[][],
  color: string,
  baseWidth: number,
  opacity: number,
  seed: number
): void {
  const rand = mulberry32(seed);
  ctx.fillStyle = color;

  const stampAt = (x: number, y: number, pressure: number, tiltX: number, tiltY: number) => {
    const tiltMag = Math.min(1, Math.hypot(tiltX, tiltY) / 60);
    // Tilt widens the pencil nib like real graphite side-shading.
    const radius = Math.max(0.9, baseWidth * (0.45 + pressure * 0.65) * (1 + tiltMag * 1.1) * 0.5);
    const grainCount = Math.max(4, Math.min(18, Math.round(radius * 3.2)));
    const alpha = opacity * (0.18 + pressure * 0.55) * (1 - tiltMag * 0.25);

    ctx.globalAlpha = Math.max(0.05, Math.min(0.85, alpha));
    for (let g = 0; g < grainCount; g++) {
      const angle = rand() * Math.PI * 2;
      const dist = Math.sqrt(rand()) * radius;
      const gx = x + Math.cos(angle) * dist * (1 + Math.abs(tiltX) * 0.015);
      const gy = y + Math.sin(angle) * dist * (1 + Math.abs(tiltY) * 0.015);
      const dotR = 0.45 + rand() * Math.max(0.7, radius * 0.28);
      ctx.fillRect(gx - dotR * 0.5, gy - dotR * 0.5, dotR, dotR);
    }
  };

  if (pts.length === 1) {
    stampAt(pts[0][0], pts[0][1], pts[0][2], pts[0][3], pts[0][4]);
    return;
  }

  const spacing = Math.max(1.2, baseWidth * 0.28);
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    const dist = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const steps = Math.max(1, Math.ceil(dist / spacing));
    for (let s = 0; s <= steps; s++) {
      const t = s / steps;
      stampAt(
        a[0] + (b[0] - a[0]) * t,
        a[1] + (b[1] - a[1]) * t,
        a[2] + (b[2] - a[2]) * t,
        a[3] + (b[3] - a[3]) * t,
        a[4] + (b[4] - a[4]) * t
      );
    }
  }
}

function drawHighlighter(
  ctx: CanvasRenderingContext2D,
  pts: number[][],
  color: string,
  baseWidth: number,
  opacity: number
): void {
  ctx.globalCompositeOperation = 'multiply';
  ctx.globalAlpha = Math.min(0.42, opacity * 0.38);
  ctx.strokeStyle = color;
  ctx.lineWidth = Math.max(10, baseWidth * 3.4);
  ctx.lineCap = 'square';
  ctx.lineJoin = 'bevel';

  ctx.beginPath();
  ctx.moveTo(pts[0][0], pts[0][1]);
  if (pts.length === 1) {
    ctx.lineTo(pts[0][0] + 0.1, pts[0][1] + 0.1);
  } else {
    for (let i = 1; i < pts.length; i++) {
      const prev = pts[i - 1];
      const cur = pts[i];
      ctx.quadraticCurveTo(prev[0], prev[1], (prev[0] + cur[0]) * 0.5, (prev[1] + cur[1]) * 0.5);
    }
    const last = pts[pts.length - 1];
    ctx.lineTo(last[0], last[1]);
  }
  ctx.stroke();
}

function drawWatercolor(
  ctx: CanvasRenderingContext2D,
  pts: number[][],
  color: string,
  baseWidth: number,
  opacity: number,
  seed: number
): void {
  const rand = mulberry32(seed);
  ctx.fillStyle = color;

  const spacing = Math.max(2.0, baseWidth * 0.45);
  const dab = (x: number, y: number, pressure: number) => {
    const r = Math.max(2.5, baseWidth * (0.75 + pressure * 1.15));
    // Soft outer wash
    ctx.globalAlpha = opacity * (0.045 + pressure * 0.05);
    ctx.beginPath();
    ctx.arc(x + (rand() - 0.5) * r * 0.35, y + (rand() - 0.5) * r * 0.35, r * 1.35, 0, Math.PI * 2);
    ctx.fill();

    // Inner pigment core
    ctx.globalAlpha = opacity * (0.09 + pressure * 0.08);
    ctx.beginPath();
    ctx.arc(x + (rand() - 0.5) * r * 0.18, y + (rand() - 0.5) * r * 0.18, r * 0.8, 0, Math.PI * 2);
    ctx.fill();
  };

  if (pts.length === 1) {
    dab(pts[0][0], pts[0][1], pts[0][2]);
    return;
  }

  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    const dist = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const steps = Math.max(1, Math.ceil(dist / spacing));
    for (let s = 0; s <= steps; s++) {
      const t = s / steps;
      dab(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t);
    }
  }
}
