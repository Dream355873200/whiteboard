import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Circle,
  Download,
  Eraser,
  Hand,
  Highlighter,
  Layers,
  Minus,
  MousePointer2,
  Paintbrush,
  PenTool,
  Pencil,
  Plus,
  Redo2,
  Share2,
  Square,
  Trash2,
  Type,
  Undo2,
  Droplets,
  Leaf,
} from 'lucide-react';
import { WhiteboardSyncClient, type FaultConfig, type SyncClientSnapshot } from './network/wsClient';
import {
  WhiteboardCanvas,
  type EraserMode,
  type StylusTelemetry,
  type ToolType,
  type UndoEntry,
} from './components/WhiteboardCanvas';
import { DebugDrawer } from './components/DebugDrawer';
import { RoomModal } from './components/RoomModal';
import { LockedRoomPrompt } from './components/LockedRoomPrompt';
import { ColorPickerPopover } from './components/ColorPickerPopover';
import { exportBoardToPNG, type Viewport } from './engine/renderer';
import type { BrushPreset, ObjectPatch, PencilGrade, WillowStyle } from './protocol/types';

const PALETTE = [
  '#0f172a',
  '#334155',
  '#2563eb',
  '#0891b2',
  '#059669',
  '#d97706',
  '#e11d48',
  '#7c3aed',
];

const FILL_PALETTE = [
  'transparent',
  '#ffffff',
  '#eff6ff',
  '#ecfeff',
  '#ecfdf5',
  '#fffbeb',
  '#fff1f2',
  '#f5f3ff',
];

const USER_COLORS = ['#2563eb', '#059669', '#d97706', '#e11d48', '#7c3aed', '#0891b2'];

const BRUSH_PRESETS: Array<{ id: BrushPreset; label: string; icon: React.ReactNode }> = [
  { id: 'pen', label: '钢笔', icon: <PenTool className="h-3.5 w-3.5" /> },
  { id: 'pencil', label: '铅笔', icon: <Pencil className="h-3.5 w-3.5" /> },
  { id: 'willow', label: '柳叶笔', icon: <Leaf className="h-3.5 w-3.5" /> },
  { id: 'highlighter', label: '荧光笔', icon: <Highlighter className="h-3.5 w-3.5" /> },
  { id: 'watercolor', label: '水彩', icon: <Droplets className="h-3.5 w-3.5" /> },
];

const PENCIL_GRADES: PencilGrade[] = ['2H', 'HB', '2B', '4B', '6B'];

function getInitialRoomId(): string {
  const params = new URLSearchParams(window.location.search);
  // No ?room= param → no room yet; the room picker (search / create) opens instead.
  return params.get('room') || '';
}

function getOrCreateClientIdentity() {
  const savedId = sessionStorage.getItem('wb_client_id') || `cli-${Math.random().toString(36).slice(2, 10)}`;
  sessionStorage.setItem('wb_client_id', savedId);
  const savedName = localStorage.getItem('wb_user_name') || `协作者 ${savedId.slice(-4).toUpperCase()}`;
  const savedColor =
    sessionStorage.getItem('wb_user_color') || USER_COLORS[Math.floor(Math.random() * USER_COLORS.length)];
  sessionStorage.setItem('wb_user_color', savedColor);
  return { clientId: savedId, userName: savedName, color: savedColor };
}

interface ToastItem {
  id: string;
  msg: string;
  level: 'info' | 'warn' | 'error';
}

/** Per-room password cache for the current browser session (locked rooms re-send it on reconnect). */
const roomPwdKey = (roomId: string) => `wb_room_pwd_${roomId}`;

