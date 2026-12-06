import { ClientSyncEngine, canonicalHash } from '../protocol/engine';
import type {
  BoardState,
  CursorMovePayload,
  Envelope,
  EraseDraftPayload,
  JoinAckPayload,
  MemberInfo,
  OpCommitPayload,
  OpRejectPayload,
  Operation,
  SelectionChangePayload,
  StrokeDraftPayload,
  SyncRespPayload,
} from '../protocol/types';

export type ConnectionStatus = 'disconnected' | 'connecting' | 'syncing' | 'connected' | 'simulated_offline';

export interface FaultConfig {
  offline: boolean;
  delayMs: number;
  jitterMs: number;
  duplicateSend: boolean;
}

export interface SyncEventLog {
  id: string;
  ts: number;
  level: 'info' | 'warn' | 'error';
  text: string;
}

export interface RemoteActivity {
  clientId: string;
  userName: string;
  color: string;
  action: 'drawing' | 'erasing' | 'editing' | 'moving';
  label: string;
  expiresAt: number;
}

export interface SyncClientSnapshot {
  status: ConnectionStatus;
  roomId: string;
  roomName: string;
  lastServerSeq: number;
  pendingCount: number;
  reorderBufferCount: number;
  rttMs: number;
  stateHash: string;
  members: MemberInfo[];
  renderState: BoardState;
  remoteCursors: Record<string, CursorMovePayload & { updatedAt: number }>;
  remoteDrafts: Record<string, StrokeDraftPayload & { finishing?: boolean }>;
  remoteEraseDrafts: Record<string, EraseDraftPayload & { finishing?: boolean }>;
  remoteSelections: Record<string, SelectionChangePayload>;
  /** Keyed by objectId — ONLY used for discrete non-stroke edits (shapes/text move/scale/style). */
  recentRemoteHighlights: Record<string, { color: string; userName: string; actionLabel: string; expiresAt: number }>;
  /** Keyed by clientId — lightweight, throttled per-collaborator status pill (no per-stroke clutter). */
  remoteActivities: Record<string, RemoteActivity>;
  logs: SyncEventLog[];
}

export class WhiteboardSyncClient {
  readonly engine = new ClientSyncEngine();
  readonly clientId: string;
  userName: string;
  color: string;
  roomId = '';
  roomName = '';
  /** Room password for locked rooms; re-sent automatically on every (re)connect. */
  roomPassword = '';

  private ws: WebSocket | null = null;
  private status: ConnectionStatus = 'disconnected';
  private clientSeq = 0;
  private rttMs = 0;
  private stateHash = '';
  private members: MemberInfo[] = [];
  private remoteCursors: Record<string, CursorMovePayload & { updatedAt: number }> = {};
  private remoteDrafts: Record<string, StrokeDraftPayload & { finishing?: boolean }> = {};
  private remoteEraseDrafts: Record<string, EraseDraftPayload & { finishing?: boolean }> = {};
  private remoteSelections: Record<string, SelectionChangePayload> = {};
  private recentRemoteHighlights: Record<
    string,
    { color: string; userName: string; actionLabel: string; expiresAt: number }
  > = {};
  private remoteActivities: Record<string, RemoteActivity> = {};
  private logs: SyncEventLog[] = [];

  private reconnectTimer: number | null = null;
  private reconnectAttempt = 0;
  private pingTimer: number | null = null;
  private syncGapTimer: number | null = null;
  private hashTimer: number | null = null;
  private emitRafId: number | null = null;
  private closedManually = false;

  fault: FaultConfig = {
    offline: false,
    delayMs: 0,
    jitterMs: 0,
    duplicateSend: false,
  };

  private listeners = new Set<(snap: SyncClientSnapshot) => void>();
  private toastListeners = new Set<(msg: string, level: 'info' | 'warn' | 'error') => void>();
  private wrongPasswordListeners = new Set<(roomId: string) => void>();

  constructor(clientId: string, userName: string, color: string) {
    this.clientId = clientId;
    this.userName = userName;
    this.color = color;
    void this.refreshHash();
  }

  subscribe(fn: (snap: SyncClientSnapshot) => void): () => void {
    this.listeners.add(fn);
    fn(this.getSnapshot());
    return () => this.listeners.delete(fn);
  }

