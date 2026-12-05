/**
 * Stroke point format:
 *   raw canvas point: [x, y, pressure(0..255), tiltX(-90..90), tiltY(-90..90)]
 *   stored relative point: [dx, dy, pressure(0..255), tiltX, tiltY]
 */

function perpendicularDistance(pt: number[], lineStart: number[], lineEnd: number[]): number {
  const dx = lineEnd[0] - lineStart[0];
  const dy = lineEnd[1] - lineStart[1];
  const lenSq = dx * dx + dy * dy;
  let spatialDist = 0;
  if (lenSq === 0) {
    spatialDist = Math.hypot(pt[0] - lineStart[0], pt[1] - lineStart[1]);
  } else {
    const t = Math.max(0, Math.min(1, ((pt[0] - lineStart[0]) * dx + (pt[1] - lineStart[1]) * dy) / lenSq));
    const projX = lineStart[0] + t * dx;
    const projY = lineStart[1] + t * dy;
    spatialDist = Math.hypot(pt[0] - projX, pt[1] - projY);
  }
  // Preserve pressure shifts and turning angles faithfully for handwriting WYSIWYG fidelity.
  const pMid = (lineStart[2] + lineEnd[2]) * 0.5;
  const pressureDist = Math.abs(pt[2] - pMid) * 0.06;
  return Math.max(spatialDist, pressureDist);
}

/**
 * Sub-pixel Douglas-Peucker simplification with pressure preservation.
 * Default epsilon=0.25px removes redundant collinear samples from 240Hz tablets
 * without visibly altering handwriting corners, hooks, or stroke silhouette.
 */
export function simplifyStrokePoints(points: number[][], epsilon = 0.25): number[][] {
  if (points.length <= 2) return points;

  let maxDist = 0;
  let index = 0;
  const last = points.length - 1;
  for (let i = 1; i < last; i++) {
    const d = perpendicularDistance(points[i], points[0], points[last]);
    if (d > maxDist) {
      maxDist = d;
      index = i;
    }
  }

  if (maxDist > epsilon) {
    const left = simplifyStrokePoints(points.slice(0, index + 1), epsilon);
    const right = simplifyStrokePoints(points.slice(index), epsilon);
    return left.slice(0, -1).concat(right);
  }
  return [points[0], points[last]];
}

/**
 * Computes bounding box and converts absolute points to quantized relative coordinates.
 */
export function normalizeStrokePoints(absPoints: number[][]): {
  x: number;
  y: number;
  width: number;
  height: number;
  points: number[][];
} {
  if (absPoints.length === 0) {
    return { x: 0, y: 0, width: 1, height: 1, points: [[0, 0, 128, 0, 0]] };
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const pt of absPoints) {
    if (pt[0] < minX) minX = pt[0];
    if (pt[1] < minY) minY = pt[1];
    if (pt[0] > maxX) maxX = pt[0];
    if (pt[1] > maxY) maxY = pt[1];
  }
  const rx = Math.round(minX * 10) / 10;
  const ry = Math.round(minY * 10) / 10;
  const width = Math.max(1, Math.round((maxX - minX) * 10) / 10);
  const height = Math.max(1, Math.round((maxY - minY) * 10) / 10);

  const rel = absPoints.map((pt) => [
    Math.round((pt[0] - rx) * 10) / 10,
    Math.round((pt[1] - ry) * 10) / 10,
    Math.max(1, Math.min(255, Math.round(pt[2] ?? 128))),
    Math.max(-90, Math.min(90, Math.round(pt[3] ?? 0))),
    Math.max(-90, Math.min(90, Math.round(pt[4] ?? 0))),
  ]);

  return { x: rx, y: ry, width, height, points: rel };
}
