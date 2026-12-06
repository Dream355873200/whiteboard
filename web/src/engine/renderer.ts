import type { BoardObject, BoardState } from '../protocol/types';
import { renderBrushStroke } from './brushes';

export interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Viewport {
  offsetX: number;
  offsetY: number;
  scale: number;
}

export type HandlePosition = 'nw' | 'ne' | 'sw' | 'se';

export function screenToWorld(sx: number, sy: number, vp: Viewport): { x: number; y: number } {
  return {
    x: (sx - vp.offsetX) / vp.scale,
    y: (sy - vp.offsetY) / vp.scale,
  };
}

export function worldToScreen(wx: number, wy: number, vp: Viewport): { x: number; y: number } {
  return {
    x: wx * vp.scale + vp.offsetX,
    y: wy * vp.scale + vp.offsetY,
  };
}

export function getObjectBounds(obj: BoardObject): Bounds {
  if (obj.type === 'line') {
    const x2 = obj.x2 ?? obj.x + obj.width;
    const y2 = obj.y2 ?? obj.y + obj.height;
    const minX = Math.min(obj.x, x2);
    const minY = Math.min(obj.y, y2);
    return {
      x: minX,
      y: minY,
      width: Math.max(8, Math.abs(x2 - obj.x)),
      height: Math.max(8, Math.abs(y2 - obj.y)),
    };
  }
  return {
    x: obj.x,
    y: obj.y,
    width: Math.max(8, obj.width),
    height: Math.max(8, obj.height),
  };
}

export function renderObject(ctx: CanvasRenderingContext2D, obj: BoardObject): void {
  if (obj.deleted) return;

  ctx.save();
  ctx.globalAlpha = obj.opacity ?? 1;

  switch (obj.type) {
    case 'stroke': {
      const pts = obj.points ?? [];
      // Only scale when the user explicitly resized the stroke bounding box (avoid rounding drift).
      let maxDx = 0;
      let maxDy = 0;
      for (const p of pts) {
        if (p[0] > maxDx) maxDx = p[0];
        if (p[1] > maxDy) maxDy = p[1];
      }
      const scaleX = maxDx > 1 && Math.abs(obj.width - maxDx) > 0.5 ? obj.width / maxDx : 1;
      const scaleY = maxDy > 1 && Math.abs(obj.height - maxDy) > 0.5 ? obj.height / maxDy : 1;
      renderBrushStroke(ctx, {
        offsetX: obj.x,
        offsetY: obj.y,
        scaleX,
        scaleY,
        points: pts,
        strokeColor: obj.strokeColor,
        strokeWidth: obj.strokeWidth,
        opacity: obj.opacity ?? 1,
        brush: obj.brush,
        cutouts: obj.cutouts,
      });
      break;
    }

    case 'rect': {
      ctx.beginPath();
      const radius = Math.min(8, Math.min(Math.abs(obj.width), Math.abs(obj.height)) * 0.12);
      ctx.roundRect(obj.x, obj.y, obj.width, obj.height, radius);
      if (obj.fillColor && obj.fillColor !== 'transparent') {
        ctx.fillStyle = obj.fillColor;
        ctx.fill();
      }
      if (obj.strokeWidth > 0) {
        ctx.strokeStyle = obj.strokeColor;
        ctx.lineWidth = obj.strokeWidth;
        ctx.stroke();
      }
      break;
    }

    case 'ellipse': {
      const cx = obj.x + obj.width / 2;
      const cy = obj.y + obj.height / 2;
      const rx = Math.max(1, Math.abs(obj.width) / 2);
      const ry = Math.max(1, Math.abs(obj.height) / 2);
      ctx.beginPath();
      ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
      if (obj.fillColor && obj.fillColor !== 'transparent') {
        ctx.fillStyle = obj.fillColor;
        ctx.fill();
      }
      if (obj.strokeWidth > 0) {
        ctx.strokeStyle = obj.strokeColor;
        ctx.lineWidth = obj.strokeWidth;
        ctx.stroke();
      }
      break;
    }

    case 'line': {
      const x2 = obj.x2 ?? obj.x + obj.width;
      const y2 = obj.y2 ?? obj.y + obj.height;
      ctx.beginPath();
      ctx.moveTo(obj.x, obj.y);
      ctx.lineTo(x2, y2);
      ctx.strokeStyle = obj.strokeColor;
      ctx.lineWidth = Math.max(1, obj.strokeWidth);
      ctx.lineCap = 'round';
      ctx.stroke();
      break;
    }

    case 'text': {
      const fontSize = obj.fontSize ?? 18;
      ctx.font = `500 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif`;
      ctx.fillStyle = obj.strokeColor || '#0f172a';
      ctx.textBaseline = 'top';
      const lines = (obj.text || '').split('\n');
      const lineHeight = fontSize * 1.35;
      lines.forEach((line, idx) => {
        ctx.fillText(line, obj.x + 4, obj.y + 4 + idx * lineHeight);
      });
      break;
    }
  }

  ctx.restore();
}

export function getSortedActiveObjects(state: BoardState): BoardObject[] {
  return Object.values(state.objects)
    .filter((o) => !o.deleted)
    .sort((a, b) => (a.zIndex - b.zIndex) || a.id.localeCompare(b.id));
}