export default function App() {
  const identity = useMemo(() => getOrCreateClientIdentity(), []);
  const [userName, setUserName] = useState(identity.userName);
  const [roomId, setRoomId] = useState(getInitialRoomId);

  const clientRef = useRef<WhiteboardSyncClient | null>(null);
  if (!clientRef.current) {
    clientRef.current = new WhiteboardSyncClient(identity.clientId, identity.userName, identity.color);
  }
  const client = clientRef.current;

  const [snapshot, setSnapshot] = useState<SyncClientSnapshot>(() => client.getSnapshot());
  const [tool, setTool] = useState<ToolType>('stroke');
  const [eraserMode, setEraserMode] = useState<EraserMode>('partial');
  const [eraserSize, setEraserSize] = useState(14);
  const [brushPreset, setBrushPreset] = useState<BrushPreset>('pen');
  const [pencilGrade, setPencilGrade] = useState<PencilGrade>('2B');
  const [willowStyle, setWillowStyle] = useState<WillowStyle>('solid');
  const [strokeColor, setStrokeColor] = useState('#0f172a');
  const [fillColor, setFillColor] = useState('transparent');
  const [strokeWidth, setStrokeWidth] = useState(3);
  const [opacity, setOpacity] = useState(1);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [viewport, setViewport] = useState<Viewport>({ offsetX: 0, offsetY: 0, scale: 1 });

  const [debugOpen, setDebugOpen] = useState(false);
  // Fresh visits without ?room= start on the room picker (search / create) instead of a default room.
  const [roomModalOpen, setRoomModalOpen] = useState(() => !getInitialRoomId());
  const [lockedPrompt, setLockedPrompt] = useState<{ roomId: string } | null>(null);
  const [fault, setFault] = useState<FaultConfig>({ ...client.fault });
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [telemetry, setTelemetry] = useState<StylusTelemetry>({
    pointerType: 'mouse',
    pressure: 0.5,
    tiltX: 0,
    tiltY: 0,
    buttons: 0,
    lastRawPoints: 0,
    lastCompressedPoints: 0,
  });

  const [undoStack, setUndoStack] = useState<UndoEntry[]>([]);
  const [redoStack, setRedoStack] = useState<UndoEntry[]>([]);

  const pushToast = useCallback((msg: string, level: 'info' | 'warn' | 'error' = 'info') => {
    const id = `${Date.now()}-${Math.random()}`;
    setToasts((prev) => [...prev.slice(-2), { id, msg, level }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 3200);
  }, []);

  useEffect(() => {
    const unsubSnap = client.subscribe(setSnapshot);
    const unsubToast = client.onToast(pushToast);
    const unsubWrongPwd = client.onWrongPassword((wrongRoomId) => {
      if (wrongRoomId === roomId) setLockedPrompt({ roomId });
    });
    if (roomId) {
      const storedPwd = sessionStorage.getItem(roomPwdKey(roomId));
      if (storedPwd !== null) client.roomPassword = storedPwd;
      client.connect(roomId, true);
    }
    return () => {
      unsubSnap();
      unsubToast();
      unsubWrongPwd();
    };
  }, [client, roomId, pushToast]);

  const handleSwitchRoom = useCallback((nextRoomId: string, password?: string) => {
    if (password !== undefined) {
      sessionStorage.setItem(roomPwdKey(nextRoomId), password);
    }
    setLockedPrompt(null);
    setRoomId(nextRoomId);
    setSelectedId(null);
    setUndoStack([]);
    setRedoStack([]);
    const url = new URL(window.location.href);
    url.searchParams.set('room', nextRoomId);
    window.history.replaceState({}, '', url.toString());
  }, []);

  const handleLockedRoomSubmit = useCallback(
    async (password: string) => {
      const res = await fetch(`/api/rooms/${encodeURIComponent(roomId)}/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
      });
      if (!res.ok) return false;
      sessionStorage.setItem(roomPwdKey(roomId), password);
      client.roomPassword = password;
      client.connect(roomId, true);
      setLockedPrompt(null);
      return true;
    },
    [client, roomId]
  );

  const handleChangeUserName = useCallback(
    (name: string) => {
      setUserName(name);
      localStorage.setItem('wb_user_name', name);
      client.userName = name;
      client.connect(roomId, false);
      pushToast(`昵称已更新为「${name}」`, 'info');
    },
    [client, roomId, pushToast]
  );

  const handleRecordUndo = useCallback((entry: UndoEntry) => {
    setUndoStack((prev) => [...prev.slice(-49), entry]);
    setRedoStack([]);
  }, []);

  // Local Undo -> emit inverse operation(s) through total-order sync protocol
  const handleUndo = useCallback(() => {
    if (undoStack.length === 0) return;
    const entry = undoStack[undoStack.length - 1];
    const state = client.engine.renderState;
    const obj = state.objects[entry.objectId];

    let ok = false;
    if (entry.kind === 'BATCH' && entry.steps && entry.steps.length > 0) {
      // Reverse compound steps atomically (e.g. delete newly created fragments, restore/revert original strokes)
      for (let i = entry.steps.length - 1; i >= 0; i--) {
        const step = entry.steps[i];
        const cur = client.engine.renderState.objects[step.objectId];
        if (!cur) continue;
        if (step.kind === 'CREATE' && !cur.deleted) {
          if (client.submitOperation({ opType: 'DELETE', objectId: cur.id, baseVersion: cur.version })) ok = true;
        } else if (step.kind === 'DELETE' && cur.deleted) {
          if (client.submitOperation({ opType: 'RESTORE', objectId: cur.id, baseVersion: cur.version })) ok = true;
        } else if (step.kind === 'UPDATE' && !cur.deleted && step.beforePatch) {
          if (
            client.submitOperation({
              opType: 'UPDATE',
              objectId: cur.id,
              baseVersion: cur.version,
              patch: step.beforePatch,
            })
          ) {
            ok = true;
          }
        }
      }
    } else if (entry.kind === 'CREATE' && obj && !obj.deleted) {
      ok = Boolean(client.submitOperation({ opType: 'DELETE', objectId: entry.objectId, baseVersion: obj.version }));
    } else if (entry.kind === 'DELETE' && obj && obj.deleted) {
      ok = Boolean(client.submitOperation({ opType: 'RESTORE', objectId: entry.objectId, baseVersion: obj.version }));
    } else if (entry.kind === 'UPDATE' && obj && !obj.deleted && entry.beforePatch) {
      ok = Boolean(
        client.submitOperation({
          opType: 'UPDATE',
          objectId: entry.objectId,
          baseVersion: obj.version,
          patch: entry.beforePatch,
        })
      );
    } else {
      pushToast('该对象状态已变更，无法撤销', 'warn');
    }

    setUndoStack((prev) => prev.slice(0, -1));
    if (ok) {
      setRedoStack((prev) => [...prev, entry]);
    }
  }, [undoStack, client, pushToast]);

  const handleRedo = useCallback(() => {
    if (redoStack.length === 0) return;
    const entry = redoStack[redoStack.length - 1];
    const obj = client.engine.renderState.objects[entry.objectId];

    let ok = false;
    if (entry.kind === 'BATCH' && entry.steps && entry.steps.length > 0) {
      for (const step of entry.steps) {
        const cur = client.engine.renderState.objects[step.objectId];
        if (!cur) continue;
        if (step.kind === 'DELETE' && !cur.deleted) {
          if (client.submitOperation({ opType: 'DELETE', objectId: cur.id, baseVersion: cur.version })) ok = true;
        } else if (step.kind === 'CREATE' && cur.deleted) {
          if (client.submitOperation({ opType: 'RESTORE', objectId: cur.id, baseVersion: cur.version })) ok = true;
        } else if (step.kind === 'UPDATE' && !cur.deleted && step.afterPatch) {
          if (
            client.submitOperation({
              opType: 'UPDATE',
              objectId: cur.id,
              baseVersion: cur.version,
              patch: step.afterPatch,
            })
          ) {
            ok = true;
          }
        }
      }
    } else if (entry.kind === 'CREATE' && obj && obj.deleted) {
      ok = Boolean(client.submitOperation({ opType: 'RESTORE', objectId: entry.objectId, baseVersion: obj.version }));
    } else if (entry.kind === 'DELETE' && obj && !obj.deleted) {
      ok = Boolean(client.submitOperation({ opType: 'DELETE', objectId: entry.objectId, baseVersion: obj.version }));
    } else if (entry.kind === 'UPDATE' && obj && !obj.deleted && entry.afterPatch) {
      ok = Boolean(
        client.submitOperation({
          opType: 'UPDATE',
          objectId: entry.objectId,
          baseVersion: obj.version,
          patch: entry.afterPatch,
        })
      );
    }

    setRedoStack((prev) => prev.slice(0, -1));
    if (ok) {
      setUndoStack((prev) => [...prev, entry]);
    }
  }, [redoStack, client]);

  const handleDeleteSelected = useCallback(() => {
    if (!selectedId) return;
    const obj = snapshot.renderState.objects[selectedId];
    if (!obj || obj.deleted) return;
    if (client.submitOperation({ opType: 'DELETE', objectId: obj.id, baseVersion: obj.version })) {
      handleRecordUndo({ kind: 'DELETE', objectId: obj.id });
      setSelectedId(null);
      client.sendSelection([]);
    }
  }, [selectedId, snapshot.renderState, client, handleRecordUndo]);

  const applyStyleToSelected = useCallback(
    (patch: ObjectPatch) => {
      if (!selectedId) return;
      const obj = snapshot.renderState.objects[selectedId];
      if (!obj || obj.deleted) return;
      const beforePatch: ObjectPatch = {};
      if (patch.strokeColor !== undefined) beforePatch.strokeColor = obj.strokeColor;
      if (patch.fillColor !== undefined) beforePatch.fillColor = obj.fillColor;
      if (patch.strokeWidth !== undefined) beforePatch.strokeWidth = obj.strokeWidth;
      if (patch.opacity !== undefined) beforePatch.opacity = obj.opacity;
      if (patch.brush !== undefined) beforePatch.brush = obj.brush;

      if (client.submitOperation({ opType: 'UPDATE', objectId: obj.id, baseVersion: obj.version, patch })) {
        handleRecordUndo({ kind: 'UPDATE', objectId: obj.id, beforePatch, afterPatch: patch });
      }
    },
    [selectedId, snapshot.renderState, client, handleRecordUndo]
  );

  // Keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) handleRedo();
        else handleUndo();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        handleRedo();
        return;
      }
      if (e.key === 'Delete' || e.key === 'Backspace') {
        handleDeleteSelected();
        return;
      }

      // Tablet ExpressKeys / dial standard shortcuts ([ / ] resize brush or eraser, +/- zoom)
      if (e.key === '[') {
        e.preventDefault();
        if (tool === 'eraser') setEraserSize((s) => Math.max(4, s - 3));
        else setStrokeWidth((w) => Math.max(1, w - 1));
        return;
      }
      if (e.key === ']') {
        e.preventDefault();
        if (tool === 'eraser') setEraserSize((s) => Math.min(48, s + 3));
        else setStrokeWidth((w) => Math.min(20, w + 1));
        return;
      }
      if ((e.ctrlKey || e.metaKey) && (e.key === '=' || e.key === '+')) {
        e.preventDefault();
        setViewport((v) => ({ ...v, scale: Math.min(4, +(v.scale * 1.15).toFixed(2)) }));
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key === '-') {
        e.preventDefault();
        setViewport((v) => ({ ...v, scale: Math.max(0.2, +(v.scale * 0.85).toFixed(2)) }));
        return;
      }

      switch (e.key.toLowerCase()) {
        case 'v':
          setTool('select');
          break;
        case 'h':
          setTool('pan');
          break;
        case 'p':
        case 'b':
          setTool('stroke');
          break;
        case 'r':
          setTool('rect');
          break;
        case 'o':
          setTool('ellipse');
          break;
        case 'l':
          setTool('line');
          break;
        case 't':
          setTool('text');
          break;
        case 'e':
          setTool('eraser');
          break;
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleUndo, handleRedo, handleDeleteSelected, tool]);

  const handleExportPNG = () => {
    const url = exportBoardToPNG(snapshot.renderState);
    const a = document.createElement('a');
    a.href = url;
    a.download = `syncboard-${roomId}-seq${snapshot.lastServerSeq}.png`;
    a.click();
    pushToast('已导出当前画布为高清 PNG', 'info');
  };

  const handleShareLink = async () => {
    try {
      await navigator.clipboard.writeText(window.location.href);
      pushToast('房间协作链接已复制，可在新标签页打开体验多人协同', 'info');
    } catch {
      pushToast('复制失败，请直接复制浏览器地址栏链接', 'warn');
    }
  };

  const handleUpdateFault = (patch: Partial<FaultConfig>) => {
    client.updateFaultConfig(patch);
    setFault({ ...client.fault });
  };

  const handleForceSnapshot = async () => {
    const res = await fetch(`/api/rooms/${encodeURIComponent(roomId)}/snapshot`, { method: 'POST' });
    if (res.ok) {
      const data = (await res.json()) as { snapshotSeq: number };
      pushToast(`已持久化画布快照至 MySQL (seq #${data.snapshotSeq})`, 'info');
    } else {
      pushToast('触发快照失败', 'error');
    }
  };

  const selectedObj = selectedId ? snapshot.renderState.objects[selectedId] : null;
  const activeSelected = selectedObj && !selectedObj.deleted ? selectedObj : null;

  const statusMeta = {
    connected: { dot: 'bg-emerald-500', label: '已同步' },
    syncing: { dot: 'bg-blue-500 animate-pulse', label: '同步中' },
    connecting: { dot: 'bg-amber-500 animate-pulse', label: '连接中' },
    disconnected: { dot: 'bg-rose-500', label: '未连接' },
    simulated_offline: { dot: 'bg-rose-500', label: '模拟断网' },
  }[snapshot.status];

  const tools: Array<{ id: ToolType; label: string; shortcut: string; icon: React.ReactNode }> = [
    { id: 'select', label: '选择', shortcut: 'V', icon: <MousePointer2 className="h-4 w-4" /> },
    { id: 'pan', label: '平移', shortcut: 'H', icon: <Hand className="h-4 w-4" /> },
    { id: 'stroke', label: '画笔', shortcut: 'B / P', icon: <Paintbrush className="h-4 w-4" /> },
    { id: 'rect', label: '矩形', shortcut: 'R', icon: <Square className="h-4 w-4" /> },
    { id: 'ellipse', label: '椭圆', shortcut: 'O', icon: <Circle className="h-4 w-4" /> },
    { id: 'line', label: '直线', shortcut: 'L', icon: <Minus className="h-4 w-4 -rotate-45" /> },
    { id: 'text', label: '文本', shortcut: 'T', icon: <Type className="h-4 w-4" /> },
    { id: 'eraser', label: '橡皮擦', shortcut: 'E', icon: <Eraser className="h-4 w-4" /> },
  ];

  const showStyleBar =
    tool === 'stroke' ||
    tool === 'eraser' ||
    tool === 'rect' ||
    tool === 'ellipse' ||
    tool === 'line' ||
    tool === 'text' ||
    Boolean(activeSelected);

  const activeBrushVariant =
    brushPreset === 'pencil' ? pencilGrade : brushPreset === 'willow' ? willowStyle : undefined;

  return (
    <div className="relative h-screen w-screen overflow-hidden select-none">
      {/* Main 3-Layer Collaborative Canvas */}
      <WhiteboardCanvas
        client={client}
        snapshot={snapshot}
        tool={tool}
        eraserMode={eraserMode}
        eraserSize={eraserSize}
        brushPreset={brushPreset}
        brushVariant={activeBrushVariant}
        strokeColor={strokeColor}
        fillColor={fillColor}
        strokeWidth={strokeWidth}
        opacity={opacity}
        selectedId={selectedId}
        viewport={viewport}
        onViewportChange={setViewport}
        onSelectObject={setSelectedId}
        onRecordUndo={handleRecordUndo}
        onTelemetry={setTelemetry}
      />

      {/* Top-Left: Brand & Room Switcher */}
      <div className="fixed left-4 top-4 z-20 flex items-center gap-2">
        <button
          onClick={() => setRoomModalOpen(true)}
          className="glass-panel flex items-center gap-2.5 rounded-2xl px-3.5 py-2 transition hover:bg-white"
          title="切换或新建房间"
        >
          <div className="flex h-7 w-7 items-center justify-center rounded-xl bg-slate-900 text-white">
            <Layers className="h-3.5 w-3.5" />
          </div>
          <div className="text-left">
            <div className="max-w-[160px] truncate text-xs font-semibold text-slate-900">
              {snapshot.roomName || roomId || '未加入房间'}
            </div>
            <div className="flex items-center gap-1.5 text-[10px] text-slate-400">
              <span className={`h-1.5 w-1.5 rounded-full ${statusMeta.dot}`} />
              <span>{statusMeta.label}</span>
              <span className="font-mono">· #{snapshot.lastServerSeq}</span>
            </div>
          </div>
        </button>

        {/* Undo / Redo */}
        <div className="glass-panel flex items-center gap-0.5 rounded-2xl p-1">
          <button
            onClick={handleUndo}
            disabled={undoStack.length === 0}
            className="rounded-xl p-2 text-slate-600 transition hover:bg-slate-100 disabled:opacity-35"
            title="撤销 (Ctrl+Z)"
          >
            <Undo2 className="h-4 w-4" />
          </button>
          <button
            onClick={handleRedo}
            disabled={redoStack.length === 0}
            className="rounded-xl p-2 text-slate-600 transition hover:bg-slate-100 disabled:opacity-35"
            title="重做 (Ctrl+Shift+Z)"
          >
            <Redo2 className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Top-Center: Floating Minimalist Tool Dock */}
      <div className="fixed left-1/2 top-4 z-20 flex -translate-x-1/2 flex-col items-center gap-2">
        <div className="glass-panel flex items-center gap-1 rounded-2xl p-1.5">
          {tools.map((t) => {
            const isActive = tool === t.id;
            return (
              <button
                key={t.id}
                onClick={() => setTool(t.id)}
                title={`${t.label} (${t.shortcut})`}
                className={`relative flex h-9 w-9 items-center justify-center rounded-xl transition ${
                  isActive
                    ? 'bg-slate-900 text-white shadow-sm'
                    : 'text-slate-600 hover:bg-slate-100/90 hover:text-slate-900'
                }`}
              >
                {t.icon}
              </button>
            );
          })}
        </div>

        {/* Contextual Secondary Bar: Eraser options OR Brush presets / Color / Width / Opacity */}
        {showStyleBar && tool === 'eraser' && !activeSelected && (
          <div className="glass-panel flex items-center gap-3 rounded-2xl px-3.5 py-2 text-xs">
            <div className="flex items-center gap-1">
              <button
                onClick={() => setEraserMode('partial')}
                className={`rounded-lg px-2.5 py-1 text-[11px] font-medium transition ${
                  eraserMode === 'partial'
                    ? 'bg-slate-900 text-white'
                    : 'text-slate-600 hover:bg-slate-100'
                }`}
              >
                局部擦除
              </button>
              <button
                onClick={() => setEraserMode('lasso')}
                className={`rounded-lg px-2.5 py-1 text-[11px] font-medium transition ${
                  eraserMode === 'lasso'
                    ? 'bg-rose-500 text-white'
                    : 'text-slate-600 hover:bg-slate-100'
                }`}
                title="柳叶套索擦除：自动闭合起点与笔尖，圈选区域内一键挖空"
              >
                柳叶套索擦除
              </button>
              <button
                onClick={() => setEraserMode('object')}
                className={`rounded-lg px-2.5 py-1 text-[11px] font-medium transition ${
                  eraserMode === 'object'
                    ? 'bg-rose-700 text-white'
                    : 'text-slate-600 hover:bg-slate-100'
                }`}
              >
                整段擦除
              </button>
            </div>
            <div className="h-4 w-px bg-slate-200" />
            <div className="flex items-center gap-1.5">
              <span className="text-[11px] text-slate-400">橡皮半径</span>
              <input
                type="range"
                min={4}
                max={48}
                value={eraserSize}
                onChange={(e) => setEraserSize(Number(e.target.value))}
                className="w-20 accent-slate-900"
              />
              <span className="w-6 font-mono text-[11px] text-slate-600">{eraserSize}px</span>
            </div>
          </div>
        )}

        {showStyleBar && (tool !== 'eraser' || Boolean(activeSelected)) && (
          <div className="glass-panel flex flex-wrap items-center justify-center gap-3 rounded-2xl px-3.5 py-2 text-xs">
            {/* Brush Presets when stroke tool or stroke selected */}
            {(tool === 'stroke' || activeSelected?.type === 'stroke') && (
              <>
                <div className="flex items-center gap-1">
                  {BRUSH_PRESETS.map((b) => {
                    const activePreset = activeSelected?.brush?.preset ?? brushPreset;
                    const isActive = activePreset === b.id;
                    return (
                      <button
                        key={b.id}
                        onClick={() => {
                          setBrushPreset(b.id);
                          const nextVariant =
                            b.id === 'pencil' ? pencilGrade : b.id === 'willow' ? willowStyle : undefined;
                          if (b.id === 'highlighter') setStrokeWidth(8);
                          else if (b.id === 'watercolor') setStrokeWidth(10);
                          else if (b.id === 'willow') setStrokeWidth(willowStyle === 'hollow' ? 3 : 6);
                          else if (b.id === 'pencil') setStrokeWidth(3);
                          else setStrokeWidth(3);
                          if (activeSelected?.type === 'stroke') {
                            applyStyleToSelected({
                              brush: {
                                preset: b.id,
                                seed: activeSelected.brush?.seed ?? 1,
                                variant: nextVariant,
                              },
                            });
                          }
                        }}
                        className={`inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium transition ${
                          isActive
                            ? 'bg-blue-50 text-blue-700 ring-1 ring-blue-200'
                            : 'text-slate-600 hover:bg-slate-100'
                        }`}
                      >
                        {b.icon}
                        <span>{b.label}</span>
                      </button>
                    );
                  })}
                </div>

                {/* Inline sub-options inside Pencil (2H / HB / 2B / 4B / 6B) */}
                {(activeSelected?.brush?.preset ?? (tool === 'stroke' ? brushPreset : null)) === 'pencil' && (
                  <>
                    <div className="h-4 w-px bg-slate-200" />
                    <div className="flex items-center gap-0.5 rounded-lg bg-slate-100/90 p-0.5">
                      {PENCIL_GRADES.map((g) => {
                        const curGrade = (activeSelected?.brush?.variant as PencilGrade) || pencilGrade;
                        const active = curGrade === g;
                        return (
                          <button
                            key={g}
                            onClick={() => {
                              setPencilGrade(g);
                              if (activeSelected?.type === 'stroke') {
                                applyStyleToSelected({
                                  brush: {
                                    preset: 'pencil',
                                    seed: activeSelected.brush?.seed ?? 1,
                                    variant: g,
                                  },
                                });
                              }
                            }}
                            className={`rounded-md px-1.5 py-0.5 font-mono text-[10px] font-semibold transition ${
                              active
                                ? 'bg-slate-900 text-white shadow-xs'
                                : 'text-slate-500 hover:text-slate-800'
                            }`}
                            title={`铅笔浓淡 ${g}`}
                          >
                            {g}
                          </button>
                        );
                      })}
                    </div>
                  </>
                )}

                {/* Inline sub-options inside Willow (实心 / 空心) */}
                {(activeSelected?.brush?.preset ?? (tool === 'stroke' ? brushPreset : null)) === 'willow' && (
                  <>
                    <div className="h-4 w-px bg-slate-200" />
                    <div className="flex items-center gap-0.5 rounded-lg bg-slate-100/90 p-0.5">
                      {(
                        [
                          { id: 'solid', label: '实心' },
                          { id: 'hollow', label: '空心' },
                        ] as const
                      ).map((opt) => {
                        const curStyle = (activeSelected?.brush?.variant as WillowStyle) || willowStyle;
                        const active = curStyle === opt.id;
                        return (
                          <button
                            key={opt.id}
                            onClick={() => {
                              setWillowStyle(opt.id);
                              if (opt.id === 'hollow' && strokeWidth > 8) setStrokeWidth(3);
                              if (activeSelected?.type === 'stroke') {
                                applyStyleToSelected({
                                  brush: {
                                    preset: 'willow',
                                    seed: activeSelected.brush?.seed ?? 1,
                                    variant: opt.id,
                                  },
                                });
                              }
                            }}
                            className={`rounded-md px-2 py-0.5 text-[11px] font-medium transition ${
                              active
                                ? 'bg-slate-900 text-white shadow-xs'
                                : 'text-slate-500 hover:text-slate-800'
                            }`}
                          >
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>
                  </>
                )}

                <div className="h-4 w-px bg-slate-200" />
              </>
            )}

            {/* Stroke Color */}
            <div className="flex items-center gap-1.5">
              {PALETTE.map((c) => {
                const cur = activeSelected?.strokeColor ?? strokeColor;
                return (
                  <button
                    key={c}
                    onClick={() => {
                      setStrokeColor(c);
                      if (activeSelected) applyStyleToSelected({ strokeColor: c });
                    }}
                    style={{ backgroundColor: c }}
                    className={`h-4 w-4 rounded-full transition hover:scale-110 ${
                      cur.toLowerCase() === c ? 'ring-2 ring-blue-500 ring-offset-2' : 'ring-1 ring-black/10'
                    }`}
                    title={`颜色 ${c}`}
                  />
                );
              })}
              <ColorPickerPopover
                value={activeSelected?.strokeColor ?? strokeColor}
                label="自由取色板（画笔 / 描边）"
                shape="circle"
                onChange={(hex) => {
                  setStrokeColor(hex);
                  if (activeSelected) applyStyleToSelected({ strokeColor: hex });
                }}
              />
            </div>

            {/* Fill Color for shapes */}
            {(tool === 'rect' ||
              tool === 'ellipse' ||
              activeSelected?.type === 'rect' ||
              activeSelected?.type === 'ellipse') && (
              <>
                <div className="h-4 w-px bg-slate-200" />
                <div className="flex items-center gap-1">
                  <span className="mr-0.5 text-[11px] text-slate-400">填充</span>
                  {FILL_PALETTE.map((c) => {
                    const cur = activeSelected?.fillColor ?? fillColor;
                    return (
                      <button
                        key={c}
                        onClick={() => {
                          setFillColor(c);
                          if (activeSelected) applyStyleToSelected({ fillColor: c });
                        }}
                        style={{ backgroundColor: c === 'transparent' ? '#ffffff' : c }}
                        className={`relative h-4 w-4 rounded-md border border-slate-300 transition hover:scale-110 ${
                          cur.toLowerCase() === c ? 'ring-2 ring-blue-500 ring-offset-1' : ''
                        }`}
                        title={c === 'transparent' ? '无填充' : c}
                      >
                        {c === 'transparent' && (
                          <span className="absolute inset-0 flex items-center justify-center text-[10px] font-bold text-rose-400">
                            /
                          </span>
                        )}
                      </button>
                    );
                  })}
                  <ColorPickerPopover
                    value={activeSelected?.fillColor ?? fillColor}
                    allowTransparent
                    label="自由取色板（图形填充）"
                    shape="square"
                    onChange={(hex) => {
                      setFillColor(hex);
                      if (activeSelected) applyStyleToSelected({ fillColor: hex });
                    }}
                  />
                </div>
              </>
            )}

            {/* Stroke Width */}
            {tool !== 'text' && activeSelected?.type !== 'text' && (
              <>
                <div className="h-4 w-px bg-slate-200" />
                <div className="flex items-center gap-1.5">
                  <span className="text-[11px] text-slate-400">粗细</span>
                  <input
                    type="range"
                    min={1}
                    max={20}
                    value={activeSelected?.strokeWidth ?? strokeWidth}
                    onChange={(e) => {
                      const val = Number(e.target.value);
                      setStrokeWidth(val);
                      if (activeSelected) applyStyleToSelected({ strokeWidth: val });
                    }}
                    className="w-16 accent-slate-900"
                  />
                  <span className="w-4 font-mono text-[11px] text-slate-600">
                    {activeSelected?.strokeWidth ?? strokeWidth}
                  </span>
                </div>
              </>
            )}

            {/* Opacity */}
            <div className="h-4 w-px bg-slate-200" />
            <div className="flex items-center gap-1.5">
              <span className="text-[11px] text-slate-400">不透明</span>
              <input
                type="range"
                min={0.2}
                max={1}
                step={0.1}
                value={activeSelected?.opacity ?? opacity}
                onChange={(e) => {
                  const val = Number(e.target.value);
                  setOpacity(val);
                  if (activeSelected) applyStyleToSelected({ opacity: val });
                }}
                className="w-14 accent-slate-900"
              />
            </div>

            {activeSelected && (
              <>
                <div className="h-4 w-px bg-slate-200" />
                <button
                  onClick={handleDeleteSelected}
                  className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-rose-600 transition hover:bg-rose-50"
                  title="删除选中对象 (Delete)"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  删除
                </button>
              </>
            )}
          </div>
        )}
      </div>

      {/* Top-Right: Online Members, Share, Export, Protocol Inspector */}
      <div className="fixed right-4 top-4 z-20 flex items-center gap-2">
        {/* Online Collaborators */}
        <div className="glass-panel flex items-center gap-2 rounded-2xl px-3 py-1.5">
          <div className="flex -space-x-2">
            {snapshot.members.slice(0, 5).map((m) => {
              const act = snapshot.remoteActivities[m.clientId];
              const isActive = Boolean(act && act.expiresAt > Date.now());
              return (
                <div
                  key={m.clientId}
                  style={{
                    backgroundColor: m.color,
                    boxShadow: isActive ? `0 0 0 2px #ffffff, 0 0 0 4px ${m.color}` : undefined,
                  }}
                  title={`${m.userName}${m.clientId === identity.clientId ? ' (你)' : isActive && act ? ` · ${act.label}` : ''}`}
                  className="flex h-7 w-7 items-center justify-center rounded-full border-2 border-white text-[11px] font-semibold text-white transition-shadow"
                >
                  {m.userName.slice(0, 1).toUpperCase()}
                </div>
              );
            })}
          </div>
          <span className="text-xs font-medium text-slate-600">{snapshot.members.length} 人在线</span>
        </div>

        {/* Share & Export */}
        <div className="glass-panel flex items-center gap-1 rounded-2xl p-1">
          <button
            onClick={handleShareLink}
            className="rounded-xl p-2 text-slate-600 transition hover:bg-slate-100 hover:text-slate-900"
            title="复制协作房间链接"
          >
            <Share2 className="h-4 w-4" />
          </button>
          <button
            onClick={handleExportPNG}
            className="rounded-xl p-2 text-slate-600 transition hover:bg-slate-100 hover:text-slate-900"
            title="导出为 PNG 图片"
          >
            <Download className="h-4 w-4" />
          </button>
          <button
            onClick={() => setDebugOpen((v) => !v)}
            className={`inline-flex items-center gap-1.5 rounded-xl px-2.5 py-2 text-xs font-medium transition ${
              debugOpen || fault.offline
                ? 'bg-slate-900 text-white'
                : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
            }`}
            title="协议状态与弱网模拟面板"
          >
            <Activity className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">协议观测</span>
            {snapshot.pendingCount > 0 && (
              <span className="rounded-full bg-amber-400 px-1.5 text-[10px] font-bold text-slate-900">
                {snapshot.pendingCount}
              </span>
            )}
          </button>
        </div>
      </div>

      {/* Bottom-Left: Zoom & Canvas Controls */}
      <div className="glass-panel fixed bottom-4 left-4 z-20 flex items-center gap-1 rounded-2xl p-1 text-xs">
        <button
          onClick={() => setViewport((v) => ({ ...v, scale: Math.max(0.2, +(v.scale * 0.85).toFixed(2)) }))}
          className="rounded-xl p-1.5 text-slate-600 transition hover:bg-slate-100"
          title="缩小"
        >
          <Minus className="h-3.5 w-3.5" />
        </button>
        <button
          onClick={() => setViewport({ offsetX: 0, offsetY: 0, scale: 1 })}
          className="min-w-[48px] rounded-xl px-2 py-1 font-mono font-medium text-slate-700 transition hover:bg-slate-100"
          title="重置视口 (100%)"
        >
          {Math.round(viewport.scale * 100)}%
        </button>
        <button
          onClick={() => setViewport((v) => ({ ...v, scale: Math.min(4, +(v.scale * 1.15).toFixed(2)) }))}
          className="rounded-xl p-1.5 text-slate-600 transition hover:bg-slate-100"
          title="放大"
        >
          <Plus className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Bottom-Center: Subtle Status Hint */}
      <div className="pointer-events-none fixed bottom-4 left-1/2 z-10 hidden -translate-x-1/2 items-center gap-2 rounded-full bg-white/75 px-3.5 py-1.5 text-[11px] text-slate-400 backdrop-blur-md ring-1 ring-slate-200/60 md:flex">
        <span>支持鼠标与数位板压感/倾角</span>
        <span>·</span>
        <span>滚轮缩放 / 空格拖动画布</span>
        <span>·</span>
        <span className="font-mono text-slate-500">
          Hash {snapshot.stateHash ? snapshot.stateHash.slice(0, 8) : '--------'}
        </span>
      </div>

      {/* Toast Stack */}
      <div className="pointer-events-none fixed bottom-16 left-1/2 z-40 flex -translate-x-1/2 flex-col items-center gap-2">
        {toasts.map((t) => (
          <div
            key={t.id}
            className={`rounded-full px-4 py-2 text-xs font-medium shadow-lg backdrop-blur-md ${
              t.level === 'error'
                ? 'bg-rose-600/95 text-white'
                : t.level === 'warn'
                ? 'bg-amber-500/95 text-white'
                : 'bg-slate-900/90 text-white'
            }`}
          >
            {t.msg}
          </div>
        ))}
      </div>

      {/* Collapsible Protocol & Fault Simulation Drawer */}
      <DebugDrawer
        open={debugOpen}
        onClose={() => setDebugOpen(false)}
        snapshot={snapshot}
        fault={fault}
        telemetry={telemetry}
        onUpdateFault={handleUpdateFault}
        onForceSnapshot={handleForceSnapshot}
        onManualSync={() => client.requestManualSync()}
        onCopyHash={async () => {
          if (!snapshot.stateHash) return;
          try {
            await navigator.clipboard.writeText(snapshot.stateHash);
            pushToast(`已复制完整 SHA-256: ${snapshot.stateHash.slice(0, 12)}…`, 'info');
          } catch {
            // ignore
          }
        }}
      />

      {/* Room Switcher & Identity Modal */}
      <RoomModal
        open={roomModalOpen}
        currentRoomId={roomId}
        userName={userName}
        onClose={() => {
          // Keep the picker open until a room is chosen on a fresh visit.
          if (roomId) setRoomModalOpen(false);
        }}
        onSelectRoom={handleSwitchRoom}
        onChangeUserName={handleChangeUserName}
      />

      {/* Locked-room password dialog (direct link / reconnect without a cached password) */}
      {lockedPrompt && lockedPrompt.roomId === roomId && (
        <LockedRoomPrompt
          roomId={roomId}
          onSubmit={handleLockedRoomSubmit}
          onDismiss={() => setLockedPrompt(null)}
        />
      )}
    </div>
  );
}