  onToast(fn: (msg: string, level: 'info' | 'warn' | 'error') => void): () => void {
    this.toastListeners.add(fn);
    return () => this.toastListeners.delete(fn);
  }

  /** Fired when the server rejects a JOIN_ROOM because of a missing/wrong room password. */
  onWrongPassword(fn: (roomId: string) => void): () => void {
    this.wrongPasswordListeners.add(fn);
    return () => this.wrongPasswordListeners.delete(fn);
  }

  private notifyWrongPassword(roomId: string): void {
    for (const fn of this.wrongPasswordListeners) fn(roomId);
  }

  getSnapshot(): SyncClientSnapshot {
    return {
      status: this.status,
      roomId: this.roomId,
      roomName: this.roomName,
      lastServerSeq: this.engine.lastServerSeq,
      pendingCount: this.engine.pendingQueue.length,
      reorderBufferCount: this.engine.reorderBuffer.size,
      rttMs: this.rttMs,
      stateHash: this.stateHash,
      members: this.members,
      renderState: this.engine.renderState,
      remoteCursors: this.remoteCursors,
      remoteDrafts: this.remoteDrafts,
      remoteEraseDrafts: this.remoteEraseDrafts,
      remoteSelections: this.remoteSelections,
      recentRemoteHighlights: this.recentRemoteHighlights,
      remoteActivities: this.remoteActivities,
      logs: this.logs,
    };
  }

  private markRemoteActivity(
    clientId: string,
    action: RemoteActivity['action'],
    label: string,
    ttlMs = 1500
  ): void {
    const author = this.members.find((m) => m.clientId === clientId);
    const expiresAt = Date.now() + ttlMs;
    this.remoteActivities = {
      ...this.remoteActivities,
      [clientId]: {
        clientId,
        userName: author?.userName || '协作者',
        color: author?.color || '#6366f1',
        action,
        label,
        expiresAt,
      },
    };
    window.setTimeout(() => {
      const cur = this.remoteActivities[clientId];
      if (cur && cur.expiresAt <= Date.now()) {
        const next = { ...this.remoteActivities };
        delete next[clientId];
        this.remoteActivities = next;
        this.emit();
      }
    }, ttlMs + 80);
  }

