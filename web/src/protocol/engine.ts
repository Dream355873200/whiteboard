import type {
  ApplyResult,
  BoardObject,
  BoardState,
  ObjectPatch,
  ObjectType,
  Operation,
} from './types';

function cloneCutouts(cutouts?: BoardObject['cutouts']): BoardObject['cutouts'] {
  if (!cutouts) return undefined;
  return cutouts.map((c) => ({
    mode: c.mode,
    radius: c.radius,
    points: c.points.map((pt) => [...pt]),
  }));
}

export function cloneObject(o: BoardObject): BoardObject {
  return {
    ...o,
    brush: o.brush ? { ...o.brush } : undefined,
    points: o.points ? o.points.map((pt) => [...pt]) : undefined,
    cutouts: cloneCutouts(o.cutouts),
  };
}

export function cloneState(state?: BoardState | null): BoardState {
  const objects: Record<string, BoardObject> = {};
  if (state?.objects) {
    for (const [k, v] of Object.entries(state.objects)) {
      objects[k] = cloneObject(v);
    }
  }
  return { objects };
}

export function cloneOperation(op: Operation): Operation {
  return {
    ...op,
    object: op.object ? cloneObject(op.object) : undefined,
    patch: op.patch
      ? {
          ...op.patch,
          brush: op.patch.brush ? { ...op.patch.brush } : undefined,
          points: op.patch.points ? op.patch.points.map((p) => [...p]) : undefined,
          cutouts: cloneCutouts(op.patch.cutouts),
        }
      : undefined,
  };
}

function isValidObjectType(t: ObjectType): boolean {
  return t === 'stroke' || t === 'rect' || t === 'ellipse' || t === 'line' || t === 'text';
}

export function applyPatchToObject(obj: BoardObject, patch: ObjectPatch): void {
  if (patch.zIndex !== undefined) obj.zIndex = patch.zIndex;
  if (patch.x !== undefined) obj.x = patch.x;
  if (patch.y !== undefined) obj.y = patch.y;
  if (patch.width !== undefined) obj.width = patch.width;
  if (patch.height !== undefined) obj.height = patch.height;
  if (patch.strokeColor !== undefined) obj.strokeColor = patch.strokeColor;
  if (patch.fillColor !== undefined) obj.fillColor = patch.fillColor;
  if (patch.strokeWidth !== undefined) obj.strokeWidth = patch.strokeWidth;
  if (patch.opacity !== undefined) obj.opacity = patch.opacity;
  if (patch.text !== undefined) obj.text = patch.text;
  if (patch.fontSize !== undefined) obj.fontSize = patch.fontSize;
  if (patch.x2 !== undefined) obj.x2 = patch.x2;
  if (patch.y2 !== undefined) obj.y2 = patch.y2;
  if (patch.brush !== undefined) obj.brush = { ...patch.brush };
  if (patch.points !== undefined) obj.points = patch.points.map((p) => [...p]);
  if (patch.cutouts !== undefined) obj.cutouts = cloneCutouts(patch.cutouts);
}

/**
 * Deterministic single-room state machine matching Go's protocol.RoomEngine.
 */
export class RoomEngine {
  state: BoardState = { objects: {} };
  latestSeq = 0;
  processedOps = new Map<string, Operation>();

  restoreFromSnapshot(state: BoardState | null | undefined, seq: number): void {
    this.state = cloneState(state);
    this.latestSeq = seq;
  }

  replayCommitted(op: Operation): void {
    if (op.serverSeq <= 0) {
      throw new Error('replay operation missing serverSeq');
    }
    if (op.serverSeq <= this.latestSeq) {
      this.processedOps.set(op.opId, cloneOperation(op));
      return;
    }
    const res = this.applyValidated(op, op.serverSeq);
    if (res.status === 'REJECTED') {
      throw new Error(`failed replaying seq=${op.serverSeq} op=${op.opId}: ${res.rejectReason}`);
    }
    this.latestSeq = op.serverSeq;
    if (res.committedOp) {
      this.processedOps.set(op.opId, cloneOperation(res.committedOp));
    }
  }

  processOperation(op: Operation): ApplyResult {
    if (!op.opId || !op.clientId || !op.objectId) {
      return {
        status: 'REJECTED',
        conflictResolved: false,
        rejectReason: 'INVALID_OP',
        message: 'opId, clientId and objectId are required',
      };
    }

    const prev = this.processedOps.get(op.opId);
    if (prev) {
      const curVer = this.state.objects[prev.objectId]?.version ?? 0;
      return {
        status: 'IDEMPOTENT_ACK',
        committedOp: cloneOperation(prev),
        appliedVersion: curVer,
        conflictResolved: false,
      };
    }

    const nextSeq = this.latestSeq + 1;
    const res = this.applyValidated(op, nextSeq);
    if (res.status === 'COMMITTED' && res.committedOp) {
      this.latestSeq = nextSeq;
      this.processedOps.set(op.opId, cloneOperation(res.committedOp));
    }
    return res;
  }

