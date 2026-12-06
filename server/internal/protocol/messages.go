package protocol

import "encoding/json"

// MessageType enumerates WebSocket frame types.
type MessageType string

const (
	MsgJoinRoom        MessageType = "JOIN_ROOM"
	MsgJoinAck         MessageType = "JOIN_ACK"
	MsgLeaveRoom       MessageType = "LEAVE_ROOM"
	MsgOpSubmit        MessageType = "OP_SUBMIT"
	MsgOpCommit        MessageType = "OP_COMMIT"
	MsgOpReject        MessageType = "OP_REJECT"
	MsgSyncReq         MessageType = "SYNC_REQ"
	MsgSyncResp        MessageType = "SYNC_RESP"
	MsgRoomMembers     MessageType = "ROOM_MEMBERS"
	MsgCursorMove      MessageType = "CURSOR_MOVE"
	MsgStrokeDraft     MessageType = "STROKE_DRAFT"
	MsgEraseDraft      MessageType = "ERASE_DRAFT"
	MsgSelectionChange MessageType = "SELECTION_CHANGE"
	MsgPing            MessageType = "PING"
	MsgPong            MessageType = "PONG"
	MsgError           MessageType = "ERROR"
)

// Envelope is the top-level WebSocket JSON wire format.
type Envelope struct {
	Type    MessageType     `json:"type"`
	RoomID  string          `json:"roomId,omitempty"`
	ReqID   string          `json:"reqId,omitempty"`
	Payload json.RawMessage `json:"payload,omitempty"`
}

// MemberInfo represents an online collaborator in a room.
type MemberInfo struct {
	ClientID string `json:"clientId"`
	UserName string `json:"userName"`
	Color    string `json:"color"`
	JoinedAt int64  `json:"joinedAt"`
}

// JoinRoomPayload is sent by clients upon connecting or reconnecting.
type JoinRoomPayload struct {
	ClientID      string `json:"clientId"`
	UserName      string `json:"userName"`
	Color         string `json:"color"`
	Password      string `json:"password,omitempty"` // required when the room is locked
	LastServerSeq int64  `json:"lastServerSeq"`
}

// SnapshotData carries a full state snapshot at a given server sequence.
type SnapshotData struct {
	SnapshotSeq int64       `json:"snapshotSeq"`
	State       *BoardState `json:"state"`
	StateHash   string      `json:"stateHash"`
}

// JoinAckPayload acknowledges room admission and delivers catch-up data.
type JoinAckPayload struct {
	RoomID    string        `json:"roomId"`
	RoomName  string        `json:"roomName"`
	ServerSeq int64         `json:"serverSeq"`
	StateHash string        `json:"stateHash"`
	Members   []MemberInfo  `json:"members"`
	SyncMode  string        `json:"syncMode"` // "FULL" or "DELTA"
	Snapshot  *SnapshotData `json:"snapshot,omitempty"`
	DeltaOps  []Operation   `json:"deltaOps"`
}

// OpSubmitPayload wraps a client operation submission.
type OpSubmitPayload struct {
	Op Operation `json:"op"`
}

// OpCommitPayload broadcasts an ordered operation (also serves as ACK to author).
type OpCommitPayload struct {
	Op               Operation `json:"op"`
	AppliedVersion   int64     `json:"appliedVersion"`
	ConflictResolved bool      `json:"conflictResolved"`
	ConflictNote     string    `json:"conflictNote,omitempty"`
	IdempotentAck    bool      `json:"idempotentAck,omitempty"`
}

// OpRejectPayload notifies the submitting client that an operation was rejected.
type OpRejectPayload struct {
	OpID           string       `json:"opId"`
	ObjectID       string       `json:"objectId"`
	Reason         RejectReason `json:"reason"`
	CurrentVersion int64        `json:"currentVersion,omitempty"`
	Message        string       `json:"message"`
}

// SyncReqPayload requests missing operations after lastServerSeq.
type SyncReqPayload struct {
	LastServerSeq int64 `json:"lastServerSeq"`
}

// SyncRespPayload replies to SyncReqPayload with either DELTA or FULL snapshot+delta.
type SyncRespPayload struct {
	SyncMode  string        `json:"syncMode"` // "FULL" or "DELTA"
	Snapshot  *SnapshotData `json:"snapshot,omitempty"`
	DeltaOps  []Operation   `json:"deltaOps"`
	LatestSeq int64         `json:"latestSeq"`
	StateHash string        `json:"stateHash"`
}

// RoomMembersPayload broadcasts current online members.
type RoomMembersPayload struct {
	Members []MemberInfo `json:"members"`
}

// CursorMovePayload carries ephemeral collaborator cursor coordinates.
type CursorMovePayload struct {
	ClientID string  `json:"clientId"`
	UserName string  `json:"userName,omitempty"`
	Color    string  `json:"color,omitempty"`
	X        float64 `json:"x"`
	Y        float64 `json:"y"`
	Tool     string  `json:"tool,omitempty"`
}

// StrokeDraftPayload carries ephemeral in-progress stroke previews before pen-up commit.
type StrokeDraftPayload struct {
	ClientID    string       `json:"clientId"`
	UserName    string       `json:"userName,omitempty"`
	DraftID     string       `json:"draftId"`
	StrokeColor string       `json:"strokeColor"`
	StrokeWidth float64      `json:"strokeWidth"`
	Opacity     float64      `json:"opacity"`
	Brush       *BrushConfig `json:"brush,omitempty"`
	Points      [][]float64  `json:"points"` // absolute canvas coords [x, y, pressure, tiltX, tiltY]
	Active      bool         `json:"active"`
}

// EraseDraftPayload carries ephemeral in-progress partial erase path previews so remote clients
// see smooth 60fps erasing without per-frame DB writes or delete/create flicker.
type EraseDraftPayload struct {
	ClientID string      `json:"clientId"`
	UserName string      `json:"userName,omitempty"`
	Mode     string      `json:"mode"` // "partial", "lasso", or "object"
	Radius   float64     `json:"radius"`
	Points   [][]float64 `json:"points"` // [x, y] world coordinates
	Active   bool        `json:"active"`
	LastOpID string      `json:"lastOpId,omitempty"`
}

// SelectionChangePayload carries ephemeral active selection highlight.
type SelectionChangePayload struct {
	ClientID  string   `json:"clientId"`
	UserName  string   `json:"userName,omitempty"`
	Color     string   `json:"color,omitempty"`
	ObjectIDs []string `json:"objectIds"`
}

// PingPayload and PongPayload support application-level RTT measurement & keepalive.
type PingPayload struct {
	TS int64 `json:"ts"`
}

type PongPayload struct {
	TS       int64 `json:"ts"`
	ServerTS int64 `json:"serverTs"`
}

// ErrorPayload reports protocol-level errors.
type ErrorPayload struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

// MustMarshalEnvelope encodes a typed payload into an Envelope JSON byte slice.
func MustMarshalEnvelope(msgType MessageType, roomID, reqID string, payload any) []byte {
	var raw json.RawMessage
	if payload != nil {
		b, _ := json.Marshal(payload)
		raw = b
	}
	env := Envelope{
		Type:    msgType,
		RoomID:  roomID,
		ReqID:   reqID,
		Payload: raw,
	}
	out, _ := json.Marshal(env)
	return out
}
