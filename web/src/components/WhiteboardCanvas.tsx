import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { BoardObject, BoardState, BrushPreset, ObjectPatch } from '../protocol/types';
import type { SyncClientSnapshot, WhiteboardSyncClient } from '../network/wsClient';
import {
  getObjectBounds,
  getResizeHandles,
  getSortedActiveObjects,
  hitTestResizeHandle,
  hitTestTopObject,
  renderObject,
  screenToWorld,
  worldToScreen,
  type HandlePosition,
  type Viewport,
} from '../engine/renderer';
import { renderBrushStroke } from '../engine/brushes';
import { previewErasePath, previewLassoErase, type BatchErasePreview } from '../engine/eraser';
import { normalizeStrokePoints, simplifyStrokePoints } from '../engine/simplify';

export type ToolType = 'select' | 'pan' | 'stroke' | 'rect' | 'ellipse' | 'line' | 'text' | 'eraser';
export type EraserMode = 'partial' | 'lasso' | 'object';

export interface StylusTelemetry {
  pointerType: string;
  pressure: number;
  tiltX: number;
  tiltY: number;
  buttons: number;
  lastRawPoints: number;
  lastCompressedPoints: number;
}

interface WhiteboardCanvasProps {
  client: WhiteboardSyncClient;
  snapshot: SyncClientSnapshot;
  tool: ToolType;
  eraserMode: EraserMode;
  eraserSize: number;
  brushPreset: BrushPreset;
  brushVariant?: string;
  strokeColor: string;
  fillColor: string;
  strokeWidth: number;
  opacity: number;
  selectedId: string | null;
  viewport: Viewport;
  onViewportChange: (vp: Viewport) => void;
  onSelectObject: (id: string | null) => void;
  onRecordUndo: (entry: UndoEntry) => void;
  onTelemetry: (t: StylusTelemetry) => void;
}

export interface BatchUndoStep {
  kind: 'CREATE' | 'DELETE' | 'UPDATE';
  objectId: string;
  beforePatch?: ObjectPatch;
  afterPatch?: ObjectPatch;
}

export interface UndoEntry {
  kind: 'CREATE' | 'UPDATE' | 'DELETE' | 'BATCH';
  objectId: string;
  beforePatch?: ObjectPatch;
  afterPatch?: ObjectPatch;
  createdObject?: BoardObject;
  /** Compound atomic steps for a single gesture (e.g. partial eraser updating original & creating fragments). */
  steps?: BatchUndoStep[];
}

export interface TextEditorState {
  mode: 'create' | 'edit';
  objectId?: string;
  worldX: number;
  worldY: number;
  text: string;
  fontSize: number;
}

function drawLassoEraseShape(ctx: CanvasRenderingContext2D, pts: number[][], scale: number, color: string): void {
  if (pts.length < 2) return;
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i++) {
    ctx.lineTo(pts[i][0], pts[i][1]);
  }
  ctx.closePath();
  ctx.fillStyle = 'rgba(244, 63, 94, 0.14)';
  ctx.fill();
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.5 / Math.max(0.2, scale);
  ctx.setLineDash([5 / Math.max(0.2, scale), 4 / Math.max(0.2, scale)]);
  ctx.stroke();
  ctx.restore();
}