function pointToSegmentDist(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function pointInPolygon(px: number, py: number, poly: Array<[number, number]>): boolean {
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

export function hitTestObject(obj: BoardObject, wx: number, wy: number, tolerance = 8): boolean {
  if (obj.deleted) return false;
  const b = getObjectBounds(obj);

  // Fast bounding-box rejection
  if (
    wx < b.x - tolerance ||
    wx > b.x + b.width + tolerance ||
    wy < b.y - tolerance ||
    wy > b.y + b.height + tolerance
  ) {
    return false;
  }

  if (obj.type === 'line') {
    const x2 = obj.x2 ?? obj.x + obj.width;
    const y2 = obj.y2 ?? obj.y + obj.height;
    return pointToSegmentDist(wx, wy, obj.x, obj.y, x2, y2) <= Math.max(tolerance, obj.strokeWidth + 4);
  }

  if (obj.type === 'stroke' && obj.points && obj.points.length > 0) {
    let maxDx = 0;
    let maxDy = 0;
    for (const p of obj.points) {
      if (p[0] > maxDx) maxDx = p[0];
      if (p[1] > maxDy) maxDy = p[1];
    }
    const sx = maxDx > 1 && Math.abs(obj.width - maxDx) > 0.5 ? obj.width / maxDx : 1;
    const sy = maxDy > 1 && Math.abs(obj.height - maxDy) > 0.5 ? obj.height / maxDy : 1;

    // For solid willow lasso-fill strokes, clicking anywhere inside the filled silhouette hits the object.
    // For hollow willow strokes, hitting the closing edge (last -> first) also hits cleanly.
    const isWillow = obj.brush?.preset === 'willow';
    const isHollowWillow = isWillow && obj.brush?.variant === 'hollow';
    if (isWillow && !isHollowWillow && obj.points.length >= 3) {
      const poly: Array<[number, number]> = obj.points.map((p) => [obj.x + p[0] * sx, obj.y + p[1] * sy]);
      if (pointInPolygon(wx, wy, poly)) return true;
    }

    const hitR = Math.max(tolerance, obj.strokeWidth * 0.8 + 5);
    if (obj.points.length === 1) {
      const p0 = obj.points[0];
      return Math.hypot(wx - (obj.x + p0[0] * sx), wy - (obj.y + p0[1] * sy)) <= hitR;
    }
    if (isHollowWillow && obj.points.length >= 3) {
      const first = obj.points[0];
      const last = obj.points[obj.points.length - 1];
      if (
        pointToSegmentDist(
          wx,
          wy,
          obj.x + last[0] * sx,
          obj.y + last[1] * sy,
          obj.x + first[0] * sx,
          obj.y + first[1] * sy
        ) <= hitR
      ) {
        return true;
      }
    }
    for (let i = 1; i < obj.points.length; i++) {
      const a = obj.points[i - 1];
      const pt = obj.points[i];
      const d = pointToSegmentDist(
        wx,
        wy,
        obj.x + a[0] * sx,
        obj.y + a[1] * sy,
        obj.x + pt[0] * sx,
        obj.y + pt[1] * sy
      );
      if (d <= hitR) return true;
    }
    return false;
  }

  return true;
}

export function hitTestTopObject(state: BoardState, wx: number, wy: number, tolerance = 8): BoardObject | null {
  const list = getSortedActiveObjects(state);
  for (let i = list.length - 1; i >= 0; i--) {
    if (hitTestObject(list[i], wx, wy, tolerance)) {
      return list[i];
    }
  }
  return null;
}

export function getResizeHandles(bounds: Bounds): Record<HandlePosition, { x: number; y: number }> {
  return {
    nw: { x: bounds.x, y: bounds.y },
    ne: { x: bounds.x + bounds.width, y: bounds.y },
    sw: { x: bounds.x, y: bounds.y + bounds.height },
    se: { x: bounds.x + bounds.width, y: bounds.y + bounds.height },
  };
}

export function hitTestResizeHandle(
  bounds: Bounds,
  wx: number,
  wy: number,
  worldRadius: number
): HandlePosition | null {
  const handles = getResizeHandles(bounds);
  for (const pos of ['nw', 'ne', 'sw', 'se'] as HandlePosition[]) {
    const h = handles[pos];
    if (Math.hypot(wx - h.x, wy - h.y) <= worldRadius) {
      return pos;
    }
  }
  return null;
}

/** Exports all active board objects cleanly onto a white PNG data URL. */
export function exportBoardToPNG(state: BoardState): string {
  const objects = getSortedActiveObjects(state);
  let minX = 0;
  let minY = 0;
  let maxX = 1280;
  let maxY = 720;

  if (objects.length > 0) {
    minX = Infinity;
    minY = Infinity;
    maxX = -Infinity;
    maxY = -Infinity;
    for (const o of objects) {
      const b = getObjectBounds(o);
      minX = Math.min(minX, b.x);
      minY = Math.min(minY, b.y);
      maxX = Math.max(maxX, b.x + b.width);
      maxY = Math.max(maxY, b.y + b.height);
    }
    minX -= 48;
    minY -= 48;
    maxX += 48;
    maxY += 48;
  }

  const width = Math.max(400, Math.ceil(maxX - minX));
  const height = Math.max(300, Math.ceil(maxY - minY));
  const canvas = document.createElement('canvas');
  canvas.width = width * 2;
  canvas.height = height * 2;
  const ctx = canvas.getContext('2d')!;
  ctx.scale(2, 2);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);
  ctx.translate(-minX, -minY);
  for (const obj of objects) {
    renderObject(ctx, obj);
  }
  return canvas.toDataURL('image/png');
}