  connect(roomId: string, resetState = true): void {
    this.closedManually = false;
    this.clearTimers();

    if (resetState || this.roomId !== roomId) {
      this.roomId = roomId;
      this.engine.confirmedEngine.restoreFromSnapshot({ objects: {} }, 0);
      this.engine.pendingQueue = [];
      this.engine.reorderBuffer.clear();
      this.engine.recomputeRenderState();
      this.remoteCursors = {};
      this.remoteDrafts = {};
      this.remoteEraseDrafts = {};
      this.remoteSelections = {};
      this.recentRemoteHighlights = {};
      this.remoteActivities = {};
      this.members = [];
    }

    if (this.ws) {
      try {
        this.ws.onclose = null;
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }

    if (this.fault.offline) {
      this.status = 'simulated_offline';
      this.emit();
      return;
    }

    this.status = 'connecting';
    this.emit();

    const wsProtocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${wsProtocol}//${window.location.host}/ws`;
    const socket = new WebSocket(wsUrl);
    this.ws = socket;

    socket.onopen = () => {
      if (this.ws !== socket) return;
      this.reconnectAttempt = 0;
      this.status = 'syncing';
      this.addLog('info', `WebSocket 已连接，请求加入房间 ${this.roomId} (lastSeq=${this.engine.lastServerSeq})`);
      this.sendRaw({
        type: 'JOIN_ROOM',
        roomId: this.roomId,
        reqId: `join-${Date.now()}`,
        payload: {
          clientId: this.clientId,
          userName: this.userName,
          color: this.color,
          password: this.roomPassword || undefined,
          lastServerSeq: this.engine.lastServerSeq,
        },
      });
      this.startPingLoop();
      this.emit();
    };

    socket.onmessage = (ev) => {
      if (this.ws !== socket) return;
      if (this.fault.offline) return;
      try {
        const env = JSON.parse(ev.data as string) as Envelope;
        this.handleEnvelope(env);
      } catch {
        // ignore malformed frame
      }
    };

    socket.onclose = () => {
      if (this.ws !== socket) return;
      this.ws = null;
      this.stopPingLoop();
      if (this.closedManually || this.fault.offline) {
        this.status = this.fault.offline ? 'simulated_offline' : 'disconnected';
        this.emit();
        return;
      }
      this.status = 'disconnected';
      this.addLog('warn', '连接已断开，准备自动重连并补发未确认操作...');
      this.scheduleReconnect();
      this.emit();
    };

    socket.onerror = () => {
      // onclose handles retry cleanly
    };
  }

  disconnect(): void {
    this.closedManually = true;
    this.clearTimers();
    if (this.ws) {
      try {
        this.sendRaw({ type: 'LEAVE_ROOM', roomId: this.roomId, payload: { clientId: this.clientId } });
        this.ws.onclose = null;
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.status = 'disconnected';
    this.emit();
  }

  /** Toggle fault simulation parameters (e.g. simulated offline for defense demonstration). */
  updateFaultConfig(partial: Partial<FaultConfig>): void {
    const wasOffline = this.fault.offline;
    this.fault = { ...this.fault, ...partial };
    if (!wasOffline && this.fault.offline) {
      this.addLog('warn', '已开启模拟断网：本地操作仍可乐观绘制，将暂存至 pendingQueue');
      this.notifyToast('已开启模拟断网：可继续绘制，恢复后将自动重连补发', 'warn');
      this.stopPingLoop();
      if (this.ws) {
        try {
          this.ws.onclose = null;
          this.ws.close();
        } catch {
          // ignore
        }
        this.ws = null;
      }
      this.status = 'simulated_offline';
      this.emit();
    } else if (wasOffline && !this.fault.offline) {
      this.addLog('info', `网络已恢复，携带 lastServerSeq=${this.engine.lastServerSeq} 重连房间`);
      this.notifyToast('网络已恢复，正在重连并同步增量操作...', 'info');
      this.connect(this.roomId, false);
    }
  }

  submitOperation(
    partial: Omit<Operation, 'opId' | 'clientId' | 'clientSeq' | 'serverSeq' | 'timestamp'>,
    options?: { deferEmit?: boolean }
  ): Operation | null {
    this.clientSeq += 1;
    const op: Operation = {
      ...partial,
      opId: `${this.clientId}-${Date.now()}-${this.clientSeq}-${Math.random().toString(36).slice(2, 6)}`,
      clientId: this.clientId,
      clientSeq: this.clientSeq,
      serverSeq: 0,
      timestamp: Date.now(),
    };

    const res = this.engine.enqueueLocal(op);
    if (!res.ok) {
      this.notifyToast(res.reason || '操作无效', 'warn');
      return null;
    }

    this.transmitWithFaults({
      type: 'OP_SUBMIT',
      roomId: this.roomId,
      reqId: op.opId,
      payload: { op },
    });
    if (!options?.deferEmit) {
      this.emit();
    }
    return op;
  }

  /** Flush a single React snapshot notification after a batch of deferred submitOperation calls. */
  flushEmit(): void {
    this.emit();
  }

  sendCursor(x: number, y: number, tool: string): void {
    if (this.status !== 'connected' || this.fault.offline) return;
    this.sendRaw({
      type: 'CURSOR_MOVE',
      roomId: this.roomId,
      payload: { clientId: this.clientId, x, y, tool },
    });
  }

  sendStrokeDraft(draft: Omit<StrokeDraftPayload, 'clientId'>): void {
    if (this.status !== 'connected' || this.fault.offline) return;
    this.sendRaw({
      type: 'STROKE_DRAFT',
      roomId: this.roomId,
      payload: { ...draft, clientId: this.clientId },
    });
  }

  sendEraseDraft(draft: Omit<EraseDraftPayload, 'clientId'>): void {
    if (this.status !== 'connected' || this.fault.offline) return;
    this.sendRaw({
      type: 'ERASE_DRAFT',
      roomId: this.roomId,
      payload: { ...draft, clientId: this.clientId },
    });
  }

  sendSelection(objectIds: string[]): void {
    if (this.status !== 'connected' || this.fault.offline) return;
    this.sendRaw({
      type: 'SELECTION_CHANGE',
      roomId: this.roomId,
      payload: { clientId: this.clientId, objectIds },
    });
  }

  requestManualSync(): void {
    if (this.status !== 'connected') return;
    this.sendRaw({
      type: 'SYNC_REQ',
      roomId: this.roomId,
      reqId: `sync-${Date.now()}`,
      payload: { lastServerSeq: this.engine.lastServerSeq },
    });
  }

  private transmitWithFaults(env: Envelope): void {
    if (this.fault.offline || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return;
    }
    const baseDelay = Math.max(0, this.fault.delayMs);
    const jitter = this.fault.jitterMs > 0 ? Math.round((Math.random() - 0.5) * 2 * this.fault.jitterMs) : 0;
    const delay = Math.max(0, baseDelay + jitter);

    const doSend = () => {
      if (this.fault.offline) return;
      this.sendRaw(env);
      if (this.fault.duplicateSend) {
        window.setTimeout(() => {
          if (!this.fault.offline) {
            this.sendRaw(env);
            this.addLog('warn', `故障注入：已重复投递 op (${env.reqId?.slice(-8)}) 验证幂等性`);
          }
        }, 40);
      }
    };

    if (delay > 0) {
      window.setTimeout(doSend, delay);
    } else {
      doSend();
    }
  }

  private sendRaw(env: Envelope): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(env));
    }
  }