export const WhiteboardCanvas: React.FC<WhiteboardCanvasProps> = ({
  client,
  snapshot,
  tool,
  eraserMode,
  eraserSize,
  brushPreset,
  brushVariant,
  strokeColor,
  fillColor,
  strokeWidth,
  opacity,
  selectedId,
  viewport,
  onViewportChange,
  onSelectObject,
  onRecordUndo,
  onTelemetry,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const baseCanvasRef = useRef<HTMLCanvasElement>(null);
  const draftCanvasRef = useRef<HTMLCanvasElement>(null);
  const overlayCanvasRef = useRef<HTMLCanvasElement>(null);
  // Offscreen bitmap holding ALL baked committed content (content-only bounds, NEVER re-bakes on pan).
  // Supports O(1) incremental append when new strokes land inside existing bounds.
  const contentCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const bakeStateRef = useRef<{
    valid: boolean;
    renderState: BoardState | null;
    hiddenKey: string;
    dragTargetId: string;
    textEditingId: string;
    scale: number;
    scaleDirty: boolean;
    bounds: { x: number; y: number; width: number; height: number };
    density: number;
    bakedVersions: Map<string, number>;
    maxZ: number;
  }>({
    valid: false,
    renderState: null,
    hiddenKey: '',
    dragTargetId: '',
    textEditingId: '',
    scale: 0,
    scaleDirty: false,
    bounds: { x: 0, y: 0, width: 1, height: 1 },
    density: 1,
    bakedVersions: new Map(),
    maxZ: 0,
  });

  // Live viewport ref for zero-React-rerender 60fps panning
  const viewportRef = useRef<Viewport>(viewport);
  const panRafRef = useRef<number | null>(null);
  const dotGridRef = useRef<HTMLDivElement>(null);

  const [size, setSize] = useState({ width: window.innerWidth, height: window.innerHeight });
  const [spacePressed, setSpacePressed] = useState(false);
  const [textEditor, setTextEditor] = useState<TextEditorState | null>(null);
  const textInputRef = useRef<HTMLTextAreaElement>(null);
  const eraserCursorRef = useRef<{ x: number; y: number; visible: boolean }>({ x: 0, y: 0, visible: false });
  // Smooth 60fps interpolated remote cursor positions (world coordinates)
  const smoothCursorsRef = useRef<Record<string, { x: number; y: number }>>({});

  // Active gesture state kept in ref for 60fps zero-react-rerender drawing
  const gestureRef = useRef<{
    kind: 'none' | 'pan' | 'stroke' | 'shape' | 'drag' | 'resize' | 'erase';
    pointerId: number;
    startScreenX: number;
    startScreenY: number;
    startWorldX: number;
    startWorldY: number;
    startViewport: Viewport;
    // Stroke fields
    draftId: string;
    seed: number;
    rawPoints: number[][];
    lastPointTime: number;
    lastPointX: number;
    lastPointY: number;
    lastDraftBroadcastAt: number;
    // Shape preview
    previewObject: BoardObject | null;
    // Drag / Resize
    targetId: string;
    targetOrigin: BoardObject | null;
    handle: HandlePosition | null;
    lastMoveEmitAt: number;
    // Eraser fields
    activeEraseMode: EraserMode;
    erasedIds: Set<string>;
    erasePath: number[][];
    localErasePreview: BatchErasePreview | null;
    lastEraseBroadcastAt: number;
    eraseUndoSteps: BatchUndoStep[];
  }>({
    kind: 'none',
    pointerId: -1,
    startScreenX: 0,
    startScreenY: 0,
    startWorldX: 0,
    startWorldY: 0,
    startViewport: viewport,
    draftId: '',
    seed: 1,
    rawPoints: [],
    lastPointTime: 0,
    lastPointX: 0,
    lastPointY: 0,
    lastDraftBroadcastAt: 0,
    previewObject: null,
    targetId: '',
    targetOrigin: null,
    handle: null,
    lastMoveEmitAt: 0,
    activeEraseMode: 'partial',
    erasedIds: new Set(),
    erasePath: [],
    localErasePreview: null,
    lastEraseBroadcastAt: 0,
    eraseUndoSteps: [],
  });

  const lastCursorSentAt = useRef(0);
  if (gestureRef.current.kind !== 'pan') {
    viewportRef.current = viewport;
  }

  // Track container resize
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const { width, height } = entry.contentRect;
        if (width > 0 && height > 0) {
          setSize({ width: Math.floor(width), height: Math.floor(height) });
        }
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Space bar temporary pan mode
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code === 'Space' && document.activeElement?.tagName !== 'TEXTAREA' && document.activeElement?.tagName !== 'INPUT') {
        setSpacePressed(true);
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'Space') setSpacePressed(false);
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, []);

  useEffect(() => {
    if (textEditor) {
      window.setTimeout(() => textInputRef.current?.focus(), 10);
    }
  }, [textEditor]);

  const getNextZIndex = useCallback(() => {
    let maxZ = 0;
    for (const o of Object.values(snapshot.renderState.objects)) {
      if (o.zIndex > maxZ) maxZ = o.zIndex;
    }
    return maxZ + 1;
  }, [snapshot.renderState]);

  // Helper: only allocate backing store when physical dimensions actually change (avoids GPU stalls)
  const prepareCanvasCtx = useCallback(
    (canvas: HTMLCanvasElement | null): CanvasRenderingContext2D | null => {
      if (!canvas) return null;
      const dpr = window.devicePixelRatio || 1;
      const targetW = Math.floor(size.width * dpr);
      const targetH = Math.floor(size.height * dpr);
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, size.width, size.height);
      return ctx;
    },
    [size]
  );

  // Compute combined local + remote ephemeral erase previews (flicker-free in-memory slicing)
  const computeCombinedErasePreview = useCallback((): {
    hiddenIds: Set<string>;
    previewFragments: BoardObject[];
  } => {
    const hiddenIds = new Set<string>();
    const previewFragments: BoardObject[] = [];
    const g = gestureRef.current;

    if (g.kind === 'erase' && g.localErasePreview) {
      for (const id of g.localErasePreview.hiddenIds) hiddenIds.add(id);
      for (const frags of g.localErasePreview.byOriginalId.values()) {
        previewFragments.push(...frags);
      }
    }

    const remoteDraftList = Object.values(snapshot.remoteEraseDrafts);
    if (remoteDraftList.length > 0) {
      const activeObjs = getSortedActiveObjects(snapshot.renderState);
      for (const rd of remoteDraftList) {
        if (!rd.points || rd.points.length === 0) continue;
        let preview: BatchErasePreview | null = null;
        if (rd.mode === 'partial') {
          preview = previewErasePath(activeObjs, rd.points, rd.radius);
        } else if (rd.mode === 'lasso' && rd.points.length >= 3) {
          preview = previewLassoErase(activeObjs, rd.points);
        }
        if (!preview) continue;
        for (const id of preview.hiddenIds) hiddenIds.add(id);
        for (const frags of preview.byOriginalId.values()) {
          previewFragments.push(...frags);
        }
      }
    }
    return { hiddenIds, previewFragments };
  }, [snapshot.renderState, snapshot.remoteEraseDrafts]);

  /**
   * Syncs the GPU-composited CSS dot grid background directly (avoids thousands of canvas arc() calls per frame).
   */
  const syncDotGrid = useCallback((vp: Viewport) => {
    const el = dotGridRef.current;
    if (!el) return;
    const gridSpacing = 28 * vp.scale;
    if (gridSpacing < 10) {
      el.style.backgroundImage = 'none';
      return;
    }
    const dotR = vp.scale > 0.7 ? 1.15 : 0.85;
    el.style.backgroundImage = `radial-gradient(circle, rgba(148, 163, 184, 0.36) ${dotR}px, transparent ${dotR + 0.35}px)`;
    el.style.backgroundSize = `${gridSpacing}px ${gridSpacing}px`;
    el.style.backgroundPosition = `${vp.offsetX}px ${vp.offsetY}px`;
  }, []);

  /**
   * Bakes committed content into the offscreen bitmap using content-only bounds.
   * - Panning NEVER triggers a re-bake (even dragging far outside previous screen edges).
   * - Appending a new stroke inside existing bounds draws ONLY that 1 new stroke incrementally (O(1)).
   */
  const ensureContentBake = useCallback(
    (vp: Viewport) => {
      const state = snapshot.renderState;
      const g = gestureRef.current;
      const bs = bakeStateRef.current;

      const { hiddenIds } = computeCombinedErasePreview();
      const hiddenKey = hiddenIds.size > 0 ? Array.from(hiddenIds).sort().join(',') : '';
      const dragTargetId = (g.kind === 'drag' || g.kind === 'resize') && g.previewObject ? g.targetId : '';
      const textEditingId = textEditor?.mode === 'edit' ? textEditor.objectId ?? '' : '';

      const contentChanged =
        !bs.valid ||
        bs.renderState !== state ||
        bs.hiddenKey !== hiddenKey ||
        bs.dragTargetId !== dragTargetId ||
        bs.textEditingId !== textEditingId;

      if (!contentChanged && !bs.scaleDirty) return;

      const active = getSortedActiveObjects(state);
      const visible: BoardObject[] = [];
      for (const obj of active) {
        if (hiddenIds.has(obj.id) || obj.id === dragTargetId || obj.id === textEditingId) continue;
        visible.push(obj);
      }

      // Fast path: O(1) incremental append when only top-layer new objects were added inside existing bitmap bounds
      if (
        bs.valid &&
        !bs.scaleDirty &&
        bs.hiddenKey === hiddenKey &&
        bs.dragTargetId === dragTargetId &&
        bs.textEditingId === textEditingId &&
        contentCanvasRef.current
      ) {
        let canIncremental = true;
        let existingSeen = 0;
        const additions: BoardObject[] = [];
        for (const obj of visible) {
          const bakedVer = bs.bakedVersions.get(obj.id);
          if (bakedVer === undefined) {
            if (obj.zIndex < bs.maxZ) {
              canIncremental = false;
              break;
            }
            const b = getObjectBounds(obj);
            const margin = Math.max(24, (obj.strokeWidth || 4) * 3);
            if (
              b.x - margin < bs.bounds.x ||
              b.y - margin < bs.bounds.y ||
              b.x + b.width + margin > bs.bounds.x + bs.bounds.width ||
              b.y + b.height + margin > bs.bounds.y + bs.bounds.height
            ) {
              canIncremental = false;
              break;
            }
            additions.push(obj);
          } else if (bakedVer !== obj.version) {
            canIncremental = false;
            break;
          } else {
            existingSeen++;
          }
        }

        if (canIncremental && existingSeen === bs.bakedVersions.size) {
          if (additions.length > 0) {
            const bctx = contentCanvasRef.current.getContext('2d');
            if (bctx) {
              bctx.setTransform(
                bs.density,
                0,
                0,
                bs.density,
                -bs.bounds.x * bs.density,
                -bs.bounds.y * bs.density
              );
              for (const obj of additions) {
                renderObject(bctx, obj);
                bs.bakedVersions.set(obj.id, obj.version);
                if (obj.zIndex > bs.maxZ) bs.maxZ = obj.zIndex;
              }
            }
          }
          bs.renderState = state;
          return;
        }
      }

      // Full bake (content-only union bounds + generous margin so subsequent strokes hit incremental fast path)
      if (visible.length === 0) {
        bs.valid = false;
        bs.renderState = state;
        bs.hiddenKey = hiddenKey;
        bs.dragTargetId = dragTargetId;
        bs.textEditingId = textEditingId;
        bs.scale = vp.scale;
        bs.scaleDirty = false;
        bs.bakedVersions.clear();
        bs.maxZ = 0;
        return;
      }

      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const obj of visible) {
        const b = getObjectBounds(obj);
        const margin = Math.max(24, (obj.strokeWidth || 4) * 3);
        if (b.x - margin < minX) minX = b.x - margin;
        if (b.y - margin < minY) minY = b.y - margin;
        if (b.x + b.width + margin > maxX) maxX = b.x + b.width + margin;
        if (b.y + b.height + margin > maxY) maxY = b.y + b.height + margin;
      }

      const pad = 420;
      minX -= pad;
      minY -= pad;
      maxX += pad;
      maxY += pad;
      const bwWorld = Math.max(1, maxX - minX);
      const bhWorld = Math.max(1, maxY - minY);

      const dpr = window.devicePixelRatio || 1;
      const MAX_PIXELS = 12_000_000;
      let density = vp.scale * dpr;
      if (bwWorld * bhWorld * density * density > MAX_PIXELS) {
        density = Math.sqrt(MAX_PIXELS / (bwWorld * bhWorld));
      }
      const bw = Math.max(1, Math.ceil(bwWorld * density));
      const bh = Math.max(1, Math.ceil(bhWorld * density));

      let canvas = contentCanvasRef.current;
      if (!canvas) {
        canvas = document.createElement('canvas');
        contentCanvasRef.current = canvas;
      }
      if (canvas.width !== bw) canvas.width = bw;
      if (canvas.height !== bh) canvas.height = bh;
      const bctx = canvas.getContext('2d');
      if (!bctx) return;

      bctx.setTransform(1, 0, 0, 1, 0, 0);
      bctx.clearRect(0, 0, bw, bh);
      bctx.setTransform(density, 0, 0, density, -minX * density, -minY * density);

      const bakedVersions = new Map<string, number>();
      let maxZ = 0;
      for (const obj of visible) {
        renderObject(bctx, obj);
        bakedVersions.set(obj.id, obj.version);
        if (obj.zIndex > maxZ) maxZ = obj.zIndex;
      }

      bs.valid = true;
      bs.renderState = state;
      bs.hiddenKey = hiddenKey;
      bs.dragTargetId = dragTargetId;
      bs.textEditingId = textEditingId;
      bs.scale = vp.scale;
      bs.scaleDirty = false;
      bs.bounds = { x: minX, y: minY, width: bwWorld, height: bhWorld };
      bs.density = density;
      bs.bakedVersions = bakedVersions;
      bs.maxZ = maxZ;
    },
    [snapshot.renderState, textEditor, computeCombinedErasePreview]
  );

  // Layer 1: single O(1) GPU drawImage blit of baked content bitmap + CSS dot grid sync
  const drawBaseLayer = useCallback(
    (vpOverride?: Viewport) => {
      const vp = vpOverride ?? viewportRef.current;
      syncDotGrid(vp);

      const ctx = prepareCanvasCtx(baseCanvasRef.current);
      if (!ctx) return;

      ensureContentBake(vp);

      const bs = bakeStateRef.current;
      const bitmap = contentCanvasRef.current;
      if (bs.valid && bitmap) {
        const tl = worldToScreen(bs.bounds.x, bs.bounds.y, vp);
        const wpx = bs.bounds.width * vp.scale;
        const hpx = bs.bounds.height * vp.scale;
        ctx.save();
        ctx.imageSmoothingEnabled = Math.abs(bs.scale - vp.scale) > 0.0001;
        ctx.drawImage(bitmap, tl.x, tl.y, wpx, hpx);
        ctx.restore();
      }
    },
    [prepareCanvasCtx, syncDotGrid, ensureContentBake]
  );

  // Layer 2: Active local draft + remote live stroke drafts + flicker-free partial erase previews
  const drawDraftLayer = useCallback(
    (vpOverride?: Viewport) => {
      const vp = vpOverride ?? viewportRef.current;
      const ctx = prepareCanvasCtx(draftCanvasRef.current);
      if (!ctx) return;

      ctx.save();
      ctx.translate(vp.offsetX, vp.offsetY);
      ctx.scale(vp.scale, vp.scale);

      // 1. Live partial-erase surviving fragments (local & remote)
      const { previewFragments } = computeCombinedErasePreview();
      for (const frag of previewFragments) {
        renderObject(ctx, frag);
      }

      // 2. Remote in-progress strokes (kept pinned during finishing handoff for zero blink)
      for (const draft of Object.values(snapshot.remoteDrafts)) {
        if ((draft.active || draft.finishing) && draft.points.length > 0) {
          renderBrushStroke(ctx, {
            offsetX: 0,
            offsetY: 0,
            points: draft.points,
            strokeColor: draft.strokeColor,
            strokeWidth: draft.strokeWidth,
            opacity: draft.opacity,
            brush: draft.brush,
          });
        }
      }

      // 3. Local active stroke / willow lasso eraser silhouette / shape/drag preview
      const g = gestureRef.current;
      if (g.kind === 'stroke' && g.rawPoints.length > 0) {
        renderBrushStroke(ctx, {
          offsetX: 0,
          offsetY: 0,
          points: g.rawPoints,
          strokeColor,
          strokeWidth,
          opacity,
          brush: { preset: brushPreset, seed: g.seed, variant: brushVariant },
        });
      } else if (g.kind === 'erase' && g.activeEraseMode === 'lasso' && g.erasePath.length >= 2) {
        drawLassoEraseShape(ctx, g.erasePath, vp.scale, '#e11d48');
      } else if ((g.kind === 'shape' || g.kind === 'drag' || g.kind === 'resize') && g.previewObject) {
        renderObject(ctx, g.previewObject);
      }

      // 4. Remote active willow lasso eraser silhouettes
      for (const rd of Object.values(snapshot.remoteEraseDrafts)) {
        if (rd.active && rd.mode === 'lasso' && rd.points.length >= 2) {
          drawLassoEraseShape(ctx, rd.points, vp.scale, '#f43f5e');
        }
      }

      ctx.restore();
    },
    [
      prepareCanvasCtx,
      snapshot.remoteDrafts,
      snapshot.remoteEraseDrafts,
      computeCombinedErasePreview,
      strokeColor,
      strokeWidth,
      opacity,
      brushPreset,
      brushVariant,
    ]
  );

  // Layer 3: Selection box, resize handles, remote selections, subtle remote highlights, smooth 60fps cursors
  const drawOverlayLayer = useCallback(
    (vpOverride?: Viewport) => {
      const vp = vpOverride ?? viewportRef.current;
      const ctx = prepareCanvasCtx(overlayCanvasRef.current);
      if (!ctx) return;

      ctx.save();

      // 1. Subtle remote highlight halos (discrete shape/text edits only — never on handwriting/eraser fragments)
      const now = Date.now();
      for (const [objId, hl] of Object.entries(snapshot.recentRemoteHighlights)) {
        if (hl.expiresAt <= now) continue;
        const obj = snapshot.renderState.objects[objId];
        if (!obj || obj.deleted) continue;
        const b = getObjectBounds(obj);
        const tl = worldToScreen(b.x, b.y, vp);
        const w = b.width * vp.scale;
        const h = b.height * vp.scale;
      const remain = Math.max(0, Math.min(1, (hl.expiresAt - now) / 950));

      ctx.save();
      ctx.globalAlpha = 0.25 + remain * 0.65;
      ctx.strokeStyle = hl.color;
      ctx.lineWidth = 1.75;
      ctx.beginPath();
      ctx.roundRect(tl.x - 4, tl.y - 4, w + 8, h + 8, 6);
      ctx.stroke();

      // Compact floating micro-tag at top-left
      ctx.font = '500 10px -apple-system, BlinkMacSystemFont, sans-serif';
      const label = `${hl.userName} ${hl.actionLabel}`;
      const tw = ctx.measureText(label).width;
      ctx.fillStyle = hl.color;
      ctx.beginPath();
      ctx.roundRect(tl.x - 4, tl.y - 22, tw + 10, 16, 999);
      ctx.fill();
      ctx.fillStyle = '#ffffff';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, tl.x + 1, tl.y - 14);
      ctx.restore();
    }

    // 2. Remote active selections
    for (const sel of Object.values(snapshot.remoteSelections)) {
      for (const oid of sel.objectIds || []) {
        const obj = snapshot.renderState.objects[oid];
        if (!obj || obj.deleted) continue;
        const b = getObjectBounds(obj);
        const tl = worldToScreen(b.x, b.y, vp);
        const w = b.width * vp.scale;
        const h = b.height * vp.scale;
        ctx.save();
        ctx.strokeStyle = sel.color || '#ec4899';
        ctx.lineWidth = 1.5;
        ctx.strokeRect(tl.x - 3, tl.y - 3, w + 6, h + 6);
        if (sel.userName) {
          ctx.font = '500 11px -apple-system, BlinkMacSystemFont, sans-serif';
          const tw = ctx.measureText(sel.userName).width;
          ctx.fillStyle = sel.color || '#ec4899';
          ctx.beginPath();
          ctx.roundRect(tl.x + w - tw - 8, tl.y - 22, tw + 10, 17, 4);
          ctx.fill();
          ctx.fillStyle = '#ffffff';
          ctx.textBaseline = 'middle';
          ctx.fillText(sel.userName, tl.x + w - tw - 3, tl.y - 13.5);
        }
        ctx.restore();
      }
    }

    // 3. Local selection box & resize handles
    const g = gestureRef.current;
    const selectedObj =
      (g.kind === 'drag' || g.kind === 'resize') && g.previewObject && g.targetId === selectedId
        ? g.previewObject
        : selectedId
        ? snapshot.renderState.objects[selectedId]
        : null;

    if (selectedObj && !selectedObj.deleted) {
      const b = getObjectBounds(selectedObj);
      const tl = worldToScreen(b.x, b.y, vp);
      const w = b.width * vp.scale;
      const h = b.height * vp.scale;

      ctx.save();
      ctx.strokeStyle = '#3b82f6';
      ctx.lineWidth = 1.5;
      ctx.strokeRect(tl.x - 4, tl.y - 4, w + 8, h + 8);

      // Resize handles
      const handles = getResizeHandles(b);
      for (const pos of ['nw', 'ne', 'sw', 'se'] as HandlePosition[]) {
        const pt = worldToScreen(handles[pos].x, handles[pos].y, vp);
        ctx.fillStyle = '#ffffff';
        ctx.strokeStyle = '#3b82f6';
        ctx.lineWidth = 1.8;
        ctx.beginPath();
        ctx.roundRect(pt.x - 4.5, pt.y - 4.5, 9, 9, 2.5);
        ctx.fill();
        ctx.stroke();
      }
      ctx.restore();
    }

    // 4. Remote collaborator cursors (with smooth 60fps interpolated position + tool-aware halo)
    for (const cur of Object.values(snapshot.remoteCursors)) {
      const smoothed = smoothCursorsRef.current[cur.clientId] ?? { x: cur.x, y: cur.y };
      const pos = worldToScreen(smoothed.x, smoothed.y, vp);
      const color = cur.color || '#6366f1';
      const activity = snapshot.remoteActivities[cur.clientId];
      const activeNow = activity && activity.expiresAt > now ? activity : null;
      const remoteErase = snapshot.remoteEraseDrafts[cur.clientId];
      const isErasing = cur.tool === 'eraser' || activeNow?.action === 'erasing' || Boolean(remoteErase?.active);
      const isDrawing = activeNow?.action === 'drawing';

      ctx.save();
      ctx.translate(pos.x, pos.y);

      if (isErasing) {
        // Show translucent eraser ring matching the collaborator's actual eraser radius
        const ringR = Math.max(6, (remoteErase?.radius ?? 14) * vp.scale);
        ctx.fillStyle = `${color}1f`;
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.5;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.arc(0, 0, ringR, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.setLineDash([]);
      } else if (isDrawing) {
        // Minimal pen-nib dot indicator when actively writing/drawing
        ctx.fillStyle = color;
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 1.8;
        ctx.beginPath();
        ctx.arc(0, 0, 4.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      } else {
        // Crisp pointer arrow
        ctx.fillStyle = color;
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.lineTo(0, 15);
        ctx.lineTo(4.2, 11.4);
        ctx.lineTo(8, 17);
        ctx.lineTo(10.2, 15.6);
        ctx.lineTo(6.6, 10.2);
        ctx.lineTo(12, 9.6);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      }

      const baseName = cur.userName || '协作者';
      const label = activeNow ? `${baseName} · ${activeNow.label}` : baseName;
      ctx.font = '500 11px -apple-system, BlinkMacSystemFont, sans-serif';
      const tw = ctx.measureText(label).width;
      const pillX = isErasing ? 14 : 12;
      const pillY = isErasing ? 12 : 12;
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.roundRect(pillX, pillY, tw + 14, 20, 999);
      ctx.fill();
      ctx.fillStyle = '#ffffff';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, pillX + 7, pillY + 10);
      ctx.restore();
    }

    // 5. Eraser brush ring cursor preview (hidden in lasso mode since lasso draws its closed contour)
    const ec = eraserCursorRef.current;
    const liveEraseMode = gestureRef.current.kind === 'erase' ? gestureRef.current.activeEraseMode : eraserMode;
    if (ec.visible && liveEraseMode !== 'lasso' && (tool === 'eraser' || gestureRef.current.kind === 'erase')) {
      ctx.save();
      ctx.strokeStyle = liveEraseMode === 'partial' ? '#0f172a' : '#e11d48';
      ctx.fillStyle = liveEraseMode === 'partial' ? 'rgba(255,255,255,0.45)' : 'rgba(225,29,72,0.12)';
      ctx.lineWidth = 1.5;
      if (liveEraseMode === 'object') ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.arc(ec.x, ec.y, Math.max(4, eraserSize * vp.scale), 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }

    ctx.restore();
  }, [
    prepareCanvasCtx,
    selectedId,
    tool,
    eraserMode,
    eraserSize,
    snapshot.renderState,
    snapshot.remoteCursors,
    snapshot.remoteEraseDrafts,
    snapshot.remoteSelections,
    snapshot.recentRemoteHighlights,
    snapshot.remoteActivities,
  ]);

  // Decoupled per-layer effects: moving remote cursors NEVER triggers expensive base-layer redraws!
  useEffect(() => {
    drawBaseLayer();
  }, [drawBaseLayer, viewport]);

  useEffect(() => {
    drawDraftLayer();
  }, [drawDraftLayer, viewport]);

  useEffect(() => {
    drawOverlayLayer();
  }, [drawOverlayLayer, viewport]);

  // Smooth 60fps interpolation loop for remote collaborator cursors
  useEffect(() => {
    const targets = snapshot.remoteCursors;
    const ids = Object.keys(targets);
    // Prune departed cursors
    for (const k of Object.keys(smoothCursorsRef.current)) {
      if (!targets[k]) delete smoothCursorsRef.current[k];
    }
    if (ids.length === 0) return;

    let rafId = 0;
    const tick = () => {
      let moving = false;
      for (const id of ids) {
        const target = targets[id];
        if (!target) continue;
        const cur = smoothCursorsRef.current[id];
        if (!cur) {
          smoothCursorsRef.current[id] = { x: target.x, y: target.y };
        } else {
          const dx = target.x - cur.x;
          const dy = target.y - cur.y;
          if (Math.hypot(dx, dy) > 0.35) {
            cur.x += dx * 0.38;
            cur.y += dy * 0.38;
            moving = true;
          } else {
            cur.x = target.x;
            cur.y = target.y;
          }
        }
      }
      drawOverlayLayer();
      if (moving) {
        rafId = window.requestAnimationFrame(tick);
      }
    };
    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [snapshot.remoteCursors, drawOverlayLayer]);

  // Debounced crisp re-bake after zooming stops: wheel zoom stays smooth (scaled bitmap blit),
  // and the content bitmap is re-rasterized at the new density 130ms after the last zoom tick.
  const zoomRebakeTimerRef = useRef<number | null>(null);
  useEffect(() => {
    if (zoomRebakeTimerRef.current !== null) {
      window.clearTimeout(zoomRebakeTimerRef.current);
    }
    zoomRebakeTimerRef.current = window.setTimeout(() => {
      zoomRebakeTimerRef.current = null;
      if (Math.abs(bakeStateRef.current.scale - viewport.scale) > 0.0001 || bakeStateRef.current.scaleDirty) {
        bakeStateRef.current.scaleDirty = true;
        drawBaseLayer();
      }
    }, 130);
    return () => {
      if (zoomRebakeTimerRef.current !== null) {
        window.clearTimeout(zoomRebakeTimerRef.current);
        zoomRebakeTimerRef.current = null;
      }
    };
  }, [viewport.scale, drawBaseLayer]);

  const computePressure = (e: PointerEvent | React.PointerEvent, worldX: number, worldY: number): number => {
    // True stylus pressure from Wacom / Apple Pencil / Surface Pen / Huion etc.
    if (e.pointerType === 'pen') {
      const p = e.pressure > 0 ? e.pressure : 0.5;
      return Math.max(8, Math.min(255, Math.round(p * 255)));
    }
    // Velocity-based pseudo-pressure for mouse users so strokes still feel expressive.
    const g = gestureRef.current;
    const dt = Math.max(1, performance.now() - g.lastPointTime);
    const dist = Math.hypot(worldX - g.lastPointX, worldY - g.lastPointY);
    const speed = dist / dt; // px per ms
    const pseudo = Math.max(0.28, Math.min(0.88, 0.82 - speed * 0.22));
    return Math.round(pseudo * 255);
  };

  const commitTextEditor = useCallback(() => {
    if (!textEditor) return;
    const trimmed = textEditor.text.trim();
    if (textEditor.mode === 'create') {
      if (trimmed.length > 0) {
        const lines = trimmed.split('\n');
        const maxLen = Math.max(...lines.map((l) => l.length));
        const width = Math.max(80, Math.round(maxLen * textEditor.fontSize * 0.72 + 16));
        const height = Math.max(30, Math.round(lines.length * textEditor.fontSize * 1.4 + 12));
        const objId = `text-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        const obj: BoardObject = {
          id: objId,
          type: 'text',
          version: 1,
          deleted: false,
          zIndex: getNextZIndex(),
          x: textEditor.worldX,
          y: textEditor.worldY,
          width,
          height,
          strokeColor,
          fillColor: 'transparent',
          strokeWidth: 1,
          opacity,
          text: trimmed,
          fontSize: textEditor.fontSize,
        };
        if (client.submitOperation({ opType: 'CREATE', objectId: objId, object: obj })) {
          onRecordUndo({ kind: 'CREATE', objectId: objId, createdObject: obj });
          onSelectObject(objId);
          client.sendSelection([objId]);
        }
      }
    } else if (textEditor.objectId) {
      const existing = snapshot.renderState.objects[textEditor.objectId];
      if (existing && !existing.deleted && trimmed !== existing.text) {
        if (trimmed.length === 0) {
          if (client.submitOperation({ opType: 'DELETE', objectId: existing.id, baseVersion: existing.version })) {
            onRecordUndo({ kind: 'DELETE', objectId: existing.id });
            onSelectObject(null);
          }
        } else {
          const lines = trimmed.split('\n');
          const maxLen = Math.max(...lines.map((l) => l.length));
          const width = Math.max(80, Math.round(maxLen * (existing.fontSize || 18) * 0.72 + 16));
          const height = Math.max(30, Math.round(lines.length * (existing.fontSize || 18) * 1.4 + 12));
          const patch: ObjectPatch = { text: trimmed, width, height };
          const beforePatch: ObjectPatch = { text: existing.text, width: existing.width, height: existing.height };
          if (
            client.submitOperation({
              opType: 'UPDATE',
              objectId: existing.id,
              baseVersion: existing.version,
              patch,
            })
          ) {
            onRecordUndo({ kind: 'UPDATE', objectId: existing.id, beforePatch, afterPatch: patch });
          }
        }
      }
    }
    setTextEditor(null);
  }, [textEditor, getNextZIndex, strokeColor, opacity, client, onRecordUndo, onSelectObject, snapshot.renderState]);

  const updateLocalErasePreview = useCallback(
    (wx: number, wy: number, forceBroadcast = false) => {
      const g = gestureRef.current;
      const mode = g.activeEraseMode;
      const liveState = client.engine.renderState;

      if (mode === 'object') {
        const hit = hitTestTopObject(liveState, wx, wy, Math.max(10, eraserSize) / viewport.scale);
        if (hit && !g.erasedIds.has(hit.id)) {
          g.erasedIds.add(hit.id);
          if (client.submitOperation({ opType: 'DELETE', objectId: hit.id, baseVersion: hit.version })) {
            g.eraseUndoSteps.push({ kind: 'DELETE', objectId: hit.id });
            if (selectedId === hit.id) onSelectObject(null);
          }
        }
        return;
      }

      // Partial or Willow Lasso eraser: purely in-memory 60fps preview while dragging (ZERO DB writes, ZERO flicker)
      const last = g.erasePath[g.erasePath.length - 1];
      if (!last || Math.hypot(wx - last[0], wy - last[1]) >= 2 / viewport.scale) {
        g.erasePath.push([Math.round(wx * 10) / 10, Math.round(wy * 10) / 10]);
      }

      const activeObjs = getSortedActiveObjects(liveState);
      if (mode === 'lasso') {
        g.localErasePreview = previewLassoErase(activeObjs, g.erasePath);
      } else {
        g.localErasePreview = previewErasePath(activeObjs, g.erasePath, eraserSize);
      }
      drawBaseLayer();
      drawDraftLayer();

      const now = performance.now();
      if (forceBroadcast || now - g.lastEraseBroadcastAt >= 16) {
        g.lastEraseBroadcastAt = now;
        client.sendEraseDraft({
          mode,
          radius: eraserSize,
          points: g.erasePath,
          active: true,
        });
      }
    },
    [client, eraserSize, viewport.scale, selectedId, onSelectObject, drawBaseLayer, drawDraftLayer]
  );

  const commitPartialErasePreview = useCallback(() => {
    const g = gestureRef.current;
    const mode = g.activeEraseMode;
    if ((mode !== 'partial' && mode !== 'lasso') || !g.localErasePreview) return;

    const preview = g.localErasePreview;
    const liveState = client.engine.renderState;
    const steps: BatchUndoStep[] = [];
    let lastOpId: string | undefined;

    for (const [origId, fragments] of preview.byOriginalId.entries()) {
      const orig = liveState.objects[origId];
      if (!orig || orig.deleted) continue;

      if (fragments.length === 0) {
        // Stroke completely erased -> single DELETE
        const op = client.submitOperation({ opType: 'DELETE', objectId: orig.id, baseVersion: orig.version });
        if (op) {
          lastOpId = op.opId;
          steps.push({ kind: 'DELETE', objectId: orig.id });
          if (selectedId === orig.id) onSelectObject(null);
        }
      } else {
        // Flicker-free ordering:
        // 1) CREATE any additional split fragments FIRST so nothing ever vanishes momentarily
        for (let i = 1; i < fragments.length; i++) {
          const frag = fragments[i];
          const op = client.submitOperation({ opType: 'CREATE', objectId: frag.id, object: frag });
          if (op) {
            lastOpId = op.opId;
            steps.push({ kind: 'CREATE', objectId: frag.id });
          }
        }
        // 2) UPDATE the original stroke IN-PLACE with fragments[0] (supports both sliced points & willow cutouts!)
        const head = fragments[0];
        const beforePatch: ObjectPatch = {
          x: orig.x,
          y: orig.y,
          width: orig.width,
          height: orig.height,
          points: orig.points ? orig.points.map((pt) => [...pt]) : undefined,
          cutouts: orig.cutouts
            ? orig.cutouts.map((c) => ({ mode: c.mode, radius: c.radius, points: c.points.map((p) => [...p]) }))
            : [],
        };
        const afterPatch: ObjectPatch = {
          x: head.x,
          y: head.y,
          width: head.width,
          height: head.height,
          points: head.points,
          cutouts: head.cutouts,
        };
        const op = client.submitOperation({
          opType: 'UPDATE',
          objectId: orig.id,
          baseVersion: orig.version,
          patch: afterPatch,
        });
        if (op) {
          lastOpId = op.opId;
          steps.push({ kind: 'UPDATE', objectId: orig.id, beforePatch, afterPatch });
        }
      }
    }

    // Signal remote clients to keep erase preview pinned until lastOpId commits
    client.sendEraseDraft({
      mode,
      radius: eraserSize,
      points: [],
      active: false,
      lastOpId,
    });

    if (steps.length > 0) {
      g.eraseUndoSteps.push(...steps);
    }
  }, [client, eraserSize, selectedId, onSelectObject]);

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (textEditor) {
      commitTextEditor();
      return;
    }

    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    const world = screenToWorld(sx, sy, viewport);

    // Stylus hardware buttons mapping:
    // - Tail eraser (button 5 / buttons & 32) OR pen barrel button 1 (right-click, button 2 / buttons & 2) -> temporary eraser
    // - Middle button / pen barrel button 2 (button 1 / buttons & 4) OR Space -> temporary pan
    const isStylusTailEraser = e.pointerType === 'pen' && (e.button === 5 || (e.buttons & 32) !== 0);
    const isStylusBarrelEraser = e.pointerType === 'pen' && (e.button === 2 || (e.buttons & 2) !== 0);
    const isMiddlePan = e.button === 1 || (e.buttons & 4) !== 0;

    // Ignore regular mouse right-click
    if (e.pointerType !== 'pen' && e.button === 2) return;

    const activeTool: ToolType =
      spacePressed || isMiddlePan
        ? 'pan'
        : isStylusTailEraser || isStylusBarrelEraser
        ? 'eraser'
        : tool;

    e.currentTarget.setPointerCapture(e.pointerId);
    const g = gestureRef.current;
    g.pointerId = e.pointerId;
    g.startScreenX = sx;
    g.startScreenY = sy;
    g.startWorldX = world.x;
    g.startWorldY = world.y;
    g.startViewport = { ...viewport };
    g.previewObject = null;
    g.targetId = '';
    g.targetOrigin = null;
    g.handle = null;

    if (activeTool === 'pan') {
      g.kind = 'pan';
      return;
    }

    if (activeTool === 'text') {
      setTextEditor({
        mode: 'create',
        worldX: world.x,
        worldY: world.y,
        text: '',
        fontSize: Math.max(14, Math.min(48, Math.round(14 + strokeWidth * 2))),
      });
      return;
    }

    if (activeTool === 'eraser') {
      g.kind = 'erase';
      // When holding pen tail/barrel eraser while drawing with Willow brush, automatically use Willow Lasso Eraser!
      const isStylusQuickErase = isStylusTailEraser || isStylusBarrelEraser;
      const usingWillow = tool === 'stroke' && brushPreset === 'willow';
      g.activeEraseMode = isStylusQuickErase && usingWillow ? 'lasso' : eraserMode;
      g.erasedIds = new Set();
      g.erasePath = [];
      g.localErasePreview = null;
      g.lastEraseBroadcastAt = 0;
      g.eraseUndoSteps = [];
      eraserCursorRef.current = { x: sx, y: sy, visible: g.activeEraseMode !== 'lasso' };
      updateLocalErasePreview(world.x, world.y, true);
      drawOverlayLayer();
      return;
    }

    if (activeTool === 'select') {
      // Check resize handle on currently selected object first
      if (selectedId) {
        const cur = snapshot.renderState.objects[selectedId];
        if (cur && !cur.deleted) {
          const handle = hitTestResizeHandle(getObjectBounds(cur), world.x, world.y, 10 / viewport.scale);
          if (handle) {
            g.kind = 'resize';
            g.targetId = cur.id;
            g.targetOrigin = { ...cur };
            g.previewObject = { ...cur };
            g.handle = handle;
            g.lastMoveEmitAt = performance.now();
            return;
          }
        }
      }

      const hit = hitTestTopObject(snapshot.renderState, world.x, world.y, 10 / viewport.scale);
      if (hit) {
        onSelectObject(hit.id);
        client.sendSelection([hit.id]);
        g.kind = 'drag';
        g.targetId = hit.id;
        g.targetOrigin = { ...hit };
        g.previewObject = { ...hit };
        g.lastMoveEmitAt = performance.now();
      } else {
        onSelectObject(null);
        client.sendSelection([]);
        g.kind = 'none';
      }
      return;
    }

    if (activeTool === 'stroke') {
      g.kind = 'stroke';
      // Reuse the exact final object ID as draftId so remote clients hand off draft -> committed seamlessly.
      g.draftId = `stroke-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      g.seed = Math.floor(Math.random() * 1_000_000) + 1;
      g.lastPointTime = performance.now();
      g.lastPointX = world.x;
      g.lastPointY = world.y;
      g.lastDraftBroadcastAt = 0;
      const p = computePressure(e, world.x, world.y);
      const qx = Math.round(world.x * 10) / 10;
      const qy = Math.round(world.y * 10) / 10;
      g.lastPointX = qx;
      g.lastPointY = qy;
      g.rawPoints = [[qx, qy, p, Math.round(e.tiltX || 0), Math.round(e.tiltY || 0)]];
      g.lastDraftBroadcastAt = performance.now();
      // Immediately push initial dot so remote viewers see the stroke start with zero delay
      client.sendStrokeDraft({
        draftId: g.draftId,
        strokeColor,
        strokeWidth,
        opacity,
        brush: { preset: brushPreset, seed: g.seed, variant: brushVariant },
        points: g.rawPoints,
        active: true,
      });
      onTelemetry({
        pointerType: e.pointerType,
        pressure: p / 255,
        tiltX: Math.round(e.tiltX || 0),
        tiltY: Math.round(e.tiltY || 0),
        buttons: e.buttons,
        lastRawPoints: 1,
        lastCompressedPoints: 1,
      });
      drawDraftLayer();
      return;
    }

    if (activeTool === 'rect' || activeTool === 'ellipse' || activeTool === 'line') {
      g.kind = 'shape';
      const id = `${activeTool}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      g.previewObject = {
        id,
        type: activeTool,
        version: 1,
        deleted: false,
        zIndex: getNextZIndex(),
        x: world.x,
        y: world.y,
        width: 1,
        height: 1,
        x2: world.x,
        y2: world.y,
        strokeColor,
        fillColor: activeTool === 'line' ? 'transparent' : fillColor,
        strokeWidth,
        opacity,
      };
      drawDraftLayer();
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    const world = screenToWorld(sx, sy, viewport);

    // Broadcast live cursor (~25ms / 40Hz for fluid remote cursor interpolation)
    const now = performance.now();
    if (now - lastCursorSentAt.current >= 25) {
      lastCursorSentAt.current = now;
      const reportedTool = gestureRef.current.kind === 'erase' ? 'eraser' : tool;
      client.sendCursor(world.x, world.y, reportedTool);
    }

    // Track hover eraser ring cursor
    if (tool === 'eraser' || gestureRef.current.kind === 'erase') {
      eraserCursorRef.current = { x: sx, y: sy, visible: true };
      drawOverlayLayer();
    } else if (eraserCursorRef.current.visible) {
      eraserCursorRef.current.visible = false;
      drawOverlayLayer();
    }

    const g = gestureRef.current;
    if (g.kind === 'none' || g.pointerId !== e.pointerId) return;

    if (g.kind === 'pan') {
      // Zero-React-rerender 60fps pan: update viewportRef immediately and schedule a single RAF composite.
      const nextVp: Viewport = {
        ...g.startViewport,
        offsetX: g.startViewport.offsetX + (sx - g.startScreenX),
        offsetY: g.startViewport.offsetY + (sy - g.startScreenY),
      };
      viewportRef.current = nextVp;
      if (panRafRef.current === null) {
        panRafRef.current = window.requestAnimationFrame(() => {
          panRafRef.current = null;
          const liveVp = viewportRef.current;
          drawBaseLayer(liveVp);
          drawDraftLayer(liveVp);
          drawOverlayLayer(liveVp);
        });
      }
      return;
    }

    if (g.kind === 'erase') {
      updateLocalErasePreview(world.x, world.y, false);
      return;
    }

    if (g.kind === 'stroke') {
      // Read high-frequency coalesced stylus events (200-300Hz tablets) for silky curves
      const nativeEvent = e.nativeEvent as PointerEvent;
      const coalesced =
        typeof nativeEvent.getCoalescedEvents === 'function' ? nativeEvent.getCoalescedEvents() : [nativeEvent];
      const samples = coalesced.length > 0 ? coalesced : [nativeEvent];

      let lastP = 128;
      let lastTiltX = 0;
      let lastTiltY = 0;
      for (const ev of samples) {
        const wpt = screenToWorld(ev.clientX - rect.left, ev.clientY - rect.top, viewport);
        const dist = Math.hypot(wpt.x - g.lastPointX, wpt.y - g.lastPointY);
        if (dist < 1.0 / viewport.scale) continue;
        lastP = computePressure(ev, wpt.x, wpt.y);
        lastTiltX = Math.round(ev.tiltX || 0);
        lastTiltY = Math.round(ev.tiltY || 0);
        // Quantize online to 0.1px so draft and committed coordinates are bit-for-bit identical (zero jump on pen-up)
        const qx = Math.round(wpt.x * 10) / 10;
        const qy = Math.round(wpt.y * 10) / 10;
        g.rawPoints.push([qx, qy, lastP, lastTiltX, lastTiltY]);
        g.lastPointX = qx;
        g.lastPointY = qy;
        g.lastPointTime = performance.now();
      }

      onTelemetry({
        pointerType: e.pointerType,
        pressure: lastP / 255,
        tiltX: lastTiltX,
        tiltY: lastTiltY,
        buttons: e.buttons,
        lastRawPoints: g.rawPoints.length,
        lastCompressedPoints: g.rawPoints.length,
      });

      drawDraftLayer();

      // Real-time 60Hz ephemeral live stroke stream (~16ms) so remote viewers watch writing live
      if (now - g.lastDraftBroadcastAt >= 16 && g.rawPoints.length > 1) {
        g.lastDraftBroadcastAt = now;
        const previewPts =
          g.rawPoints.length > 100 ? simplifyStrokePoints(g.rawPoints, 0.6) : g.rawPoints;
        client.sendStrokeDraft({
          draftId: g.draftId,
          strokeColor,
          strokeWidth,
          opacity,
          brush: { preset: brushPreset, seed: g.seed, variant: brushVariant },
          points: previewPts,
          active: true,
        });
      }
      return;
    }

    if (g.kind === 'shape' && g.previewObject) {
      if (g.previewObject.type === 'line') {
        g.previewObject = {
          ...g.previewObject,
          x2: world.x,
          y2: world.y,
          width: Math.abs(world.x - g.startWorldX),
          height: Math.abs(world.y - g.startWorldY),
        };
      } else {
        const minX = Math.min(g.startWorldX, world.x);
        const minY = Math.min(g.startWorldY, world.y);
        g.previewObject = {
          ...g.previewObject,
          x: minX,
          y: minY,
          width: Math.max(4, Math.abs(world.x - g.startWorldX)),
          height: Math.max(4, Math.abs(world.y - g.startWorldY)),
        };
      }
      drawDraftLayer();
      return;
    }

    if (g.kind === 'drag' && g.targetOrigin && g.previewObject) {
      const dx = world.x - g.startWorldX;
      const dy = world.y - g.startWorldY;
      if (g.targetOrigin.type === 'line') {
        g.previewObject = {
          ...g.targetOrigin,
          x: g.targetOrigin.x + dx,
          y: g.targetOrigin.y + dy,
          x2: (g.targetOrigin.x2 ?? g.targetOrigin.x) + dx,
          y2: (g.targetOrigin.y2 ?? g.targetOrigin.y) + dy,
        };
      } else {
        g.previewObject = {
          ...g.targetOrigin,
          x: g.targetOrigin.x + dx,
          y: g.targetOrigin.y + dy,
        };
      }
      drawBaseLayer();
      drawDraftLayer();
      drawOverlayLayer();

      // Throttled live sync during drag (~90ms) while preserving smooth local anchor
      if (now - g.lastMoveEmitAt >= 90) {
        g.lastMoveEmitAt = now;
        const latest = snapshot.renderState.objects[g.targetId];
        if (latest && !latest.deleted) {
          const patch: ObjectPatch =
            g.previewObject.type === 'line'
              ? { x: g.previewObject.x, y: g.previewObject.y, x2: g.previewObject.x2, y2: g.previewObject.y2 }
              : { x: g.previewObject.x, y: g.previewObject.y };
          client.submitOperation({
            opType: 'UPDATE',
            objectId: g.targetId,
            baseVersion: latest.version,
            patch,
          });
        }
      }
      return;
    }

    if (g.kind === 'resize' && g.targetOrigin && g.previewObject && g.handle) {
      const orig = g.targetOrigin;
      const dx = world.x - g.startWorldX;
      const dy = world.y - g.startWorldY;
      let nx = orig.x;
      let ny = orig.y;
      let nw = orig.width;
      let nh = orig.height;

      if (g.handle.includes('e')) nw = Math.max(16, orig.width + dx);
      if (g.handle.includes('s')) nh = Math.max(16, orig.height + dy);
      if (g.handle.includes('w')) {
        const clamped = Math.min(dx, orig.width - 16);
        nx = orig.x + clamped;
        nw = orig.width - clamped;
      }
      if (g.handle.includes('n')) {
        const clamped = Math.min(dy, orig.height - 16);
        ny = orig.y + clamped;
        nh = orig.height - clamped;
      }

      if (orig.type === 'line') {
        g.previewObject = {
          ...orig,
          x: nx,
          y: ny,
          width: nw,
          height: nh,
          x2: nx + nw,
          y2: ny + nh,
        };
      } else {
        g.previewObject = { ...orig, x: nx, y: ny, width: nw, height: nh };
      }

      drawBaseLayer();
      drawDraftLayer();
      drawOverlayLayer();

      if (now - g.lastMoveEmitAt >= 90) {
        g.lastMoveEmitAt = now;
        const latest = snapshot.renderState.objects[g.targetId];
        if (latest && !latest.deleted) {
          const patch: ObjectPatch = {
            x: g.previewObject.x,
            y: g.previewObject.y,
            width: g.previewObject.width,
            height: g.previewObject.height,
            ...(g.previewObject.type === 'line' ? { x2: g.previewObject.x2, y2: g.previewObject.y2 } : {}),
          };
          client.submitOperation({
            opType: 'UPDATE',
            objectId: g.targetId,
            baseVersion: latest.version,
            patch,
          });
        }
      }
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const g = gestureRef.current;
    if (g.kind === 'none' || g.pointerId !== e.pointerId) return;

    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }

    if (g.kind === 'stroke') {
      const rawCount = g.rawPoints.length;
      if (rawCount > 0) {
        // True WYSIWYG: do NOT reshape strokes on pen-up. Only prune redundant samples if a single
        // stroke is extraordinarily long (> 600 points) with imperceptible 0.08px tolerance.
        const finalPoints = rawCount > 600 ? simplifyStrokePoints(g.rawPoints, 0.08) : g.rawPoints;
        const normalized = normalizeStrokePoints(finalPoints);
        onTelemetry({
          pointerType: e.pointerType,
          pressure: (g.rawPoints[rawCount - 1]?.[2] ?? 128) / 255,
          tiltX: g.rawPoints[rawCount - 1]?.[3] ?? 0,
          tiltY: g.rawPoints[rawCount - 1]?.[4] ?? 0,
          buttons: e.buttons,
          lastRawPoints: rawCount,
          lastCompressedPoints: normalized.points.length,
        });

        // Push final draft frame first so short/fast strokes still appear instantly on remote screens
        client.sendStrokeDraft({
          draftId: g.draftId,
          strokeColor,
          strokeWidth,
          opacity,
          brush: { preset: brushPreset, seed: g.seed, variant: brushVariant },
          points: finalPoints,
          active: true,
        });

        const objId = g.draftId;
        const obj: BoardObject = {
          id: objId,
          type: 'stroke',
          version: 1,
          deleted: false,
          zIndex: getNextZIndex(),
          x: normalized.x,
          y: normalized.y,
          width: normalized.width,
          height: normalized.height,
          strokeColor,
          fillColor: 'transparent',
          strokeWidth,
          opacity,
          brush: { preset: brushPreset, seed: g.seed, variant: brushVariant },
          points: normalized.points,
        };
        if (client.submitOperation({ opType: 'CREATE', objectId: objId, object: obj })) {
          onRecordUndo({ kind: 'CREATE', objectId: objId, createdObject: obj });
        }

        // Mark draft as finishing (remote keeps rendering it until OP_COMMIT with matching objId arrives)
        client.sendStrokeDraft({
          draftId: g.draftId,
          strokeColor,
          strokeWidth,
          opacity,
          brush: { preset: brushPreset, seed: g.seed, variant: brushVariant },
          points: [],
          active: false,
        });
      }
    } else if (g.kind === 'shape' && g.previewObject) {
      const obj = g.previewObject;
      const validSize =
        obj.type === 'line'
          ? Math.hypot((obj.x2 ?? obj.x) - obj.x, (obj.y2 ?? obj.y) - obj.y) >= 4
          : obj.width >= 6 || obj.height >= 6;
      if (validSize) {
        if (client.submitOperation({ opType: 'CREATE', objectId: obj.id, object: obj })) {
          onRecordUndo({ kind: 'CREATE', objectId: obj.id, createdObject: obj });
          onSelectObject(obj.id);
          client.sendSelection([obj.id]);
        }
      }
    } else if ((g.kind === 'drag' || g.kind === 'resize') && g.targetOrigin && g.previewObject) {
      const orig = g.targetOrigin;
      const fin = g.previewObject;
      const changed =
        orig.x !== fin.x ||
        orig.y !== fin.y ||
        orig.width !== fin.width ||
        orig.height !== fin.height ||
        orig.x2 !== fin.x2 ||
        orig.y2 !== fin.y2;
      if (changed) {
        const latest = snapshot.renderState.objects[g.targetId];
        if (latest && !latest.deleted) {
          const afterPatch: ObjectPatch =
            fin.type === 'line'
              ? { x: fin.x, y: fin.y, width: fin.width, height: fin.height, x2: fin.x2, y2: fin.y2 }
              : { x: fin.x, y: fin.y, width: fin.width, height: fin.height };
          const beforePatch: ObjectPatch =
            orig.type === 'line'
              ? { x: orig.x, y: orig.y, width: orig.width, height: orig.height, x2: orig.x2, y2: orig.y2 }
              : { x: orig.x, y: orig.y, width: orig.width, height: orig.height };
          if (
            client.submitOperation({
              opType: 'UPDATE',
              objectId: g.targetId,
              baseVersion: latest.version,
              patch: afterPatch,
            })
          ) {
            onRecordUndo({ kind: 'UPDATE', objectId: g.targetId, beforePatch, afterPatch });
          }
        }
      }
    } else if (g.kind === 'pan') {
      if (panRafRef.current !== null) {
        window.cancelAnimationFrame(panRafRef.current);
        panRafRef.current = null;
      }
      onViewportChange({ ...viewportRef.current });
    } else if (g.kind === 'erase') {
      commitPartialErasePreview();
      if (g.eraseUndoSteps.length > 0) {
        onRecordUndo({
          kind: 'BATCH',
          objectId: g.eraseUndoSteps[0].objectId,
          steps: [...g.eraseUndoSteps],
        });
      }
    }

    g.kind = 'none';
    g.rawPoints = [];
    g.previewObject = null;
    g.targetOrigin = null;
    g.erasePath = [];
    g.localErasePreview = null;
    g.eraseUndoSteps = [];
    if (tool !== 'eraser') {
      eraserCursorRef.current.visible = false;
    }
    drawBaseLayer();
    drawDraftLayer();
    drawOverlayLayer();
  };

  const handleDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const world = screenToWorld(e.clientX - rect.left, e.clientY - rect.top, viewport);
    const hit = hitTestTopObject(snapshot.renderState, world.x, world.y, 10 / viewport.scale);
    if (hit && hit.type === 'text') {
      setTextEditor({
        mode: 'edit',
        objectId: hit.id,
        worldX: hit.x,
        worldY: hit.y,
        text: hit.text || '',
        fontSize: hit.fontSize || 18,
      });
    }
  };

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    e.preventDefault();
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect) return;

    // Ctrl/Meta + Wheel or normal wheel zooms smoothly toward cursor
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    const zoomFactor = e.deltaY < 0 ? 1.1 : 0.91;
    const nextScale = Math.max(0.2, Math.min(4, viewport.scale * zoomFactor));
    const ratio = nextScale / viewport.scale;
    onViewportChange({
      scale: nextScale,
      offsetX: mx - (mx - viewport.offsetX) * ratio,
      offsetY: my - (my - viewport.offsetY) * ratio,
    });
  };

  const cursorClass =
    spacePressed || tool === 'pan'
      ? 'cursor-grab active:cursor-grabbing'
      : tool === 'select'
      ? 'cursor-default'
      : tool === 'text'
      ? 'cursor-text'
      : 'cursor-crosshair';

  const editorScreenPos = textEditor ? worldToScreen(textEditor.worldX, textEditor.worldY, viewport) : null;

  return (
    <div
      ref={containerRef}
      className={`canvas-stage relative h-full w-full overflow-hidden ${cursorClass}`}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
      onDoubleClick={handleDoubleClick}
      onWheel={handleWheel}
      onContextMenu={(e) => e.preventDefault()}
    >
      <div ref={dotGridRef} className="pointer-events-none absolute inset-0" />
      <canvas ref={baseCanvasRef} className="pointer-events-none absolute inset-0 h-full w-full" />
      <canvas ref={draftCanvasRef} className="pointer-events-none absolute inset-0 h-full w-full" />
      <canvas ref={overlayCanvasRef} className="pointer-events-none absolute inset-0 h-full w-full" />

      {textEditor && editorScreenPos && (
        <textarea
          ref={textInputRef}
          value={textEditor.text}
          onChange={(e) => setTextEditor({ ...textEditor, text: e.target.value })}
          onBlur={commitTextEditor}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              setTextEditor(null);
            } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              commitTextEditor();
            }
          }}
          placeholder="输入文字 (Ctrl+Enter 确认)"
          style={{
            left: editorScreenPos.x,
            top: editorScreenPos.y,
            fontSize: `${textEditor.fontSize * viewport.scale}px`,
            color: strokeColor,
            lineHeight: 1.35,
          }}
          className="absolute z-30 min-h-[38px] min-w-[160px] resize rounded-lg border-2 border-blue-500 bg-white/95 px-2 py-1 font-medium shadow-lg outline-none"
        />
      )}
    </div>
  );
};
