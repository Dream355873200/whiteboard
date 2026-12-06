import type { BrushConfig, BrushPreset, PencilGrade, StrokeCutout } from '../protocol/types';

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
  cutouts?: StrokeCutout[];
}

// Reusable scratch canvas for isolated destination-out cutout carving (e.g. partial-erased willow shapes)
let cutoutScratchCanvas: HTMLCanvasElement | null = null;

function getCutoutScratch(w: number, h: number): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null;
  if (!cutoutScratchCanvas) cutoutScratchCanvas = document.createElement('canvas');
  if (cutoutScratchCanvas.width < w) cutoutScratchCanvas.width = w;
  if (cutoutScratchCanvas.height < h) cutoutScratchCanvas.height = h;
  return cutoutScratchCanvas;
}

/**
 * Deterministic multi-brush stroke renderer.
 * Supports:
 *  - pen: smooth quadratic variable-width calligraphic ink based on stylus pressure
 *  - pencil: grainy graphite texture with adjustable hardness/darkness (2H / HB / 2B / 4B / 6B) & tilt shading
 *  - willow: lasso-fill silhouette (solid or hollow via brush.variant) with isolated cutout carving support
 *  - highlighter: translucent flat-nib chisel marker with multiply blending
 *  - watercolor: soft layered wash dabs with pressure-controlled spread & opacity
 */
export function renderBrushStroke(ctx: CanvasRenderingContext2D, input: StrokeRenderInput): void {
  const { points, strokeColor, strokeWidth, opacity, offsetX, offsetY } = input;
  if (!points || points.length === 0) return;

  const sx = input.scaleX ?? 1;
  const sy = input.scaleY ?? 1;
  const preset: BrushPreset = input.brush?.preset ?? 'pen';
  const seed = input.brush?.seed ?? 1;
  const variant = input.brush?.variant;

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
      drawPencil(ctx, absPts, strokeColor, strokeWidth, opacity, seed, (variant as PencilGrade) || '2B');
      break;
    case 'highlighter':
      drawHighlighter(ctx, absPts, strokeColor, strokeWidth, opacity);
      break;
    case 'watercolor':
      drawWatercolor(ctx, absPts, strokeColor, strokeWidth, opacity, seed);
      break;
    case 'willow': {
      const hollow = variant === 'hollow';
      const cutouts = input.cutouts;
      if (cutouts && cutouts.length > 0) {
        drawWillowWithCutouts(ctx, absPts, strokeColor, strokeWidth, opacity, hollow, offsetX, offsetY, sx, sy, cutouts);
      } else {
        drawWillow(ctx, absPts, strokeColor, strokeWidth, opacity, hollow);
      }
      break;
    }
  }
  ctx.restore();
}

/**
 * Renders a willow stroke onto an isolated scratch bitmap, punches out all subtractive cutouts
 * via destination-out (so objects underneath stay completely intact), then composites back onto ctx.
 */