  private applyValidated(op: Operation, seq: number): ApplyResult {
    switch (op.opType) {
      case 'CREATE': {
        if (!op.object) {
          return {
            status: 'REJECTED',
            conflictResolved: false,
            rejectReason: 'INVALID_OP',
            message: 'CREATE requires object payload',
          };
        }
        if (!isValidObjectType(op.object.type)) {
          return {
            status: 'REJECTED',
            conflictResolved: false,
            rejectReason: 'INVALID_OP',
            message: `unsupported object type: ${op.object.type}`,
          };
        }
        const existing = this.state.objects[op.objectId];
        if (existing) {
          return {
            status: 'REJECTED',
            conflictResolved: false,
            rejectReason: 'DUPLICATE_OBJECT',
            currentVersion: existing.version,
            message: 'object already exists',
          };
        }
        const obj = cloneObject(op.object);
        obj.id = op.objectId;
        obj.version = 1;
        obj.deleted = false;
        obj.createdBy = op.clientId;
        obj.updatedBy = op.clientId;
        obj.updatedAtSeq = seq;
        if (!obj.opacity || obj.opacity <= 0) obj.opacity = 1;
        if (obj.type === 'stroke' && !obj.brush) {
          obj.brush = { preset: 'pen', seed: 1 };
        }
        this.state.objects[obj.id] = obj;
        const committed = cloneOperation(op);
        committed.serverSeq = seq;
        committed.object = cloneObject(obj);
        return {
          status: 'COMMITTED',
          committedOp: committed,
          appliedVersion: obj.version,
          conflictResolved: false,
        };
      }

      case 'UPDATE': {
        if (!op.patch) {
          return {
            status: 'REJECTED',
            conflictResolved: false,
            rejectReason: 'INVALID_OP',
            message: 'UPDATE requires patch payload',
          };
        }
        const existing = this.state.objects[op.objectId];
        if (!existing) {
          return {
            status: 'REJECTED',
            conflictResolved: false,
            rejectReason: 'OBJECT_NOT_FOUND',
            message: 'target object does not exist',
          };
        }
        if (existing.deleted) {
          return {
            status: 'REJECTED',
            conflictResolved: false,
            rejectReason: 'OBJECT_DELETED',
            currentVersion: existing.version,
            message: '对象已被其他成员删除，修改已取消',
          };
        }
        const conflict = Boolean(op.baseVersion && op.baseVersion > 0 && op.baseVersion < existing.version);
        const nextObj = cloneObject(existing);
        applyPatchToObject(nextObj, op.patch);
        nextObj.version = existing.version + 1;
        nextObj.updatedBy = op.clientId;
        nextObj.updatedAtSeq = seq;
        this.state.objects[nextObj.id] = nextObj;
        const committed = cloneOperation(op);
        committed.serverSeq = seq;
        return {
          status: 'COMMITTED',
          committedOp: committed,
          appliedVersion: nextObj.version,
          conflictResolved: conflict,
          conflictNote: conflict
            ? `并发修改冲突(baseVersion=${op.baseVersion} < current=${existing.version})，已按服务端定序 LWW 收敛`
            : undefined,
        };
      }

      case 'DELETE': {
        const existing = this.state.objects[op.objectId];
        if (!existing) {
          return {
            status: 'REJECTED',
            conflictResolved: false,
            rejectReason: 'OBJECT_NOT_FOUND',
            message: 'target object does not exist',
          };
        }
        if (existing.deleted) {
          return {
            status: 'REJECTED',
            conflictResolved: false,
            rejectReason: 'ALREADY_DELETED',
            currentVersion: existing.version,
            message: '对象已被删除',
          };
        }
        const nextObj = cloneObject(existing);
        nextObj.deleted = true;
        nextObj.version = existing.version + 1;
        nextObj.updatedBy = op.clientId;
        nextObj.updatedAtSeq = seq;
        this.state.objects[nextObj.id] = nextObj;
        const committed = cloneOperation(op);
        committed.serverSeq = seq;
        return {
          status: 'COMMITTED',
          committedOp: committed,
          appliedVersion: nextObj.version,
          conflictResolved: false,
        };
      }

      case 'RESTORE': {
        const existing = this.state.objects[op.objectId];
        if (!existing) {
          return {
            status: 'REJECTED',
            conflictResolved: false,
            rejectReason: 'OBJECT_NOT_FOUND',
            message: 'target object does not exist',
          };
        }
        if (!existing.deleted) {
          return {
            status: 'REJECTED',
            conflictResolved: false,
            rejectReason: 'NOT_DELETED',
            currentVersion: existing.version,
            message: '对象当前未被删除，无需恢复',
          };
        }
        const nextObj = cloneObject(existing);
        nextObj.deleted = false;
        nextObj.version = existing.version + 1;
        nextObj.updatedBy = op.clientId;
        nextObj.updatedAtSeq = seq;
        this.state.objects[nextObj.id] = nextObj;
        const committed = cloneOperation(op);
        committed.serverSeq = seq;
        return {
          status: 'COMMITTED',
          committedOp: committed,
          appliedVersion: nextObj.version,
          conflictResolved: false,
        };
      }
    }
  }
}

