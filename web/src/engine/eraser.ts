import type { BoardObject } from '../protocol/types';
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

  // Willow lasso-fill strokes are closed silhouettes; erase them cleanly as a whole when hit.
  if (obj.brush?.preset === 'willow') {
    const absPts = strokeToAbsPoints(obj);
    let hit = false;
    for (let i = 0; i < absPts.length; i++) {
      const a = absPts[i];
      const b = absPts[(i + 1) % absPts.length];
      if (
        isPointInCapsule(a[0], a[1], eaX, eaY, ebX, ebY, effectiveR) ||
        distToSegment(ebX, ebY, a[0], a[1], b[0], b[1]) <= effectiveR
      ) {
        hit = true;
        break;
      }
    }
    return { hit, fragments: [] };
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
      brush: obj.brush ? { preset: obj.brush.preset, seed: baseSeed + idx * 31 + 7 } : { preset: 'pen', seed: baseSeed },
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

/**
 * Applies an entire multi-point erase path across active strokes in memory.
 * Used for both local 60fps flicker-free preview and remote ERASE_DRAFT preview
 * before the single atomic commit on pointer-up.
 */
export function previewErasePath(
  objects: BoardObject[],
  pathPoints: number[][],
  eraserRadius: number
): BatchErasePreview {
  const hiddenIds = new Set<string>();
  const byOriginalId = new Map<string, BoardObject[]>();
  if (pathPoints.length === 0) return { hiddenIds, byOriginalId };

  // Build segments from path (at least one point-capsule if length === 1)
  const segments: Array<[number, number, number, number]> = [];
  if (pathPoints.length === 1) {
    segments.push([pathPoints[0][0], pathPoints[0][1], pathPoints[0][0], pathPoints[0][1]]);
  } else {
    for (let i = 1; i < pathPoints.length; i++) {
      segments.push([pathPoints[i - 1][0], pathPoints[i - 1][1], pathPoints[i][0], pathPoints[i][1]]);
    }
  }

  for (const obj of objects) {
    if (obj.type !== 'stroke' || obj.deleted) continue;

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