  private handleEnvelope(env: Envelope): void {
    switch (env.type) {
      case 'JOIN_ACK': {
        const ack = env.payload as JoinAckPayload;
        this.roomName = ack.roomName || ack.roomId;
        this.members = ack.members || [];
        const { droppedPending } = this.engine.applySync(ack.syncMode, ack.snapshot, ack.deltaOps || []);
        this.status = 'connected';
        this.addLog(
          'info',
          `同步完成 (${ack.syncMode})：serverSeq=${this.engine.lastServerSeq}, delta=${ack.deltaOps?.length ?? 0}`
        );
        for (const d of droppedPending) {
          this.notifyToast(`离线操作冲突已回滚：${d.reason}`, 'warn');
        }
        // Re-submit any still-pending local ops created while offline (server opId idempotency protects duplicates).
        if (this.engine.pendingQueue.length > 0) {
          this.addLog('info', `重连补发 ${this.engine.pendingQueue.length} 条本地未确认操作`);
          for (const op of this.engine.pendingQueue) {
            this.transmitWithFaults({
              type: 'OP_SUBMIT',
              roomId: this.roomId,
              reqId: op.opId,
              payload: { op },
            });
          }
        }
        void this.refreshHash();
        this.emit();
        break;
      }

      case 'OP_COMMIT': {
        const p = env.payload as OpCommitPayload;
        const r = this.engine.receiveCommit(p.op);
        if (r.needsSync) {
          this.scheduleGapSync();
        } else if (this.syncGapTimer !== null) {
          window.clearTimeout(this.syncGapTimer);
          this.syncGapTimer = null;
        }
        if (p.idempotentAck) {
          this.addLog('info', `收到幂等确认 seq=${p.op.serverSeq} (重复投递未产生重复对象)`);
        } else if (p.conflictResolved && p.conflictNote) {
          this.addLog('warn', p.conflictNote);
          if (p.op.clientId === this.clientId) {
            this.notifyToast('检测到并发修改，已按服务端定序 LWW 收敛', 'info');
          }
        }
        for (const d of r.droppedPending) {
          this.addLog('warn', `本地挂起操作因远端变更失效：${d.reason}`);
          this.notifyToast(`本地操作已回滚：${d.reason}`, 'warn');
        }
        // Smart remote presence & highlight policy:
        // - Freehand strokes & partial-eraser slices update only the collaborator's cursor/status pill
        //   (never spam dashed bounding boxes over every handwritten character or erased fragment).
        // - Discrete object edits (rect/ellipse/line/text, or moving/styling a stroke) show a subtle
        //   short-lived border pulse without covering the canvas in badges.
        if (r.applied && p.op.clientId !== this.clientId && p.op.objectId) {
          const obj = this.engine.renderState.objects[p.op.objectId];
          const author = this.members.find((m) => m.clientId === p.op.clientId);
          const cursorTool = this.remoteCursors[p.op.clientId]?.tool;

          // Seamless draft-to-commit handoff: remove the matching remote stroke draft on the EXACT
          // same frame the committed stroke lands so there is zero blank flash between draft & commit.
          const activeDraft = this.remoteDrafts[p.op.clientId];
          if (activeDraft && activeDraft.draftId === p.op.objectId) {
            const nextDrafts = { ...this.remoteDrafts };
            delete nextDrafts[p.op.clientId];
            this.remoteDrafts = nextDrafts;
          }
          // For multi-stroke partial erase batches, keep remoteEraseDraft pinned until the final opId arrives.
          const activeErase = this.remoteEraseDrafts[p.op.clientId];
          if (activeErase?.finishing && (!activeErase.lastOpId || activeErase.lastOpId === p.op.opId)) {
            const nextErases = { ...this.remoteEraseDrafts };
            delete nextErases[p.op.clientId];
            this.remoteEraseDrafts = nextErases;
          }

          const isEraseCommit =
            p.op.opType === 'DELETE' ||
            cursorTool === 'eraser' ||
            Boolean(activeErase) ||
            (p.op.opType === 'UPDATE' && obj?.type === 'stroke' && Boolean(p.op.patch?.points || p.op.patch?.cutouts));

          if (isEraseCommit) {
            this.markRemoteActivity(p.op.clientId, 'erasing', '擦除中', 1200);
            if (p.op.opType === 'DELETE' && this.recentRemoteHighlights[p.op.objectId]) {
              const nextHl = { ...this.recentRemoteHighlights };
              delete nextHl[p.op.objectId];
              this.recentRemoteHighlights = nextHl;
            }
          } else if (p.op.opType === 'CREATE' && obj?.type === 'stroke') {
            this.markRemoteActivity(p.op.clientId, 'drawing', '书写中', 1200);
          } else {
            const actionLabel = p.op.opType === 'UPDATE' ? '已调整' : p.op.opType === 'RESTORE' ? '已恢复' : '已添加';
            this.markRemoteActivity(
              p.op.clientId,
              p.op.opType === 'UPDATE' ? 'moving' : 'editing',
              p.op.opType === 'UPDATE' ? '调整对象中' : '编辑图形中',
              1400
            );
            this.recentRemoteHighlights = {
              ...this.recentRemoteHighlights,
              [p.op.objectId]: {
                color: author?.color || '#3b82f6',
                userName: author?.userName || '协作者',
                actionLabel,
                expiresAt: Date.now() + 950,
              },
            };
            window.setTimeout(() => {
              const h = this.recentRemoteHighlights[p.op.objectId];
              if (h && h.expiresAt <= Date.now()) {
                const nextHl = { ...this.recentRemoteHighlights };
                delete nextHl[p.op.objectId];
                this.recentRemoteHighlights = nextHl;
                this.emit();
              }
            }, 1000);
          }
        }
        if (r.applied || r.duplicate) {
          void this.refreshHash();
        }
        this.emit();
        break;
      }

      case 'OP_REJECT': {
        const p = env.payload as OpRejectPayload;
        this.engine.receiveReject(p.opId);
        this.addLog('error', `操作被服务端拒绝 (${p.reason}): ${p.message}`);
        this.notifyToast(p.message || `操作被拒绝 (${p.reason})`, 'error');
        this.emit();
        break;
      }

      case 'SYNC_RESP': {
        const p = env.payload as SyncRespPayload;
        const { droppedPending } = this.engine.applySync(p.syncMode, p.snapshot, p.deltaOps || []);
        this.addLog('info', `乱序/缺口补发完成 (${p.syncMode}) → seq=${this.engine.lastServerSeq}`);
        for (const d of droppedPending) {
          this.notifyToast(`冲突回滚：${d.reason}`, 'warn');
        }
        void this.refreshHash();
        this.emit();
        break;
      }

      case 'ROOM_MEMBERS': {
        const p = env.payload as { members: MemberInfo[] };
        this.members = p.members || [];
        const activeIds = new Set(this.members.map((m) => m.clientId));
        this.remoteCursors = Object.fromEntries(
          Object.entries(this.remoteCursors).filter(([cid]) => activeIds.has(cid))
        );
        this.remoteDrafts = Object.fromEntries(
          Object.entries(this.remoteDrafts).filter(([cid]) => activeIds.has(cid))
        );
        this.remoteEraseDrafts = Object.fromEntries(
          Object.entries(this.remoteEraseDrafts).filter(([cid]) => activeIds.has(cid))
        );
        this.remoteSelections = Object.fromEntries(
          Object.entries(this.remoteSelections).filter(([cid]) => activeIds.has(cid))
        );
        this.remoteActivities = Object.fromEntries(
          Object.entries(this.remoteActivities).filter(([cid]) => activeIds.has(cid))
        );
        this.emit();
        break;
      }

      case 'CURSOR_MOVE': {
        const p = env.payload as CursorMovePayload;
        if (p.clientId !== this.clientId) {
          // Immutable reference update so React triggers ONLY the overlay/cursor effect immediately.
          this.remoteCursors = {
            ...this.remoteCursors,
            [p.clientId]: { ...p, updatedAt: Date.now() },
          };
          this.emit();
        }
        break;
      }

      case 'STROKE_DRAFT': {
        const p = env.payload as StrokeDraftPayload;
        if (p.clientId !== this.clientId) {
          if (p.active) {
            this.remoteDrafts = {
              ...this.remoteDrafts,
              [p.clientId]: { ...p, finishing: false },
            };
            this.markRemoteActivity(p.clientId, 'drawing', '书写中', 1200);
          } else {
            // Keep draft visible briefly until matching OP_COMMIT lands (prevents 20ms blink)
            const cur = this.remoteDrafts[p.clientId];
            if (cur && cur.draftId === p.draftId) {
              this.remoteDrafts = {
                ...this.remoteDrafts,
                [p.clientId]: { ...cur, finishing: true },
              };
              const draftId = p.draftId;
              const cid = p.clientId;
              window.setTimeout(() => {
                if (this.remoteDrafts[cid]?.draftId === draftId && this.remoteDrafts[cid]?.finishing) {
                  const next = { ...this.remoteDrafts };
                  delete next[cid];
                  this.remoteDrafts = next;
                  this.emit();
                }
              }, 2500);
            } else if (cur) {
              const next = { ...this.remoteDrafts };
              delete next[p.clientId];
              this.remoteDrafts = next;
            }
          }
          this.emit();
        }
        break;
      }

      case 'ERASE_DRAFT': {
        const p = env.payload as EraseDraftPayload;
        if (p.clientId !== this.clientId) {
          if (p.active) {
            this.remoteEraseDrafts = {
              ...this.remoteEraseDrafts,
              [p.clientId]: { ...p, finishing: false },
            };
            this.markRemoteActivity(p.clientId, 'erasing', '擦除中', 1200);
          } else {
            const cur = this.remoteEraseDrafts[p.clientId];
            if (cur) {
              this.remoteEraseDrafts = {
                ...this.remoteEraseDrafts,
                [p.clientId]: { ...cur, finishing: true, lastOpId: p.lastOpId },
              };
              const cid = p.clientId;
              const lastOpId = p.lastOpId;
              window.setTimeout(() => {
                const live = this.remoteEraseDrafts[cid];
                if (live?.finishing && live.lastOpId === lastOpId) {
                  const next = { ...this.remoteEraseDrafts };
                  delete next[cid];
                  this.remoteEraseDrafts = next;
                  this.emit();
                }
              }, 3000);
            }
          }
          this.emit();
        }
        break;
      }

      case 'SELECTION_CHANGE': {
        const p = env.payload as SelectionChangePayload;
        if (p.clientId !== this.clientId) {
          if (p.objectIds && p.objectIds.length > 0) {
            this.remoteSelections = {
              ...this.remoteSelections,
              [p.clientId]: p,
            };
          } else if (this.remoteSelections[p.clientId]) {
            const next = { ...this.remoteSelections };
            delete next[p.clientId];
            this.remoteSelections = next;
          }
          this.emit();
        }
        break;
      }

      case 'PONG': {
        const p = env.payload as { ts: number };
        if (p?.ts) {
          this.rttMs = Math.max(1, Date.now() - p.ts);
          this.emit();
        }
        break;
      }

      case 'ERROR': {
        const p = env.payload as { code: string; message: string };
        this.addLog('error', `协议错误 [${p.code}]: ${p.message}`);
        if (p.code === 'WRONG_PASSWORD') {
          // Stop auto-reconnect so a locked room does not loop; wait for the user to re-enter.
          this.closedManually = true;
          this.stopPingLoop();
          try {
            this.ws?.close();
          } catch {
            // ignore
          }
          this.ws = null;
          this.status = 'disconnected';
          this.notifyToast('房间密码错误，连接已暂停，请重新输入密码进入', 'error');
          this.notifyWrongPassword(this.roomId);
        } else {
          this.notifyToast(p.message, 'error');
        }
        this.emit();
        break;
      }
    }
  }