function drawWillowWithCutouts(
  ctx: CanvasRenderingContext2D,
  absPts: number[][],
  color: string,
  baseWidth: number,
  opacity: number,
  hollow: boolean,
  offsetX: number,
  offsetY: number,
  sx: number,
  sy: number,
  cutouts: StrokeCutout[]
): void {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of absPts) {
    if (p[0] < minX) minX = p[0];
    if (p[1] < minY) minY = p[1];
    if (p[0] > maxX) maxX = p[0];
    if (p[1] > maxY) maxY = p[1];
  }
  const pad = Math.max(12, baseWidth * 2);
  minX -= pad;
  minY -= pad;
  maxX += pad;
  maxY += pad;

  const worldW = Math.max(1, maxX - minX);
  const worldH = Math.max(1, maxY - minY);
  // Match current canvas transform scale for crisp edges
  const mat = ctx.getTransform();
  const scaleFactor = Math.max(1, Math.min(3, Math.hypot(mat.a, mat.b) || 1));
  const MAX_SCRATCH = 4_000_000;
  let density = scaleFactor;
  if (worldW * worldH * density * density > MAX_SCRATCH) {
    density = Math.sqrt(MAX_SCRATCH / (worldW * worldH));
  }
  const pxW = Math.max(1, Math.ceil(worldW * density));
  const pxH = Math.max(1, Math.ceil(worldH * density));

  const scratch = getCutoutScratch(pxW, pxH);
  if (!scratch) {
    drawWillow(ctx, absPts, color, baseWidth, opacity, hollow);
    return;
  }
  const sctx = scratch.getContext('2d');
  if (!sctx) return;

  sctx.save();
  sctx.setTransform(1, 0, 0, 1, 0, 0);
  sctx.clearRect(0, 0, pxW, pxH);
  sctx.setTransform(density, 0, 0, density, -minX * density, -minY * density);

  // Draw willow at full opacity into scratch, then apply opacity once when compositing onto main canvas
  drawWillow(sctx, absPts, color, baseWidth, 1, hollow);

  // Carve out all eraser paths & lasso polygons cleanly
  sctx.globalCompositeOperation = 'destination-out';
  sctx.fillStyle = '#000000';
  sctx.strokeStyle = '#000000';
  sctx.lineCap = 'round';
  sctx.lineJoin = 'round';

  const avgScale = (Math.abs(sx) + Math.abs(sy)) * 0.5 || 1;
  for (const c of cutouts) {
    if (!c.points || c.points.length === 0) continue;
    if (c.mode === 'lasso' && c.points.length >= 3) {
      sctx.beginPath();
      sctx.moveTo(offsetX + c.points[0][0] * sx, offsetY + c.points[0][1] * sy);
      for (let i = 1; i < c.points.length; i++) {
        sctx.lineTo(offsetX + c.points[i][0] * sx, offsetY + c.points[i][1] * sy);
      }
      sctx.closePath();
      sctx.fill();
    } else {
      const r = Math.max(2, (c.radius ?? 12) * avgScale);
      if (c.points.length === 1) {
        sctx.beginPath();
        sctx.arc(offsetX + c.points[0][0] * sx, offsetY + c.points[0][1] * sy, r, 0, Math.PI * 2);
        sctx.fill();
      } else {
        sctx.lineWidth = r * 2;
        sctx.beginPath();
        sctx.moveTo(offsetX + c.points[0][0] * sx, offsetY + c.points[0][1] * sy);
        for (let i = 1; i < c.points.length; i++) {
          sctx.lineTo(offsetX + c.points[i][0] * sx, offsetY + c.points[i][1] * sy);
        }
        sctx.stroke();
      }
    }
  }
  sctx.restore();

  ctx.save();
  ctx.globalAlpha = opacity;
  ctx.drawImage(scratch, 0, 0, pxW, pxH, minX, minY, worldW, worldH);
  ctx.restore();
}

/**
 * 柳叶笔 (Willow / Lasso-Fill Brush, as in 画世界Pro / Clip Studio Paint):
 * Automatically closes the drawn curve back to the start point.
 * - solid: fills the enclosed silhouette cleanly.
 * - hollow: strokes only the closed contour outline with a transparent interior.
 */
function drawWillow(
  ctx: CanvasRenderingContext2D,
  pts: number[][],
  color: string,
  baseWidth: number,
  opacity: number,
  hollow: boolean
): void {
  ctx.globalAlpha = opacity;
  ctx.fillStyle = color;
  ctx.strokeStyle = color;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  const n = pts.length;
  if (n === 1) {
    const r = Math.max(1, baseWidth * 0.45);
    ctx.beginPath();
    ctx.arc(pts[0][0], pts[0][1], r, 0, Math.PI * 2);
    if (hollow) {
      ctx.lineWidth = Math.max(1.2, baseWidth * 0.5);
      ctx.stroke();
    } else {
      ctx.fill();
    }
    return;
  }

  if (n === 2) {
    ctx.lineWidth = hollow ? Math.max(1.5, baseWidth * 0.85) : Math.max(1.2, baseWidth * 0.6);
    ctx.beginPath();
    ctx.moveTo(pts[0][0], pts[0][1]);
    ctx.lineTo(pts[1][0], pts[1][1]);
    ctx.stroke();
    return;
  }

  ctx.beginPath();
  ctx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < n - 1; i++) {
    const midX = (pts[i][0] + pts[i + 1][0]) * 0.5;
    const midY = (pts[i][1] + pts[i + 1][1]) * 0.5;
    ctx.quadraticCurveTo(pts[i][0], pts[i][1], midX, midY);
  }
  ctx.lineTo(pts[n - 1][0], pts[n - 1][1]);
  ctx.closePath();

  if (hollow) {
    ctx.lineWidth = Math.max(1.5, baseWidth);
    ctx.stroke();
  } else {
    ctx.fill();
    if (baseWidth > 0) {
      ctx.lineWidth = Math.min(1.5, Math.max(0.6, baseWidth * 0.15));
      ctx.stroke();
    }
  }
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

  const widthForPressure = (p: number) => Math.max(0.75, baseWidth * (0.35 + p * 1.15));

  if (pts.length === 1) {
    const r = widthForPressure(pts[0][2]) * 0.5;
    ctx.beginPath();
    ctx.arc(pts[0][0], pts[0][1], r, 0, Math.PI * 2);
    ctx.fill();
    return;
  }

  // Smooth quadratic-curve ink rendering (since simplification is 0.25px sub-pixel,
  // curves stay 100% WYSIWYG while preserving fluid round pen feel without jagged corners).
  for (let i = 1; i < pts.length; i++) {
    const p0 = pts[i - 1];
    const p1 = pts[i];
    const p2 = pts[Math.min(pts.length - 1, i + 1)];

    const midX = (p0[0] + p1[0]) * 0.5;
    const midY = (p0[1] + p1[1]) * 0.5;
    const nextMidX = (p1[0] + p2[0]) * 0.5;
    const nextMidY = (p1[1] + p2[1]) * 0.5;

    const avgP = (p0[2] + p1[2]) * 0.5;
    ctx.lineWidth = widthForPressure(avgP);
    ctx.beginPath();
    if (i === 1) {
      ctx.moveTo(p0[0], p0[1]);
      ctx.lineTo(midX, midY);
    } else {
      const prevMidX = (pts[i - 2][0] + p0[0]) * 0.5;
      const prevMidY = (pts[i - 2][1] + p0[1]) * 0.5;
      ctx.moveTo(prevMidX, prevMidY);
      ctx.quadraticCurveTo(p0[0], p0[1], midX, midY);
    }
    if (i === pts.length - 1) {
      ctx.quadraticCurveTo(p1[0], p1[1], nextMidX, nextMidY);
    }
    ctx.stroke();
  }
}