/**
 * Client-side dual-state reconciliation engine:
 * renderState = replay(confirmedState, pendingQueue)
 */
export class ClientSyncEngine {
  confirmedEngine = new RoomEngine();
  pendingQueue: Operation[] = [];
  reorderBuffer = new Map<number, Operation>();
  renderState: BoardState = { objects: {} };

  get lastServerSeq(): number {
    return this.confirmedEngine.latestSeq;
  }

  get confirmedState(): BoardState {
    return this.confirmedEngine.state;
  }

  /**
   * Apply a local operation optimistically in O(1) (without deep-cloning the entire board state).
   * Only copies the touched object and updates renderState with a new shallow container reference.
   */
  enqueueLocal(op: Operation): { ok: boolean; reason?: string } {
    const existing = this.renderState.objects[op.objectId];
    const mini = new RoomEngine();
    mini.latestSeq = this.lastServerSeq;
    if (existing) {
      mini.state.objects[op.objectId] = cloneObject(existing);
    }
    const preview = mini.processOperation(op);
    if (preview.status === 'REJECTED') {
      return { ok: false, reason: preview.message || preview.rejectReason };
    }
    this.pendingQueue.push(cloneOperation(op));
    const nextObj = mini.state.objects[op.objectId];
    if (nextObj) {
      this.renderState = {
        objects: {
          ...this.renderState.objects,
          [op.objectId]: nextObj,
        },
      };
    }
    return { ok: true };
  }

  /** Apply FULL snapshot + deltaOps or DELTA ops from JOIN_ACK / SYNC_RESP. */
  applySync(
    syncMode: 'FULL' | 'DELTA',
    snapshot: { snapshotSeq: number; state: BoardState } | undefined,
    deltaOps: Operation[]
  ): { droppedPending: Array<{ op: Operation; reason: string }> } {
    if (syncMode === 'FULL' && snapshot) {
      this.confirmedEngine.restoreFromSnapshot(snapshot.state, snapshot.snapshotSeq);
    }
    const sorted = [...deltaOps].sort((a, b) => a.serverSeq - b.serverSeq);
    for (const op of sorted) {
      if (op.serverSeq > this.confirmedEngine.latestSeq) {
        this.confirmedEngine.replayCommitted(op);
      }
      this.removePending(op.opId);
    }
    // Drain any buffered out-of-order commits that are now contiguous.
    this.drainReorderBuffer();
    const droppedPending = this.recomputeRenderState();
    return { droppedPending };
  }

  /**
   * Handle an incoming OP_COMMIT.
   * Returns needsSync=true when a sequence gap (out-of-order/loss) is detected.
   */
  receiveCommit(op: Operation): {
    applied: boolean;
    buffered: boolean;
    duplicate: boolean;
    needsSync: boolean;
    droppedPending: Array<{ op: Operation; reason: string }>;
  } {
    if (op.serverSeq <= this.confirmedEngine.latestSeq) {
      // Duplicate or already-confirmed op; still clear from pendingQueue if present.
      const hadPending = this.removePending(op.opId);
      const droppedPending = hadPending ? this.recomputeRenderState() : [];
      return { applied: false, buffered: false, duplicate: true, needsSync: false, droppedPending };
    }

    if (op.serverSeq > this.confirmedEngine.latestSeq + 1) {
      this.reorderBuffer.set(op.serverSeq, cloneOperation(op));
      return { applied: false, buffered: true, duplicate: false, needsSync: true, droppedPending: [] };
    }

    // Exact next sequence number
    this.confirmedEngine.replayCommitted(op);
    this.removePending(op.opId);
    this.drainReorderBuffer();
    const droppedPending = this.recomputeRenderState();
    return {
      applied: true,
      buffered: false,
      duplicate: false,
      needsSync: this.reorderBuffer.size > 0,
      droppedPending,
    };
  }

