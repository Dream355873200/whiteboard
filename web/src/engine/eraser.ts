import type { BoardObject, StrokeCutout } from '../protocol/types';
import { getObjectBounds, hitTestObject } from './renderer';
import { normalizeStrokePoints } from './simplify';

/**
 * Computes squared distance from point (px, py) to segment (ax, ay)-(bx, by).
 */
function distToSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

/**
 * Checks if segment (p0 -> p1) intersects the eraser capsule (ea -> eb, radius R).
 * Also returns approximate sub-segments outside the eraser circle for clean cut edges.
 */
function isPointInCapsule(px: number, py: number, eaX: number, eaY: number, ebX: number, ebY: number, r: number): boolean {
  return distToSegment(px, py, eaX, eaY, ebX, ebY) <= r;
}

function interpolatePoint(a: number[], b: number[], t: number): number[] {
  return [
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    Math.round((a[2] ?? 128) + ((b[2] ?? 128) - (a[2] ?? 128)) * t),
    Math.round((a[3] ?? 0) + ((b[3] ?? 0) - (a[3] ?? 0)) * t),
    Math.round((a[4] ?? 0) + ((b[4] ?? 0) - (a[4] ?? 0)) * t),
  ];
}

/**
 * Finds the parameter t in [0, 1] where segment a->b crosses the capsule boundary using binary search.
 */
function findBoundaryT(
  a: number[],
  b: number[],
  eaX: number,
  eaY: number,
  ebX: number,
  ebY: number,
  r: number,
  insideAtA: boolean
): number {
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 8; i++) {
    const mid = (lo + hi) * 0.5;
    const mx = a[0] + (b[0] - a[0]) * mid;
    const my = a[1] + (b[1] - a[1]) * mid;
    const inside = isPointInCapsule(mx, my, eaX, eaY, ebX, ebY, r);
    if (inside === insideAtA) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return insideAtA ? hi : lo;
}

/**
 * Converts a stored stroke object into absolute world points [x, y, p, tiltX, tiltY],
 * respecting any user resize scaling on width/height.
 */
function strokeToAbsPoints(obj: BoardObject): number[][] {
  const pts = obj.points ?? [];
  let maxDx = 0;
  let maxDy = 0;
  for (const p of pts) {
    if (p[0] > maxDx) maxDx = p[0];
    if (p[1] > maxDy) maxDy = p[1];
  }
  const sx = maxDx > 1 && Math.abs(obj.width - maxDx) > 0.5 ? obj.width / maxDx : 1;
  const sy = maxDy > 1 && Math.abs(obj.height - maxDy) > 0.5 ? obj.height / maxDy : 1;

  return pts.map((p) => [
    obj.x + p[0] * sx,
    obj.y + p[1] * sy,
    p[2] ?? 128,
    p[3] ?? 0,
    p[4] ?? 0,
  ]);
}

export interface PartialEraseResult {
  hit: boolean;
  /** Remaining stroke segments after cutting away the erased portion (0, 1, or N). */
  fragments: BoardObject[];
}

/**
 * Partially erases a vector stroke along an eraser capsule (ea -> eb) of radius `eraserRadius`.
 * Keeps strokes as pure structured vector objects so full collaborative sync, conflict resolution,
 * and undo/redo continue to work seamlessly with zero backend protocol changes.
 */