const PENCIL_GRADE_PROFILES: Record<
  PencilGrade,
  { alphaMul: number; grainMul: number; spacingMul: number; radiusMul: number }
> = {
  '2H': { alphaMul: 0.48, grainMul: 0.72, spacingMul: 0.34, radiusMul: 0.85 },
  HB: { alphaMul: 0.72, grainMul: 0.9, spacingMul: 0.3, radiusMul: 0.95 },
  '2B': { alphaMul: 1.0, grainMul: 1.15, spacingMul: 0.26, radiusMul: 1.02 },
  '4B': { alphaMul: 1.28, grainMul: 1.4, spacingMul: 0.22, radiusMul: 1.12 },
  '6B': { alphaMul: 1.55, grainMul: 1.65, spacingMul: 0.19, radiusMul: 1.24 },
};

function drawPencil(
  ctx: CanvasRenderingContext2D,
  pts: number[][],
  color: string,
  baseWidth: number,
  opacity: number,
  seed: number,
  grade: PencilGrade = '2B'
): void {
  const rand = mulberry32(seed);
  const profile = PENCIL_GRADE_PROFILES[grade] ?? PENCIL_GRADE_PROFILES['2B'];
  ctx.fillStyle = color;

  const stampAt = (x: number, y: number, pressure: number, tiltX: number, tiltY: number) => {
    const tiltMag = Math.min(1, Math.hypot(tiltX, tiltY) / 60);
    // Tilt widens the pencil nib like real graphite side-shading.
    const radius = Math.max(
      0.85,
      baseWidth * profile.radiusMul * (0.45 + pressure * 0.65) * (1 + tiltMag * 1.1) * 0.5
    );
    const grainCount = Math.max(4, Math.min(26, Math.round(radius * 3.4 * profile.grainMul)));
    const alpha = opacity * (0.2 + pressure * 0.58) * profile.alphaMul * (1 - tiltMag * 0.22);

    ctx.globalAlpha = Math.max(0.05, Math.min(0.95, alpha));
    for (let g = 0; g < grainCount; g++) {
      const angle = rand() * Math.PI * 2;
      const dist = Math.sqrt(rand()) * radius;
      const gx = x + Math.cos(angle) * dist * (1 + Math.abs(tiltX) * 0.015);
      const gy = y + Math.sin(angle) * dist * (1 + Math.abs(tiltY) * 0.015);
      const dotR = 0.5 + rand() * Math.max(0.75, radius * 0.3);
      ctx.fillRect(gx - dotR * 0.5, gy - dotR * 0.5, dotR, dotR);
    }
  };

  if (pts.length === 1) {
    stampAt(pts[0][0], pts[0][1], pts[0][2], pts[0][3], pts[0][4]);
    return;
  }

  // Arc-length uniform stepping with tight graphite spacing for rich, consistent texture at any sample rate.
  const spacing = Math.max(0.95, baseWidth * profile.spacingMul);
  stampAt(pts[0][0], pts[0][1], pts[0][2], pts[0][3], pts[0][4]);
  let carry = 0;

  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    const segLen = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (segLen < 1e-4) continue;

    let d = spacing - carry;
    while (d <= segLen) {
      const t = d / segLen;
      stampAt(
        a[0] + (b[0] - a[0]) * t,
        a[1] + (b[1] - a[1]) * t,
        a[2] + (b[2] - a[2]) * t,
        a[3] + (b[3] - a[3]) * t,
        a[4] + (b[4] - a[4]) * t
      );
      d += spacing;
    }
    carry = segLen - (d - spacing);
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
