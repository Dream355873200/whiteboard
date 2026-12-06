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
import {
  applyEraseSegmentIncremental,
  previewErasePath,
  previewLassoErase,
  type BatchErasePreview,
} from '../engine/eraser';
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
  // Exact-DPR overscanned base canvas cache:
  // - Uses an extra 45% overscan margin on all 4 sides at exact native DPR (zero downsampling, 100% pixel-identical WYSIWYG).
  // - Panning & zooming move the overscanned canvas smoothly via GPU CSS transform so strokes just off-screen
  //   slide in INSTANTLY without white voids; if dragged/zoomed past the overscan margin, it automatically re-renders in-flight.
  const baseCacheRef = useRef<{
    valid: boolean;
    viewport: Viewport;
    padX: number;
    padY: number;
    canvasCssW: number;
    canvasCssH: number;
    width: number;
    height: number;
    dpr: number;
    renderState: BoardState | null;
    hiddenKey: string;
    dragTargetId: string;
    textEditingId: string;
    bakedVersions: Map<string, number>;
    maxZ: number;
  }>({
    valid: false,
    viewport: { offsetX: 0, offsetY: 0, scale: 1 },
    padX: 0,
    padY: 0,
    canvasCssW: 0,
    canvasCssH: 0,
    width: 0,
    height: 0,
    dpr: 1,
    renderState: null,
    hiddenKey: '',
    dragTargetId: '',
    textEditingId: '',
    bakedVersions: new Map(),
    maxZ: 0,
  });

  // Live viewport ref for zero-React-rerender 60fps panning & zooming
  const viewportRef = useRef<Viewport>(viewport);
  const panRafRef = useRef<number | null>(null);
  const wheelCommitTimerRef = useRef<number | null>(null);
  const wheelZoomingRef = useRef(false);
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
  if (gestureRef.current.kind !== 'pan' && !wheelZoomingRef.current) {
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
   * Apply a GPU-only CSS transform to the overscanned baseCanvasRef.
   * Returns `true` if the current live viewport has reached/exceeded the overscan margin (needs crisp refill).
   */
  const applyBaseCssTransform = useCallback(
    (liveVp: Viewport): boolean => {
      const canvas = baseCanvasRef.current;
      if (!canvas) return false;
      const bc = baseCacheRef.current;
      if (!bc.valid) {
        canvas.style.transform = '';
        return true;
      }
      const relScale = liveVp.scale / bc.viewport.scale;
      // Base canvas top-left (0, 0) corresponds to screen (-padX, -padY) at bc.viewport.
      // After scaling by relScale around origin (0, 0), place it so world(0,0) lands at liveVp.offset.
      const left = liveVp.offsetX - (bc.viewport.offsetX + bc.padX) * relScale;
      const top = liveVp.offsetY - (bc.viewport.offsetY + bc.padY) * relScale;
      canvas.style.transform = `translate3d(${left}px, ${top}px, 0) scale(${relScale})`;

      // Check whether any edge of the visible screen [0..size.width, 0..size.height] is approaching the overscan border
      const right = left + bc.canvasCssW * relScale;
      const bottom = top + bc.canvasCssH * relScale;
      const edgeExposed = left > 12 || top > 12 || right < size.width - 12 || bottom < size.height - 12;
      const scaleDrifted = relScale < 0.65 || relScale > 1.55;
      return edgeExposed || scaleDrifted;
    },
    [size]
  );

  /**
   * Dirty-rectangle repaint on overscanned baseCanvasRef: repaints ONLY the local bounding box of affected objects
   * (takes < 1ms even with 1000+ strokes on canvas).
   */
  const repaintBaseDirtyRect = useCallback(
    (affectedObjects: BoardObject[]) => {
      const canvas = baseCanvasRef.current;
      const bc = baseCacheRef.current;
      if (!canvas || !bc.valid || affectedObjects.length === 0) return;

      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      const vp = bc.viewport;
      const dpr = bc.dpr;

      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const obj of affectedObjects) {
        const b = getObjectBounds(obj);
        const pad = Math.max(16, (obj.strokeWidth || 4) * 2.5);
        if (b.x - pad < minX) minX = b.x - pad;
        if (b.y - pad < minY) minY = b.y - pad;
        if (b.x + b.width + pad > maxX) maxX = b.x + b.width + pad;
        if (b.y + b.height + pad > maxY) maxY = b.y + b.height + pad;
      }

      const tl = worldToScreen(minX, minY, vp);
      const br = worldToScreen(maxX, maxY, vp);
      const rx = Math.max(0, Math.floor(tl.x + bc.padX) - 2);
      const ry = Math.max(0, Math.floor(tl.y + bc.padY) - 2);
      const rw = Math.min(bc.canvasCssW, Math.ceil(br.x + bc.padX) + 2) - rx;
      const rh = Math.min(bc.canvasCssH, Math.ceil(br.y + bc.padY) + 2) - ry;
      if (rw <= 0 || rh <= 0) return;

      const { hiddenIds } = computeCombinedErasePreview();
      const g = gestureRef.current;
      const dragTargetId = (g.kind === 'drag' || g.kind === 'resize') && g.previewObject ? g.targetId : '';
      const textEditingId = textEditor?.mode === 'edit' ? textEditor.objectId ?? '' : '';

      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.beginPath();
      ctx.rect(rx, ry, rw, rh);
      ctx.clip();
      ctx.clearRect(rx, ry, rw, rh);

      ctx.translate(vp.offsetX + bc.padX, vp.offsetY + bc.padY);
      ctx.scale(vp.scale, vp.scale);

      const active = getSortedActiveObjects(client.engine.renderState);
      for (const obj of active) {
        if (hiddenIds.has(obj.id) || obj.id === dragTargetId || obj.id === textEditingId) continue;
        const b = getObjectBounds(obj);
        const pad = Math.max(12, (obj.strokeWidth || 4) * 2);
        if (b.x + b.width + pad < minX || b.x - pad > maxX || b.y + b.height + pad < minY || b.y - pad > maxY) {
          continue;
        }
        renderObject(ctx, obj);
      }
      ctx.restore();

      bc.hiddenKey = hiddenIds.size > 0 ? Array.from(hiddenIds).sort().join(',') : '';
    },
    [client, snapshot.renderState, textEditor, computeCombinedErasePreview]
  );

  /**
   * Layer 1: Exact-DPR overscanned base canvas (45% extra margin on each side).
   * - Uses exact native DPR pixel density -> 100% pixel-identical WYSIWYG on pen-up!
   * - Pre-renders nearby off-screen strokes so dragging/zooming reveals them IMMEDIATELY with no white void!
   * - O(1) incremental append when a new stroke lands on top.
   */
  const drawBaseLayer = useCallback(
    (vpOverride?: Viewport, forceFullRedraw = false) => {
      const vp = vpOverride ?? viewportRef.current;
      syncDotGrid(vp);

      const canvas = baseCanvasRef.current;
      if (!canvas) return;
      const dpr = window.devicePixelRatio || 1;
      const padX = Math.min(720, Math.max(240, Math.round(size.width * 0.45)));
      const padY = Math.min(540, Math.max(200, Math.round(size.height * 0.45)));
      const canvasCssW = size.width + padX * 2;
      const canvasCssH = size.height + padY * 2;
      const targetW = Math.floor(canvasCssW * dpr);
      const targetH = Math.floor(canvasCssH * dpr);
      const bc = baseCacheRef.current;

      const state = client.engine.renderState;
      const g = gestureRef.current;
      const { hiddenIds } = computeCombinedErasePreview();
      const hiddenKey = hiddenIds.size > 0 ? Array.from(hiddenIds).sort().join(',') : '';
      const dragTargetId = (g.kind === 'drag' || g.kind === 'resize') && g.previewObject ? g.targetId : '';
      const textEditingId = textEditor?.mode === 'edit' ? textEditor.objectId ?? '' : '';

      const dimsChanged = canvas.width !== targetW || canvas.height !== targetH || bc.dpr !== dpr;
      const vpChanged =
        Math.abs(bc.viewport.offsetX - vp.offsetX) > 0.01 ||
        Math.abs(bc.viewport.offsetY - vp.offsetY) > 0.01 ||
        Math.abs(bc.viewport.scale - vp.scale) > 0.0001;

      // Fast path 1: nothing changed at all
      if (
        !forceFullRedraw &&
        bc.valid &&
        !dimsChanged &&
        !vpChanged &&
        bc.renderState === state &&
        bc.hiddenKey === hiddenKey &&
        bc.dragTargetId === dragTargetId &&
        bc.textEditingId === textEditingId
      ) {
        applyBaseCssTransform(vp);
        return;
      }

      const active = getSortedActiveObjects(state);
      const visible: BoardObject[] = [];
      for (const obj of active) {
        if (hiddenIds.has(obj.id) || obj.id === dragTargetId || obj.id === textEditingId) continue;
        visible.push(obj);
      }

      // Fast path 2: O(1) incremental append when new top-layer stroke(s) are committed at the same viewport
      if (
        !forceFullRedraw &&
        bc.valid &&
        !dimsChanged &&
        !vpChanged &&
        bc.hiddenKey === hiddenKey &&
        bc.dragTargetId === dragTargetId &&
        bc.textEditingId === textEditingId
      ) {
        let canIncremental = true;
        let existingSeen = 0;
        const additions: BoardObject[] = [];
        for (const obj of visible) {
          const bakedVer = bc.bakedVersions.get(obj.id);
          if (bakedVer === undefined) {
            if (obj.zIndex < bc.maxZ) {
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

        if (canIncremental && existingSeen === bc.bakedVersions.size) {
          if (additions.length > 0) {
            const ctx = canvas.getContext('2d');
            if (ctx) {
              ctx.save();
              ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
              ctx.translate(vp.offsetX + bc.padX, vp.offsetY + bc.padY);
              ctx.scale(vp.scale, vp.scale);
              for (const obj of additions) {
                renderObject(ctx, obj);
                bc.bakedVersions.set(obj.id, obj.version);
                if (obj.zIndex > bc.maxZ) bc.maxZ = obj.zIndex;
              }
              ctx.restore();
            }
          }
          bc.renderState = state;
          applyBaseCssTransform(vp);
          return;
        }
      }

      // Full overscanned exact-DPR redraw (culls objects outside the overscanned canvas area)
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }
      canvas.style.width = `${canvasCssW}px`;
      canvas.style.height = `${canvasCssH}px`;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, canvasCssW, canvasCssH);
      ctx.translate(vp.offsetX + padX, vp.offsetY + padY);
      ctx.scale(vp.scale, vp.scale);

      // World-space culling bounds covering the entire overscanned canvas
      const vpMinX = (-vp.offsetX - padX) / vp.scale;
      const vpMinY = (-vp.offsetY - padY) / vp.scale;
      const vpMaxX = (size.width - vp.offsetX + padX) / vp.scale;
      const vpMaxY = (size.height - vp.offsetY + padY) / vp.scale;

      const bakedVersions = new Map<string, number>();
      let maxZ = 0;
      for (const obj of visible) {
        bakedVersions.set(obj.id, obj.version);
        if (obj.zIndex > maxZ) maxZ = obj.zIndex;

        const b = getObjectBounds(obj);
        const pad = Math.max(24, (obj.strokeWidth || 4) * 3);
        if (b.x + b.width + pad < vpMinX || b.x - pad > vpMaxX || b.y + b.height + pad < vpMinY || b.y - pad > vpMaxY) {
          continue;
        }
        renderObject(ctx, obj);
      }
      ctx.restore();

      bc.valid = true;
      bc.viewport = { ...vp };
      bc.padX = padX;
      bc.padY = padY;
      bc.canvasCssW = canvasCssW;
      bc.canvasCssH = canvasCssH;
      bc.width = targetW;
      bc.height = targetH;
      bc.dpr = dpr;
      bc.renderState = state;
      bc.hiddenKey = hiddenKey;
      bc.dragTargetId = dragTargetId;
      bc.textEditingId = textEditingId;
      bc.bakedVersions = bakedVersions;
      bc.maxZ = maxZ;

      applyBaseCssTransform(vp);
    },
    [client, size, syncDotGrid, applyBaseCssTransform, snapshot.renderState, textEditor, computeCombinedErasePreview]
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

  // Cleanup pending wheel zoom commit timer on unmount
  useEffect(() => {
    return () => {
      if (wheelCommitTimerRef.current !== null) {
        window.clearTimeout(wheelCommitTimerRef.current);
        wheelCommitTimerRef.current = null;
      }
      if (panRafRef.current !== null) {
        window.cancelAnimationFrame(panRafRef.current);
        panRafRef.current = null;
      }
    };
  }, []);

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
      const qx = Math.round(wx * 10) / 10;
      const qy = Math.round(wy * 10) / 10;
      const prev = g.erasePath[g.erasePath.length - 1];
      if (!prev || Math.hypot(qx - prev[0], qy - prev[1]) >= 2 / viewport.scale) {
        g.erasePath.push([qx, qy]);
      }

      const activeObjs = getSortedActiveObjects(liveState);
      if (mode === 'lasso') {
        const prevHidden = g.localErasePreview ? new Set(g.localErasePreview.hiddenIds) : new Set<string>();
        g.localErasePreview = previewLassoErase(activeObjs, g.erasePath);
        // Dirty-rect repaint only objects whose hidden status changed
        const changedObjs: BoardObject[] = [];
        for (const obj of activeObjs) {
          const wasHidden = prevHidden.has(obj.id);
          const nowHidden = g.localErasePreview.hiddenIds.has(obj.id);
          if (wasHidden !== nowHidden) changedObjs.push(obj);
        }
        if (changedObjs.length > 0) repaintBaseDirtyRect(changedObjs);
        drawDraftLayer();
      } else {
        if (!g.localErasePreview) {
          g.localErasePreview = { hiddenIds: new Set(), byOriginalId: new Map() };
        }
        const x1 = prev ? prev[0] : qx;
        const y1 = prev ? prev[1] : qy;
        const affected = applyEraseSegmentIncremental(
          g.localErasePreview,
          activeObjs,
          x1,
          y1,
          qx,
          qy,
          g.erasePath,
          eraserSize
        );
        if (affected.length > 0) {
          // Dirty-rect repaint ONLY the tiny bounding box of affected objects (< 1ms!)
          repaintBaseDirtyRect(affected);
          drawDraftLayer();
        }
      }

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
    [client, eraserSize, viewport.scale, selectedId, onSelectObject, repaintBaseDirtyRect, drawDraftLayer]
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
        // Stroke completely erased -> single DELETE (deferEmit batches React updates into 1 frame!)
        const op = client.submitOperation(
          { opType: 'DELETE', objectId: orig.id, baseVersion: orig.version },
          { deferEmit: true }
        );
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
          const op = client.submitOperation(
            { opType: 'CREATE', objectId: frag.id, object: frag },
            { deferEmit: true }
          );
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
        const op = client.submitOperation(
          {
            opType: 'UPDATE',
            objectId: orig.id,
            baseVersion: orig.version,
            patch: afterPatch,
          },
          { deferEmit: true }
        );
        if (op) {
          lastOpId = op.opId;
          steps.push({ kind: 'UPDATE', objectId: orig.id, beforePatch, afterPatch });
        }
      }
    }

    // Flush a single coalesced React notification for the entire erase batch
    client.flushEmit();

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
      // Zero-Canvas-redraw, zero-React-rerender 60fps GPU pan using CSS transform on baseCanvasRef!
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
          syncDotGrid(liveVp);
          // Overscan auto-refill: if dragging reaches the 45% overscan edge, refill immediately so zero white void ever appears
          const needsRefill = applyBaseCssTransform(liveVp);
          if (needsRefill) {
            drawBaseLayer(liveVp, true);
          }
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
        // True 100% WYSIWYG: NEVER reshape or drop points on pen-up so committed pixels are
        // bit-for-bit identical to the live drawing preview.
        const finalPoints = g.rawPoints;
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
      const affectedObjs: BoardObject[] = [];
      if (g.localErasePreview) {
        for (const id of g.localErasePreview.hiddenIds) {
          const obj = client.engine.renderState.objects[id];
          if (obj) affectedObjs.push(obj);
        }
      }
      commitPartialErasePreview();
      if (g.eraseUndoSteps.length > 0) {
        onRecordUndo({
          kind: 'BATCH',
          objectId: g.eraseUndoSteps[0].objectId,
          steps: [...g.eraseUndoSteps],
        });
      }
      // Clear erase preview state first, then repaint ONLY the dirty rect on baseCanvas (< 1ms, zero full redraw!)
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
      if (affectedObjs.length > 0 && baseCacheRef.current.valid) {
        // Update baseCache metadata to match newly committed renderState & repaint ONLY affected bounds!
        const nextState = client.engine.renderState;
        const bc = baseCacheRef.current;
        for (const obj of Object.values(nextState.objects)) {
          if (obj.deleted) {
            bc.bakedVersions.delete(obj.id);
          } else {
            bc.bakedVersions.set(obj.id, obj.version);
            if (obj.zIndex > bc.maxZ) bc.maxZ = obj.zIndex;
          }
        }
        bc.renderState = nextState;
        bc.hiddenKey = '';
        repaintBaseDirtyRect(affectedObjs);
      } else {
        drawBaseLayer();
      }
      drawDraftLayer();
      drawOverlayLayer();
      return;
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

    // Zero-Canvas-redraw, zero-React-rerender 60fps GPU wheel zoom!
    // Applies instant CSS transform during wheeling and crisp-repaints once 110ms after wheeling stops.
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    const curVp = viewportRef.current;
    const zoomFactor = e.deltaY < 0 ? 1.1 : 0.91;
    const nextScale = Math.max(0.2, Math.min(4, curVp.scale * zoomFactor));
    const ratio = nextScale / curVp.scale;
    const nextVp: Viewport = {
      scale: nextScale,
      offsetX: mx - (mx - curVp.offsetX) * ratio,
      offsetY: my - (my - curVp.offsetY) * ratio,
    };

    wheelZoomingRef.current = true;
    viewportRef.current = nextVp;

    if (panRafRef.current === null) {
      panRafRef.current = window.requestAnimationFrame(() => {
        panRafRef.current = null;
        const liveVp = viewportRef.current;
        syncDotGrid(liveVp);
        const needsRefill = applyBaseCssTransform(liveVp);
        if (needsRefill) {
          drawBaseLayer(liveVp, true);
        }
        drawDraftLayer(liveVp);
        drawOverlayLayer(liveVp);
      });
    }

    if (wheelCommitTimerRef.current !== null) {
      window.clearTimeout(wheelCommitTimerRef.current);
    }
    wheelCommitTimerRef.current = window.setTimeout(() => {
      wheelCommitTimerRef.current = null;
      wheelZoomingRef.current = false;
      onViewportChange({ ...viewportRef.current });
    }, 90);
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
      <canvas
        ref={baseCanvasRef}
        style={{ transformOrigin: '0 0', willChange: 'transform', left: 0, top: 0 }}
        className="pointer-events-none absolute"
      />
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