  /** Roll back a rejected local operation cleanly. */
  receiveReject(opId: string): void {
    this.removePending(opId);
    this.recomputeRenderState();
  }

  private drainReorderBuffer(): void {
    while (true) {
      const nextSeq = this.confirmedEngine.latestSeq + 1;
      const buffered = this.reorderBuffer.get(nextSeq);
      if (!buffered) break;
      this.reorderBuffer.delete(nextSeq);
      this.confirmedEngine.replayCommitted(buffered);
      this.removePending(buffered.opId);
    }
  }

  private removePending(opId: string): boolean {
    const idx = this.pendingQueue.findIndex((o) => o.opId === opId);
    if (idx >= 0) {
      this.pendingQueue.splice(idx, 1);
      return true;
    }
    return false;
  }

  /**
   * Replay pendingQueue over confirmedState without deep-cloning untouched objects (copy-on-write).
   * Keeps both reconciliation and batch commits O(pendingQueue.length) instead of O(totalBoardObjects * pending).
   */
  recomputeRenderState(): Array<{ op: Operation; reason: string }> {
    if (this.pendingQueue.length === 0) {
      this.renderState = { objects: { ...this.confirmedEngine.state.objects } };
      return [];
    }

    const nextObjects: Record<string, BoardObject> = { ...this.confirmedEngine.state.objects };
    const surviving: Operation[] = [];
    const dropped: Array<{ op: Operation; reason: string }> = [];

    for (const op of this.pendingQueue) {
      const mini = new RoomEngine();
      mini.latestSeq = this.confirmedEngine.latestSeq;
      const cur = nextObjects[op.objectId];
      if (cur) {
        mini.state.objects[op.objectId] = cloneObject(cur);
      }
      const res = mini.processOperation(op);
      if (res.status === 'REJECTED') {
        dropped.push({ op, reason: res.message || res.rejectReason || '操作冲突已回滚' });
      } else {
        surviving.push(op);
        if (mini.state.objects[op.objectId]) {
          nextObjects[op.objectId] = mini.state.objects[op.objectId];
        }
      }
    }

    this.pendingQueue = surviving;
    this.renderState = { objects: nextObjects };
    return dropped;
  }
}

function round4(v: number | undefined): number {
  const n = v ?? 0;
  const r = Math.round(n * 10000) / 10000;
  return Object.is(r, -0) ? 0 : r;
}

/**
 * Produces the exact canonical JSON representation used by Go's protocol.CanonicalHash.
 */
export function serializeCanonicalState(state?: BoardState | null): string {
  if (!state?.objects) return '[]';
  const ids = Object.keys(state.objects).sort();
  if (ids.length === 0) return '[]';

  const list = ids.map((id) => {
    const o = state.objects[id];
    return {
      id: o.id,
      type: o.type,
      version: o.version ?? 0,
      deleted: Boolean(o.deleted),
      zIndex: o.zIndex ?? 0,
      x: round4(o.x),
      y: round4(o.y),
      width: round4(o.width),
      height: round4(o.height),
      strokeColor: o.strokeColor ?? '',
      fillColor: o.fillColor ?? '',
      strokeWidth: round4(o.strokeWidth),
      opacity: round4(o.opacity),
      text: o.text ?? '',
      fontSize: round4(o.fontSize),
      x2: round4(o.x2),
      y2: round4(o.y2),
      brushPreset: o.brush?.preset ?? '',
      brushSeed: o.brush?.seed ?? 0,
      brushVariant: o.brush?.variant ?? '',
      points: (o.points ?? []).map((pt) => pt.map((val) => round4(val))),
      cutouts: (o.cutouts ?? []).map((c) => ({
        mode: c.mode,
        radius: round4(c.radius),
        points: c.points.map((pt) => pt.map((val) => round4(val))),
      })),
      updatedAtSeq: o.updatedAtSeq ?? 0,
    };
  });
  return JSON.stringify(list);
}

/**
 * Computes SHA-256 hex digest identical to Go's protocol.CanonicalHash.
 */
export async function canonicalHash(state?: BoardState | null): Promise<string> {
  const payload = new TextEncoder().encode(serializeCanonicalState(state));
  const digest = await crypto.subtle.digest('SHA-256', payload);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}