export function eraseStrokePartially(
  obj: BoardObject,
  eaX: number,
  eaY: number,
  ebX: number,
  ebY: number,
  eraserRadius: number
): PartialEraseResult {
  if (obj.type !== 'stroke' || obj.deleted || !obj.points || obj.points.length === 0) {
    return { hit: false, fragments: [] };
  }

  const effectiveR = eraserRadius + Math.max(1, obj.strokeWidth * 0.35);

  // Fast bounding-box rejection
  const minEX = Math.min(eaX, ebX) - effectiveR;
  const maxEX = Math.max(eaX, ebX) + effectiveR;
  const minEY = Math.min(eaY, ebY) - effectiveR;
  const maxEY = Math.max(eaY, ebY) + effectiveR;
  if (
    obj.x + obj.width < minEX ||
    obj.x > maxEX ||
    obj.y + obj.height < minEY ||
    obj.y > maxEY
  ) {
    return { hit: false, fragments: [] };
  }

  // Willow strokes are carved via StrokeCutout in previewErasePath/previewLassoErase
  if (obj.brush?.preset === 'willow') {
    return { hit: false, fragments: [] };
  }

  const absPts = strokeToAbsPoints(obj);

  // Single-point dot stroke
  if (absPts.length === 1) {
    const inside = isPointInCapsule(absPts[0][0], absPts[0][1], eaX, eaY, ebX, ebY, effectiveR);
    return { hit: inside, fragments: [] };
  }

  // Subdivide any long segment (> effectiveR * 0.6) so fast straight strokes can still be cut in the middle
  const dense: number[][] = [absPts[0]];
  const maxStep = Math.max(2, effectiveR * 0.5);
  for (let i = 1; i < absPts.length; i++) {
    const a = absPts[i - 1];
    const b = absPts[i];
    const d = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (d > maxStep) {
      const steps = Math.ceil(d / maxStep);
      for (let s = 1; s <= steps; s++) {
        dense.push(interpolatePoint(a, b, s / steps));
      }
    } else {
      dense.push(b);
    }
  }

  // Classify each point and split into surviving runs with interpolated cut boundaries
  let anyHit = false;
  const runs: number[][][] = [];
  let currentRun: number[][] = [];

  let prevPt = dense[0];
  let prevInside = isPointInCapsule(prevPt[0], prevPt[1], eaX, eaY, ebX, ebY, effectiveR);
  if (prevInside) {
    anyHit = true;
  } else {
    currentRun.push(prevPt);
  }

  for (let i = 1; i < dense.length; i++) {
    const curPt = dense[i];
    const curInside = isPointInCapsule(curPt[0], curPt[1], eaX, eaY, ebX, ebY, effectiveR);

    if (!prevInside && !curInside) {
      // Both outside, check if segment still grazed through the capsule middle
      const midX = (prevPt[0] + curPt[0]) * 0.5;
      const midY = (prevPt[1] + curPt[1]) * 0.5;
      if (isPointInCapsule(midX, midY, eaX, eaY, ebX, ebY, effectiveR)) {
        anyHit = true;
        const midPt = interpolatePoint(prevPt, curPt, 0.5);
        const tEnter = findBoundaryT(prevPt, midPt, eaX, eaY, ebX, ebY, effectiveR, false);
        currentRun.push(interpolatePoint(prevPt, midPt, tEnter));
        if (currentRun.length >= 2) runs.push(currentRun);

        const tExit = findBoundaryT(midPt, curPt, eaX, eaY, ebX, ebY, effectiveR, true);
        currentRun = [interpolatePoint(midPt, curPt, tExit), curPt];
      } else {
        currentRun.push(curPt);
      }
    } else if (!prevInside && curInside) {
      anyHit = true;
      const t = findBoundaryT(prevPt, curPt, eaX, eaY, ebX, ebY, effectiveR, false);
      currentRun.push(interpolatePoint(prevPt, curPt, t));
      if (currentRun.length >= 2) runs.push(currentRun);
      currentRun = [];
    } else if (prevInside && !curInside) {
      anyHit = true;
      const t = findBoundaryT(prevPt, curPt, eaX, eaY, ebX, ebY, effectiveR, true);
      currentRun = [interpolatePoint(prevPt, curPt, t), curPt];
    } else {
      anyHit = true;
    }

    prevPt = curPt;
    prevInside = curInside;
  }

  if (currentRun.length >= 2) {
    runs.push(currentRun);
  }

  if (!anyHit) {
    return { hit: false, fragments: [] };
  }

  // Convert surviving runs into fresh structured stroke objects inheriting brush, color, width, opacity, zIndex.
  const baseSeed = obj.brush?.seed ?? 1;
  const fragments: BoardObject[] = [];
  runs.forEach((run, idx) => {
    // Discard tiny 1px dust artifacts
    let totalLen = 0;
    for (let i = 1; i < run.length; i++) {
      totalLen += Math.hypot(run[i][0] - run[i - 1][0], run[i][1] - run[i - 1][1]);
    }
    if (totalLen < 1.5) return;

    const norm = normalizeStrokePoints(run);
    fragments.push({
      id: `stroke-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
      type: 'stroke',
      version: 1,
      deleted: false,
      zIndex: obj.zIndex,
      x: norm.x,
      y: norm.y,
      width: norm.width,
      height: norm.height,
      strokeColor: obj.strokeColor,
      fillColor: 'transparent',
      strokeWidth: obj.strokeWidth,
      opacity: obj.opacity,
      brush: obj.brush
        ? { preset: obj.brush.preset, seed: baseSeed + idx * 31 + 7, variant: obj.brush.variant }
        : { preset: 'pen', seed: baseSeed },
      points: norm.points,
    });
  });

  return { hit: true, fragments };
}

export interface BatchErasePreview {
  /** Object IDs touched by the erase path (hidden from base layer while previewing). */
  hiddenIds: Set<string>;
  /** Surviving fragments to draw in draft layer for each touched original object ID. */
  byOriginalId: Map<string, BoardObject[]>;
}

function getStrokeScale(obj: BoardObject): { sx: number; sy: number } {
  const pts = obj.points ?? [];
  let maxDx = 0;
  let maxDy = 0;
  for (const p of pts) {
    if (p[0] > maxDx) maxDx = p[0];
    if (p[1] > maxDy) maxDy = p[1];
  }
  const sx = maxDx > 1 && Math.abs(obj.width - maxDx) > 0.5 ? obj.width / maxDx : 1;
  const sy = maxDy > 1 && Math.abs(obj.height - maxDy) > 0.5 ? obj.height / maxDy : 1;
  return { sx, sy };
}

function buildRelativeCutout(
  obj: BoardObject,
  mode: 'path' | 'lasso',
  worldPoints: number[][],
  worldRadius?: number
): StrokeCutout {
  const { sx, sy } = getStrokeScale(obj);
  const avgScale = (Math.abs(sx) + Math.abs(sy)) * 0.5 || 1;
  return {
    mode,
    radius: worldRadius !== undefined ? Math.round((worldRadius / avgScale) * 10) / 10 : undefined,
    points: worldPoints.map((pt) => [
      Math.round(((pt[0] - obj.x) / sx) * 10) / 10,
      Math.round(((pt[1] - obj.y) / sy) * 10) / 10,
    ]),
  };
}

function doesPathHitWillow(obj: BoardObject, pathPoints: number[][], eraserRadius: number): boolean {
  const b = getObjectBounds(obj);
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of pathPoints) {
    if (p[0] < minX) minX = p[0];
    if (p[1] < minY) minY = p[1];
    if (p[0] > maxX) maxX = p[0];
    if (p[1] > maxY) maxY = p[1];
  }
  if (
    b.x + b.width < minX - eraserRadius ||
    b.x > maxX + eraserRadius ||
    b.y + b.height < minY - eraserRadius ||
    b.y > maxY + eraserRadius
  ) {
    return false;
  }
  for (const p of pathPoints) {
    if (hitTestObject(obj, p[0], p[1], eraserRadius)) return true;
  }
  return false;
}

function doesPathHitNonStroke(obj: BoardObject, pathPoints: number[][], eraserRadius: number): boolean {
  const b = getObjectBounds(obj);
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of pathPoints) {
    if (p[0] < minX) minX = p[0];
    if (p[1] < minY) minY = p[1];
    if (p[0] > maxX) maxX = p[0];
    if (p[1] > maxY) maxY = p[1];
  }
  if (
    b.x + b.width < minX - eraserRadius ||
    b.x > maxX + eraserRadius ||
    b.y + b.height < minY - eraserRadius ||
    b.y > maxY + eraserRadius
  ) {
    return false;
  }
  for (const p of pathPoints) {
    if (hitTestObject(obj, p[0], p[1], eraserRadius)) return true;
  }
  return false;
}

/**
 * Incremental O(1)-segment partial erase update: processes ONLY the newest eraser segment (x1,y1)->(x2,y2)
 * against objects whose bounding box intersects that segment, mutating `preview` in place and returning
 * the list of newly/further modified objects (so the canvas can dirty-rect repaint ONLY that tiny area).
 */
export function applyEraseSegmentIncremental(
  preview: BatchErasePreview,
  allObjects: BoardObject[],
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  fullPathPoints: number[][],
  eraserRadius: number
): BoardObject[] {
  const minX = Math.min(x1, x2) - eraserRadius - 12;
  const maxX = Math.max(x1, x2) + eraserRadius + 12;
  const minY = Math.min(y1, y2) - eraserRadius - 12;
  const maxY = Math.max(y1, y2) + eraserRadius + 12;

  const affected: BoardObject[] = [];

  for (const obj of allObjects) {
    if (obj.deleted) continue;
    const b = getObjectBounds(obj);
    if (b.x + b.width < minX || b.x > maxX || b.y + b.height < minY || b.y > maxY) {
      continue;
    }

    // 1. Non-stroke shapes & text
    if (obj.type !== 'stroke') {
      if (preview.hiddenIds.has(obj.id)) continue;
      if (hitTestObject(obj, x2, y2, eraserRadius) || hitTestObject(obj, x1, y1, eraserRadius)) {
        preview.hiddenIds.add(obj.id);
        preview.byOriginalId.set(obj.id, []);
        affected.push(obj);
      }
      continue;
    }

    // 2. Willow strokes: update its live single cutout with fullPathPoints whenever hit
    if (obj.brush?.preset === 'willow') {
      const alreadyTouched = preview.hiddenIds.has(obj.id);
      if (alreadyTouched || hitTestObject(obj, x2, y2, eraserRadius) || hitTestObject(obj, x1, y1, eraserRadius)) {
        const cutout = buildRelativeCutout(obj, 'path', fullPathPoints, eraserRadius);
        const carved: BoardObject = {
          ...obj,
          cutouts: [...(obj.cutouts ?? []), cutout],
        };
        preview.hiddenIds.add(obj.id);
        preview.byOriginalId.set(obj.id, [carved]);
        affected.push(obj);
      }
      continue;
    }

    // 3. Regular strokes: slice ONLY current surviving pieces against this 1 new segment!
    const currentPieces = preview.byOriginalId.get(obj.id) ?? [obj];
    if (currentPieces.length === 0) continue;

    let touched = false;
    const nextPieces: BoardObject[] = [];
    for (const piece of currentPieces) {
      const res = eraseStrokePartially(piece, x1, y1, x2, y2, eraserRadius);
      if (res.hit) {
        touched = true;
        nextPieces.push(...res.fragments);
      } else {
        nextPieces.push(piece);
      }
    }

    if (touched) {
      preview.hiddenIds.add(obj.id);
      preview.byOriginalId.set(obj.id, nextPieces);
      affected.push(obj);
    }
  }

  return affected;
}

/**
 * Applies an entire multi-point erase path across ALL active objects in memory:
 * - Regular strokes: sliced into clean surviving vector segments
 * - Willow strokes: partially carved via non-destructive subtractive StrokeCutout (never wipes whole shape)
 * - Rect / Ellipse / Line / Text: erased cleanly when intersected
 */
export function previewErasePath(
  objects: BoardObject[],
  pathPoints: number[][],
  eraserRadius: number
): BatchErasePreview {
  const hiddenIds = new Set<string>();
  const byOriginalId = new Map<string, BoardObject[]>();
  if (pathPoints.length === 0) return { hiddenIds, byOriginalId };

  const segments: Array<[number, number, number, number]> = [];
  if (pathPoints.length === 1) {
    segments.push([pathPoints[0][0], pathPoints[0][1], pathPoints[0][0], pathPoints[0][1]]);
  } else {
    for (let i = 1; i < pathPoints.length; i++) {
      segments.push([pathPoints[i - 1][0], pathPoints[i - 1][1], pathPoints[i][0], pathPoints[i][1]]);
    }
  }

  for (const obj of objects) {
    if (obj.deleted) continue;

    // 1. Non-stroke shapes & text (rect, ellipse, line, text)
    if (obj.type !== 'stroke') {
      if (doesPathHitNonStroke(obj, pathPoints, eraserRadius)) {
        hiddenIds.add(obj.id);
        byOriginalId.set(obj.id, []);
      }
      continue;
    }

    // 2. Willow strokes: true partial carving via StrokeCutout (destination-out mask)
    if (obj.brush?.preset === 'willow') {
      if (doesPathHitWillow(obj, pathPoints, eraserRadius)) {
        const cutout = buildRelativeCutout(obj, 'path', pathPoints, eraserRadius);
        const carved: BoardObject = {
          ...obj,
          cutouts: [...(obj.cutouts ?? []), cutout],
        };
        hiddenIds.add(obj.id);
        byOriginalId.set(obj.id, [carved]);
      }
      continue;
    }

    // 3. Regular strokes: exact vector segment slicing
    let currentPieces: BoardObject[] = [obj];
    let touched = false;

    for (const [x1, y1, x2, y2] of segments) {
      if (currentPieces.length === 0) break;
      const nextPieces: BoardObject[] = [];
      for (const piece of currentPieces) {
        const res = eraseStrokePartially(piece, x1, y1, x2, y2, eraserRadius);
        if (res.hit) {
          touched = true;
          nextPieces.push(...res.fragments);
        } else {
          nextPieces.push(piece);
        }
      }
      currentPieces = nextPieces;
    }

    if (touched) {
      hiddenIds.add(obj.id);
      byOriginalId.set(obj.id, currentPieces);
    }
  }

  return { hiddenIds, byOriginalId };
}

function pointInPolygon(px: number, py: number, poly: number[][]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i][0];
    const yi = poly[i][1];
    const xj = poly[j][0];
    const yj = poly[j][1];
    const intersect = yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function findPolygonBoundaryT(a: number[], b: number[], poly: number[][], insideAtA: boolean): number {
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 8; i++) {
    const mid = (lo + hi) * 0.5;
    const mx = a[0] + (b[0] - a[0]) * mid;
    const my = a[1] + (b[1] - a[1]) * mid;
    const inside = pointInPolygon(mx, my, poly);
    if (inside === insideAtA) lo = mid;
    else hi = mid;
  }
  return insideAtA ? hi : lo;
}

/**
 * Willow Lasso Eraser (柳叶套索橡皮):
 * Erases everything inside the closed polygon formed by connecting the current drag tip back to start.
 * - For open strokes: slices away the portion inside the lasso polygon, leaving clean surviving fragments.
 * - For willow closed shapes: removes the shape if any vertex or centroid falls inside the lasso.
 */
export function eraseStrokeByLassoPolygon(obj: BoardObject, lassoPoly: number[][]): PartialEraseResult {
  if (obj.type !== 'stroke' || obj.deleted || !obj.points || obj.points.length === 0 || lassoPoly.length < 3) {
    return { hit: false, fragments: [] };
  }

  // Fast bounding-box rejection
  let minLX = Infinity;
  let minLY = Infinity;
  let maxLX = -Infinity;
  let maxLY = -Infinity;
  for (const pt of lassoPoly) {
    if (pt[0] < minLX) minLX = pt[0];
    if (pt[1] < minLY) minLY = pt[1];
    if (pt[0] > maxLX) maxLX = pt[0];
    if (pt[1] > maxLY) maxLY = pt[1];
  }
  if (obj.x + obj.width < minLX || obj.x > maxLX || obj.y + obj.height < minLY || obj.y > maxLY) {
    return { hit: false, fragments: [] };
  }

  const absPts = strokeToAbsPoints(obj);

  // For willow closed shapes: carve out the lasso region non-destructively via StrokeCutout.
  if (obj.brush?.preset === 'willow') {
    let overlaps = false;
    for (const p of absPts) {
      if (pointInPolygon(p[0], p[1], lassoPoly)) {
        overlaps = true;
        break;
      }
    }
    if (!overlaps) {
      for (const lp of lassoPoly) {
        if (hitTestObject(obj, lp[0], lp[1], 4)) {
          overlaps = true;
          break;
        }
      }
    }
    if (!overlaps) return { hit: false, fragments: [] };
    const cutout = buildRelativeCutout(obj, 'lasso', lassoPoly);
    const carved: BoardObject = {
      ...obj,
      cutouts: [...(obj.cutouts ?? []), cutout],
    };
    return { hit: true, fragments: [carved] };
  }

  if (absPts.length === 1) {
    return { hit: pointInPolygon(absPts[0][0], absPts[0][1], lassoPoly), fragments: [] };
  }

  // Subdivide long segments so thin lasso polygons still slice straight strokes accurately
  const dense: number[][] = [absPts[0]];
  const maxStep = 4;
  for (let i = 1; i < absPts.length; i++) {
    const a = absPts[i - 1];
    const b = absPts[i];
    const d = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (d > maxStep) {
      const steps = Math.ceil(d / maxStep);
      for (let s = 1; s <= steps; s++) {
        dense.push(interpolatePoint(a, b, s / steps));
      }
    } else {
      dense.push(b);
    }
  }

  let anyHit = false;
  const runs: number[][][] = [];
  let currentRun: number[][] = [];
  let prevPt = dense[0];
  let prevInside = pointInPolygon(prevPt[0], prevPt[1], lassoPoly);
  if (prevInside) anyHit = true;
  else currentRun.push(prevPt);

  for (let i = 1; i < dense.length; i++) {
    const curPt = dense[i];
    const curInside = pointInPolygon(curPt[0], curPt[1], lassoPoly);
    if (!prevInside && !curInside) {
      currentRun.push(curPt);
    } else if (!prevInside && curInside) {
      anyHit = true;
      const t = findPolygonBoundaryT(prevPt, curPt, lassoPoly, false);
      currentRun.push(interpolatePoint(prevPt, curPt, t));
      if (currentRun.length >= 2) runs.push(currentRun);
      currentRun = [];
    } else if (prevInside && !curInside) {
      anyHit = true;
      const t = findPolygonBoundaryT(prevPt, curPt, lassoPoly, true);
      currentRun = [interpolatePoint(prevPt, curPt, t), curPt];
    } else {
      anyHit = true;
    }
    prevPt = curPt;
    prevInside = curInside;
  }
  if (currentRun.length >= 2) runs.push(currentRun);
  if (!anyHit) return { hit: false, fragments: [] };

  const baseSeed = obj.brush?.seed ?? 1;
  const fragments: BoardObject[] = [];
  runs.forEach((run, idx) => {
    let totalLen = 0;
    for (let i = 1; i < run.length; i++) {
      totalLen += Math.hypot(run[i][0] - run[i - 1][0], run[i][1] - run[i - 1][1]);
    }
    if (totalLen < 1.5) return;
    const norm = normalizeStrokePoints(run);
    fragments.push({
      id: `stroke-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
      type: 'stroke',
      version: 1,
      deleted: false,
      zIndex: obj.zIndex,
      x: norm.x,
      y: norm.y,
      width: norm.width,
      height: norm.height,
      strokeColor: obj.strokeColor,
      fillColor: 'transparent',
      strokeWidth: obj.strokeWidth,
      opacity: obj.opacity,
      brush: obj.brush
        ? { preset: obj.brush.preset, seed: baseSeed + idx * 31 + 7, variant: obj.brush.variant }
        : { preset: 'pen', seed: baseSeed },
      points: norm.points,
    });
  });

  return { hit: true, fragments };
}