  private scheduleGapSync(): void {
    if (this.syncGapTimer !== null) return;
    this.syncGapTimer = window.setTimeout(() => {
      this.syncGapTimer = null;
      if (this.engine.reorderBuffer.size > 0 && this.status === 'connected') {
        this.addLog('warn', `检测到序号跳号，请求 SYNC_REQ(lastSeq=${this.engine.lastServerSeq})`);
        this.requestManualSync();
      }
    }, 250);
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer !== null) return;
    this.reconnectAttempt += 1;
    const backoff = Math.min(5000, 400 * Math.pow(1.6, Math.min(6, this.reconnectAttempt - 1)));
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.closedManually && !this.fault.offline) {
        this.connect(this.roomId, false);
      }
    }, backoff);
  }

  private startPingLoop(): void {
    this.stopPingLoop();
    const sendPing = () => {
      if (this.status === 'connected' && !this.fault.offline) {
        this.sendRaw({ type: 'PING', roomId: this.roomId, payload: { ts: Date.now() } });
      }
    };
    window.setTimeout(sendPing, 500);
    this.pingTimer = window.setInterval(sendPing, 8000);
  }

  private stopPingLoop(): void {
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private clearTimers(): void {
    this.stopPingLoop();
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.syncGapTimer !== null) {
      window.clearTimeout(this.syncGapTimer);
      this.syncGapTimer = null;
    }
    if (this.hashTimer !== null) {
      window.clearTimeout(this.hashTimer);
      this.hashTimer = null;
    }
    if (this.emitRafId !== null) {
      window.cancelAnimationFrame(this.emitRafId);
      this.emitRafId = null;
    }
  }

  /**
   * Debounced Canonical SHA-256 refresh (250ms): avoids serializing & hashing the entire board
   * 30 times in a row when a batch of erase ops commits back-to-back.
   */
  private refreshHash(): void {
    if (this.hashTimer !== null) {
      window.clearTimeout(this.hashTimer);
    }
    this.hashTimer = window.setTimeout(async () => {
      this.hashTimer = null;
      try {
        this.stateHash = await canonicalHash(this.engine.confirmedState);
        this.emit();
      } catch {
        // ignore if crypto unavailable
      }
    }, 250);
  }

  private addLog(level: 'info' | 'warn' | 'error', text: string): void {
    this.logs = [
      { id: `${Date.now()}-${Math.random()}`, ts: Date.now(), level, text },
      ...this.logs.slice(0, 39),
    ];
  }

  private notifyToast(msg: string, level: 'info' | 'warn' | 'error'): void {
    for (const fn of this.toastListeners) {
      fn(msg, level);
    }
  }

  /** Coalesces rapid bursts of WS commits/drafts into at most 1 React re-render per animation frame. */
  private emit(): void {
    if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') {
      const snap = this.getSnapshot();
      for (const fn of this.listeners) fn(snap);
      return;
    }
    if (this.emitRafId !== null) return;
    this.emitRafId = window.requestAnimationFrame(() => {
      this.emitRafId = null;
      const snap = this.getSnapshot();
      for (const fn of this.listeners) {
        fn(snap);
      }
    });
  }
}
