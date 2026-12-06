export type ObjectType = 'stroke' | 'rect' | 'ellipse' | 'line' | 'text';

export type BrushPreset = 'pen' | 'pencil' | 'highlighter' | 'watercolor' | 'willow';
export type PencilGrade = '2H' | 'HB' | '2B' | '4B' | '6B';
export type WillowStyle = 'solid' | 'hollow';

export interface BrushConfig {
  preset: BrushPreset;
  seed: number;
  /** Preset-specific variant: PencilGrade for 'pencil', WillowStyle for 'willow'. */
  variant?: string;
}

export interface StrokeCutout {
  mode: 'path' | 'lasso';
  radius?: number;
  points: number[][]; // [dx, dy] relative to object (x, y)
}

export interface BoardObject {
  id: string;
  type: ObjectType;
  version: number;
  deleted: boolean;
  zIndex: number;
  x: number;
  y: number;
  width: number;
  height: number;
  strokeColor: string;
  fillColor: string;
  strokeWidth: number;
  opacity: number;
  text?: string;
  fontSize?: number;
  x2?: number;
  y2?: number;
  brush?: BrushConfig;
  points?: number[][]; // [dx, dy, pressure(0..255), tiltX, tiltY]
  cutouts?: StrokeCutout[];
  createdBy?: string;
  updatedBy?: string;
  updatedAtSeq?: number;
}

export interface ObjectPatch {
  zIndex?: number;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  strokeColor?: string;
  fillColor?: string;
  strokeWidth?: number;
  opacity?: number;
  text?: string;
  fontSize?: number;
  x2?: number;
  y2?: number;
  brush?: BrushConfig;
  points?: number[][];
  cutouts?: StrokeCutout[];
}

export type OpType = 'CREATE' | 'UPDATE' | 'DELETE' | 'RESTORE';

export interface Operation {
  opId: string;
  clientId: string;
  clientSeq: number;
  serverSeq: number;
  opType: OpType;
  objectId: string;
  baseVersion?: number;
  object?: BoardObject;
  patch?: ObjectPatch;
  timestamp: number;
}

export interface BoardState {
  objects: Record<string, BoardObject>;
}

export type ApplyStatus = 'COMMITTED' | 'IDEMPOTENT_ACK' | 'REJECTED';

export type RejectReason =
  | 'INVALID_OP'
  | 'DUPLICATE_OBJECT'
  | 'OBJECT_NOT_FOUND'
  | 'OBJECT_DELETED'
  | 'ALREADY_DELETED'
  | 'NOT_DELETED';

export interface ApplyResult {
  status: ApplyStatus;
  committedOp?: Operation;
  appliedVersion?: number;
  conflictResolved: boolean;
  conflictNote?: string;
  rejectReason?: RejectReason;
  currentVersion?: number;
  message?: string;
}

export type MessageType =
  | 'JOIN_ROOM'
  | 'JOIN_ACK'
  | 'LEAVE_ROOM'
  | 'OP_SUBMIT'
  | 'OP_COMMIT'
  | 'OP_REJECT'
  | 'SYNC_REQ'
  | 'SYNC_RESP'
  | 'ROOM_MEMBERS'
  | 'CURSOR_MOVE'
  | 'STROKE_DRAFT'
  | 'ERASE_DRAFT'
  | 'SELECTION_CHANGE'
  | 'PING'
  | 'PONG'
  | 'ERROR';

export interface Envelope<T = unknown> {
  type: MessageType;
  roomId?: string;
  reqId?: string;
  payload?: T;
}

export interface MemberInfo {
  clientId: string;
  userName: string;
  color: string;
  joinedAt: number;
}

export interface SnapshotData {
  snapshotSeq: number;
  state: BoardState;
  stateHash: string;
}

export interface JoinAckPayload {
  roomId: string;
  roomName: string;
  serverSeq: number;
  stateHash: string;
  members: MemberInfo[];
  syncMode: 'FULL' | 'DELTA';
  snapshot?: SnapshotData;
  deltaOps: Operation[];
}

export interface OpCommitPayload {
  op: Operation;
  appliedVersion: number;
  conflictResolved: boolean;
  conflictNote?: string;
  idempotentAck?: boolean;
}

export interface OpRejectPayload {
  opId: string;
  objectId: string;
  reason: RejectReason;
  currentVersion?: number;
  message: string;
}

export interface SyncRespPayload {
  syncMode: 'FULL' | 'DELTA';
  snapshot?: SnapshotData;
  deltaOps: Operation[];
  latestSeq: number;
  stateHash: string;
}

export interface CursorMovePayload {
  clientId: string;
  userName?: string;
  color?: string;
  x: number;
  y: number;
  tool?: string;
}

export interface StrokeDraftPayload {
  clientId: string;
  userName?: string;
  draftId: string;
  strokeColor: string;
  strokeWidth: number;
  opacity: number;
  brush?: BrushConfig;
  points: number[][];
  active: boolean;
}

export interface EraseDraftPayload {
  clientId: string;
  userName?: string;
  mode: 'partial' | 'lasso' | 'object';
  radius: number;
  points: number[][]; // [x, y] world coordinates
  active: boolean;
  lastOpId?: string;
}

export interface SelectionChangePayload {
  clientId: string;
  userName?: string;
  color?: string;
  objectIds: string[];
}

export interface RoomMeta {
  roomId: string;
  name: string;
  latestSeq: number;
  onlineCount: number;
  hasPassword?: boolean;
  createdAt: string;
  updatedAt: string;
}