function doesLassoHitNonStroke(obj: BoardObject, lassoPoly: number[][]): boolean {
  const b = getObjectBounds(obj);
  let minLX = Infinity;
  let minLY = Infinity;
  let maxLX = -Infinity;
  let maxLY = -Infinity;
  for (const pt of lassoPoly) {
    if (pt[0] < minLX) minLX = pt[0];
    if (pt[1] < minLY) minLY = pt[1];
    if (pt[0] > maxLX) maxLX = pt[0];
    if (pt[1] > maxLY) maxLY = pt[1];
  }
  if (b.x + b.width < minLX || b.x > maxLX || b.y + b.height < minLY || b.y > maxLY) {
    return false;
  }
  // Check corners & center of object against lasso polygon
  const samplePts = [
    [b.x, b.y],
    [b.x + b.width, b.y],
    [b.x, b.y + b.height],
    [b.x + b.width, b.y + b.height],
    [b.x + b.width * 0.5, b.y + b.height * 0.5],
  ];
  for (const [px, py] of samplePts) {
    if (pointInPolygon(px, py, lassoPoly)) return true;
  }
  // Check lasso vertices against the object
  for (const pt of lassoPoly) {
    if (hitTestObject(obj, pt[0], pt[1], 4)) return true;
  }
  return false;
}

export function previewLassoErase(objects: BoardObject[], lassoPoly: number[][]): BatchErasePreview {
  const hiddenIds = new Set<string>();
  const byOriginalId = new Map<string, BoardObject[]>();
  if (lassoPoly.length < 3) return { hiddenIds, byOriginalId };

  for (const obj of objects) {
    if (obj.deleted) continue;
    if (obj.type !== 'stroke') {
      if (doesLassoHitNonStroke(obj, lassoPoly)) {
        hiddenIds.add(obj.id);
        byOriginalId.set(obj.id, []);
      }
      continue;
    }
    const res = eraseStrokeByLassoPolygon(obj, lassoPoly);
    if (res.hit) {
      hiddenIds.add(obj.id);
      byOriginalId.set(obj.id, res.fragments);
    }
  }
  return { hiddenIds, byOriginalId };
}

