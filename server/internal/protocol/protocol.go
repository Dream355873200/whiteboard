package protocol

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"sort"
)

// ObjectType defines supported whiteboard object categories.
type ObjectType string

const (
	ObjectStroke  ObjectType = "stroke"
	ObjectRect    ObjectType = "rect"
	ObjectEllipse ObjectType = "ellipse"
	ObjectLine    ObjectType = "line"
	ObjectText    ObjectType = "text"
)

// BrushPreset defines deterministic rendering presets for freehand strokes.
type BrushPreset string

const (
	BrushPen         BrushPreset = "pen"
	BrushPencil      BrushPreset = "pencil"
	BrushHighlighter BrushPreset = "highlighter"
	BrushWatercolor  BrushPreset = "watercolor"
	BrushWillow      BrushPreset = "willow"
)

// BrushConfig holds pure-data rendering attributes for a stroke.
// Variant carries preset-specific options such as pencil grade ("2H","HB","2B","4B","6B")
// or willow fill style ("solid","hollow").
type BrushConfig struct {
	Preset  BrushPreset `json:"preset"`
	Seed    int64       `json:"seed"`
	Variant string      `json:"variant,omitempty"`
}

// StrokeCutout represents a relative subtractive erase region carved out of a closed stroke (e.g. willow).
type StrokeCutout struct {
	Mode   string      `json:"mode"`             // "path" or "lasso"
	Radius float64     `json:"radius,omitempty"` // brush radius in world units for "path" mode
	Points [][]float64 `json:"points"`           // [dx, dy] relative to object (x, y)
}

// BoardObject represents a structured object on the collaborative canvas.
// Tombstone deletion uses Deleted=true so delete-vs-update conflicts are unambiguous.
type BoardObject struct {
	ID           string       `json:"id"`
	Type         ObjectType   `json:"type"`
	Version      int64        `json:"version"`
	Deleted      bool         `json:"deleted"`
	ZIndex       int          `json:"zIndex"`
	X            float64      `json:"x"`
	Y            float64      `json:"y"`
	Width        float64      `json:"width"`
	Height       float64      `json:"height"`
	StrokeColor  string       `json:"strokeColor"`
	FillColor    string       `json:"fillColor"`
	StrokeWidth  float64      `json:"strokeWidth"`
	Opacity      float64      `json:"opacity"`
	Text         string       `json:"text,omitempty"`
	FontSize     float64      `json:"fontSize,omitempty"`
	X2           float64      `json:"x2,omitempty"`
	Y2           float64      `json:"y2,omitempty"`
	Brush        *BrushConfig   `json:"brush,omitempty"`
	Points       [][]float64    `json:"points,omitempty"`
	Cutouts      []StrokeCutout `json:"cutouts,omitempty"`
	CreatedBy    string         `json:"createdBy,omitempty"`
	UpdatedBy    string         `json:"updatedBy,omitempty"`
	UpdatedAtSeq int64          `json:"updatedAtSeq,omitempty"`
}

func cloneCutouts(src []StrokeCutout) []StrokeCutout {
	if src == nil {
		return nil
	}
	out := make([]StrokeCutout, len(src))
	for i, c := range src {
		pts := make([][]float64, len(c.Points))
		for j, pt := range c.Points {
			row := make([]float64, len(pt))
			copy(row, pt)
			pts[j] = row
		}
		out[i] = StrokeCutout{
			Mode:   c.Mode,
			Radius: c.Radius,
			Points: pts,
		}
	}
	return out
}

// Clone returns a deep copy of the BoardObject.
func (o *BoardObject) Clone() *BoardObject {
	if o == nil {
		return nil
	}
	cp := *o
	if o.Brush != nil {
		b := *o.Brush
		cp.Brush = &b
	}
	if o.Points != nil {
		cp.Points = make([][]float64, len(o.Points))
		for i, pt := range o.Points {
			p := make([]float64, len(pt))
			copy(p, pt)
			cp.Points[i] = p
		}
	}
	if o.Cutouts != nil {
		cp.Cutouts = cloneCutouts(o.Cutouts)
	}
	return &cp
}

// ObjectPatch represents partial mutable attributes for an UPDATE operation.
type ObjectPatch struct {
	ZIndex      *int            `json:"zIndex,omitempty"`
	X           *float64        `json:"x,omitempty"`
	Y           *float64        `json:"y,omitempty"`
	Width       *float64        `json:"width,omitempty"`
	Height      *float64        `json:"height,omitempty"`
	StrokeColor *string         `json:"strokeColor,omitempty"`
	FillColor   *string         `json:"fillColor,omitempty"`
	StrokeWidth *float64        `json:"strokeWidth,omitempty"`
	Opacity     *float64        `json:"opacity,omitempty"`
	Text        *string         `json:"text,omitempty"`
	FontSize    *float64        `json:"fontSize,omitempty"`
	X2          *float64        `json:"x2,omitempty"`
	Y2          *float64        `json:"y2,omitempty"`
	Brush       *BrushConfig    `json:"brush,omitempty"`
	Points      [][]float64     `json:"points,omitempty"`
	Cutouts     *[]StrokeCutout `json:"cutouts,omitempty"`
}

// OpType defines ordered persistent operations.
type OpType string

const (
	OpCreate  OpType = "CREATE"
	OpUpdate  OpType = "UPDATE"
	OpDelete  OpType = "DELETE"
	OpRestore OpType = "RESTORE"
)

// Operation is the atomic unit of whiteboard synchronization.
type Operation struct {
	OpID        string       `json:"opId"`
	ClientID    string       `json:"clientId"`
	ClientSeq   int64        `json:"clientSeq"`
	ServerSeq   int64        `json:"serverSeq"`
	OpType      OpType       `json:"opType"`
	ObjectID    string       `json:"objectId"`
	BaseVersion int64        `json:"baseVersion,omitempty"`
	Object      *BoardObject `json:"object,omitempty"`
	Patch       *ObjectPatch `json:"patch,omitempty"`
	Timestamp   int64        `json:"timestamp"`
}

// Clone deep-copies an Operation.
func (op Operation) Clone() Operation {
	cp := op
	if op.Object != nil {
		cp.Object = op.Object.Clone()
	}
	if op.Patch != nil {
		p := *op.Patch
		if op.Patch.Brush != nil {
			b := *op.Patch.Brush
			p.Brush = &b
		}
		if op.Patch.Points != nil {
			p.Points = make([][]float64, len(op.Patch.Points))
			for i, pt := range op.Patch.Points {
				row := make([]float64, len(pt))
				copy(row, pt)
				p.Points[i] = row
			}
		}
		if op.Patch.Cutouts != nil {
			c := cloneCutouts(*op.Patch.Cutouts)
			p.Cutouts = &c
		}
		cp.Patch = &p
	}
	return cp
}

// BoardState represents the full authoritative canvas state of a room.
type BoardState struct {
	Objects map[string]*BoardObject `json:"objects"`
}

// NewBoardState initializes an empty BoardState.
func NewBoardState() *BoardState {
	return &BoardState{Objects: make(map[string]*BoardObject)}
}

// Clone deep-copies the BoardState.
func (s *BoardState) Clone() *BoardState {
	out := NewBoardState()
	if s == nil {
		return out
	}
	for k, v := range s.Objects {
		out.Objects[k] = v.Clone()
	}
	return out
}

// ApplyStatus describes the outcome of applying an operation on the room state.
type ApplyStatus string

const (
	StatusCommitted     ApplyStatus = "COMMITTED"
	StatusIdempotentAck ApplyStatus = "IDEMPOTENT_ACK"
	StatusRejected      ApplyStatus = "REJECTED"
)

// RejectReason enumerates structured conflict/validation rejections.
type RejectReason string

const (
	ReasonInvalidOp       RejectReason = "INVALID_OP"
	ReasonDuplicateObject RejectReason = "DUPLICATE_OBJECT"
	ReasonNotFound        RejectReason = "OBJECT_NOT_FOUND"
	ReasonObjectDeleted   RejectReason = "OBJECT_DELETED"
	ReasonAlreadyDeleted  RejectReason = "ALREADY_DELETED"
	ReasonNotDeleted      RejectReason = "NOT_DELETED"
)

// ApplyResult captures the exact result of processing an operation.
type ApplyResult struct {
	Status           ApplyStatus  `json:"status"`
	CommittedOp      *Operation   `json:"committedOp,omitempty"`
	AppliedVersion   int64        `json:"appliedVersion,omitempty"`
	ConflictResolved bool         `json:"conflictResolved"`
	ConflictNote     string       `json:"conflictNote,omitempty"`
	RejectReason     RejectReason `json:"rejectReason,omitempty"`
	CurrentVersion   int64        `json:"currentVersion,omitempty"`
	Message          string       `json:"message,omitempty"`
}

// RoomEngine encapsulates single-room deterministic state transitions and idempotency.
type RoomEngine struct {
	State        *BoardState
	LatestSeq    int64
	ProcessedOps map[string]Operation
}

// NewRoomEngine creates a fresh RoomEngine.
func NewRoomEngine() *RoomEngine {
	return &RoomEngine{
		State:        NewBoardState(),
		LatestSeq:    0,
		ProcessedOps: make(map[string]Operation),
	}
}

// RestoreFromSnapshot loads a snapshot state and sequence number.
func (e *RoomEngine) RestoreFromSnapshot(state *BoardState, seq int64) {
	if state == nil {
		e.State = NewBoardState()
	} else {
		e.State = state.Clone()
	}
	e.LatestSeq = seq
}

// ReplayCommitted applies an already-sequenced operation from storage without allocating a new sequence.
func (e *RoomEngine) ReplayCommitted(op Operation) error {
	if op.ServerSeq <= 0 {
		return errors.New("replay operation missing serverSeq")
	}
	if op.ServerSeq <= e.LatestSeq {
		e.ProcessedOps[op.OpID] = op.Clone()
		return nil
	}
	res := e.applyValidated(op, op.ServerSeq)
	if res.Status == StatusRejected {
		return fmt.Errorf("failed replaying seq=%d op=%s: %s (%s)", op.ServerSeq, op.OpID, res.RejectReason, res.Message)
	}
	e.LatestSeq = op.ServerSeq
	e.ProcessedOps[op.OpID] = *res.CommittedOp
	return nil
}

// ProcessOperation validates, resolves conflicts, assigns next serverSeq (if accepted),
// and mutates state deterministically.
func (e *RoomEngine) ProcessOperation(op Operation) ApplyResult {
	if op.OpID == "" || op.ClientID == "" || op.ObjectID == "" {
		return ApplyResult{
			Status:       StatusRejected,
			RejectReason: ReasonInvalidOp,
			Message:      "opId, clientId and objectId are required",
		}
	}

	// Idempotent delivery check by opId.
	if prev, ok := e.ProcessedOps[op.OpID]; ok {
		var curVer int64
		if obj, exists := e.State.Objects[prev.ObjectID]; exists {
			curVer = obj.Version
		}
		cp := prev.Clone()
		return ApplyResult{
			Status:         StatusIdempotentAck,
			CommittedOp:    &cp,
			AppliedVersion: curVer,
		}
	}

	nextSeq := e.LatestSeq + 1
	res := e.applyValidated(op, nextSeq)
	if res.Status == StatusCommitted && res.CommittedOp != nil {
		e.LatestSeq = nextSeq
		e.ProcessedOps[op.OpID] = res.CommittedOp.Clone()
	}
	return res
}

// ValidateAndPreview checks whether op would commit on a cloned state without mutating the live engine.
// Useful for write-ahead persistence (persist log first, then commit in memory).
func (e *RoomEngine) ValidateAndPreview(op Operation) (ApplyResult, *BoardObject) {
	if op.OpID == "" || op.ClientID == "" || op.ObjectID == "" {
		return ApplyResult{
			Status:       StatusRejected,
			RejectReason: ReasonInvalidOp,
			Message:      "opId, clientId and objectId are required",
		}, nil
	}
	if prev, ok := e.ProcessedOps[op.OpID]; ok {
		var curVer int64
		if obj, exists := e.State.Objects[prev.ObjectID]; exists {
			curVer = obj.Version
		}
		cp := prev.Clone()
		return ApplyResult{
			Status:         StatusIdempotentAck,
			CommittedOp:    &cp,
			AppliedVersion: curVer,
		}, nil
	}

	nextSeq := e.LatestSeq + 1
	return e.previewValidated(op, nextSeq)
}

// CommitPreviewed commits a previously validated result into in-memory state.
func (e *RoomEngine) CommitPreviewed(res ApplyResult, nextObj *BoardObject) {
	if res.Status != StatusCommitted || res.CommittedOp == nil || nextObj == nil {
		return
	}
	e.State.Objects[nextObj.ID] = nextObj
	e.LatestSeq = res.CommittedOp.ServerSeq
	e.ProcessedOps[res.CommittedOp.OpID] = res.CommittedOp.Clone()
}

func (e *RoomEngine) applyValidated(op Operation, seq int64) ApplyResult {
	res, nextObj := e.previewValidated(op, seq)
	if res.Status == StatusCommitted && nextObj != nil {
		e.State.Objects[nextObj.ID] = nextObj
	}
	return res
}

func (e *RoomEngine) previewValidated(op Operation, seq int64) (ApplyResult, *BoardObject) {
	switch op.OpType {
	case OpCreate:
		if op.Object == nil {
			return ApplyResult{
				Status:       StatusRejected,
				RejectReason: ReasonInvalidOp,
				Message:      "CREATE requires object payload",
			}, nil
		}
		if !isValidObjectType(op.Object.Type) {
			return ApplyResult{
				Status:       StatusRejected,
				RejectReason: ReasonInvalidOp,
				Message:      fmt.Sprintf("unsupported object type: %s", op.Object.Type),
			}, nil
		}
		if existing, exists := e.State.Objects[op.ObjectID]; exists {
			return ApplyResult{
				Status:         StatusRejected,
				RejectReason:   ReasonDuplicateObject,
				CurrentVersion: existing.Version,
				Message:        "object already exists",
			}, nil
		}
		obj := op.Object.Clone()
		obj.ID = op.ObjectID
		obj.Version = 1
		obj.Deleted = false
		obj.CreatedBy = op.ClientID
		obj.UpdatedBy = op.ClientID
		obj.UpdatedAtSeq = seq
		if obj.Opacity <= 0 {
			obj.Opacity = 1
		}
		if obj.Type == ObjectStroke && obj.Brush == nil {
			obj.Brush = &BrushConfig{Preset: BrushPen, Seed: 1}
		}

		committed := op.Clone()
		committed.ServerSeq = seq
		committed.Object = obj.Clone()
		return ApplyResult{
			Status:         StatusCommitted,
			CommittedOp:    &committed,
			AppliedVersion: obj.Version,
		}, obj

	case OpUpdate:
		if op.Patch == nil {
			return ApplyResult{
				Status:       StatusRejected,
				RejectReason: ReasonInvalidOp,
				Message:      "UPDATE requires patch payload",
			}, nil
		}
		existing, exists := e.State.Objects[op.ObjectID]
		if !exists {
			return ApplyResult{
				Status:       StatusRejected,
				RejectReason: ReasonNotFound,
				Message:      "target object does not exist",
			}, nil
		}
		if existing.Deleted {
			return ApplyResult{
				Status:         StatusRejected,
				RejectReason:   ReasonObjectDeleted,
				CurrentVersion: existing.Version,
				Message:        "对象已被其他成员删除，修改已取消",
			}, nil
		}

		conflict := op.BaseVersion > 0 && op.BaseVersion < existing.Version
		conflictNote := ""
		if conflict {
			conflictNote = fmt.Sprintf("并发修改冲突(baseVersion=%d < current=%d)，已按服务端定序 LWW 收敛", op.BaseVersion, existing.Version)
		}

		nextObj := existing.Clone()
		applyPatch(nextObj, op.Patch)
		nextObj.Version = existing.Version + 1
		nextObj.UpdatedBy = op.ClientID
		nextObj.UpdatedAtSeq = seq

		committed := op.Clone()
		committed.ServerSeq = seq
		return ApplyResult{
			Status:           StatusCommitted,
			CommittedOp:      &committed,
			AppliedVersion:   nextObj.Version,
			ConflictResolved: conflict,
			ConflictNote:     conflictNote,
		}, nextObj

	case OpDelete:
		existing, exists := e.State.Objects[op.ObjectID]
		if !exists {
			return ApplyResult{
				Status:       StatusRejected,
				RejectReason: ReasonNotFound,
				Message:      "target object does not exist",
			}, nil
		}
		if existing.Deleted {
			return ApplyResult{
				Status:         StatusRejected,
				RejectReason:   ReasonAlreadyDeleted,
				CurrentVersion: existing.Version,
				Message:        "对象已被删除",
			}, nil
		}

		nextObj := existing.Clone()
		nextObj.Deleted = true
		nextObj.Version = existing.Version + 1
		nextObj.UpdatedBy = op.ClientID
		nextObj.UpdatedAtSeq = seq

		committed := op.Clone()
		committed.ServerSeq = seq
		return ApplyResult{
			Status:         StatusCommitted,
			CommittedOp:    &committed,
			AppliedVersion: nextObj.Version,
		}, nextObj

	case OpRestore:
		existing, exists := e.State.Objects[op.ObjectID]
		if !exists {
			return ApplyResult{
				Status:       StatusRejected,
				RejectReason: ReasonNotFound,
				Message:      "target object does not exist",
			}, nil
		}
		if !existing.Deleted {
			return ApplyResult{
				Status:         StatusRejected,
				RejectReason:   ReasonNotDeleted,
				CurrentVersion: existing.Version,
				Message:        "对象当前未被删除，无需恢复",
			}, nil
		}

		nextObj := existing.Clone()
		nextObj.Deleted = false
		nextObj.Version = existing.Version + 1
		nextObj.UpdatedBy = op.ClientID
		nextObj.UpdatedAtSeq = seq

		committed := op.Clone()
		committed.ServerSeq = seq
		return ApplyResult{
			Status:         StatusCommitted,
			CommittedOp:    &committed,
			AppliedVersion: nextObj.Version,
		}, nextObj

	default:
		return ApplyResult{
			Status:       StatusRejected,
			RejectReason: ReasonInvalidOp,
			Message:      fmt.Sprintf("unsupported opType: %s", op.OpType),
		}, nil
	}
}

func isValidObjectType(t ObjectType) bool {
	switch t {
	case ObjectStroke, ObjectRect, ObjectEllipse, ObjectLine, ObjectText:
		return true
	default:
		return false
	}
}

func applyPatch(obj *BoardObject, patch *ObjectPatch) {
	if patch.ZIndex != nil {
		obj.ZIndex = *patch.ZIndex
	}
	if patch.X != nil {
		obj.X = *patch.X
	}
	if patch.Y != nil {
		obj.Y = *patch.Y
	}
	if patch.Width != nil {
		obj.Width = *patch.Width
	}
	if patch.Height != nil {
		obj.Height = *patch.Height
	}
	if patch.StrokeColor != nil {
		obj.StrokeColor = *patch.StrokeColor
	}
	if patch.FillColor != nil {
		obj.FillColor = *patch.FillColor
	}
	if patch.StrokeWidth != nil {
		obj.StrokeWidth = *patch.StrokeWidth
	}
	if patch.Opacity != nil {
		obj.Opacity = *patch.Opacity
	}
	if patch.Text != nil {
		obj.Text = *patch.Text
	}
	if patch.FontSize != nil {
		obj.FontSize = *patch.FontSize
	}
	if patch.X2 != nil {
		obj.X2 = *patch.X2
	}
	if patch.Y2 != nil {
		obj.Y2 = *patch.Y2
	}
	if patch.Brush != nil {
		b := *patch.Brush
		obj.Brush = &b
	}
	if patch.Points != nil {
		obj.Points = make([][]float64, len(patch.Points))
		for i, pt := range patch.Points {
			row := make([]float64, len(pt))
			copy(row, pt)
			obj.Points[i] = row
		}
	}
	if patch.Cutouts != nil {
		obj.Cutouts = cloneCutouts(*patch.Cutouts)
	}
}

type canonicalCutout struct {
	Mode   string      `json:"mode"`
	Radius float64     `json:"radius"`
	Points [][]float64 `json:"points"`
}

// canonicalObject defines a fixed-field-order representation for cross-language SHA-256 hashing.
type canonicalObject struct {
	ID           string            `json:"id"`
	Type         ObjectType        `json:"type"`
	Version      int64             `json:"version"`
	Deleted      bool              `json:"deleted"`
	ZIndex       int               `json:"zIndex"`
	X            float64           `json:"x"`
	Y            float64           `json:"y"`
	Width        float64           `json:"width"`
	Height       float64           `json:"height"`
	StrokeColor  string            `json:"strokeColor"`
	FillColor    string            `json:"fillColor"`
	StrokeWidth  float64           `json:"strokeWidth"`
	Opacity      float64           `json:"opacity"`
	Text         string            `json:"text"`
	FontSize     float64           `json:"fontSize"`
	X2           float64           `json:"x2"`
	Y2           float64           `json:"y2"`
	BrushPreset  string            `json:"brushPreset"`
	BrushSeed    int64             `json:"brushSeed"`
	BrushVariant string            `json:"brushVariant"`
	Points       [][]float64       `json:"points"`
	Cutouts      []canonicalCutout `json:"cutouts"`
	UpdatedAtSeq int64             `json:"updatedAtSeq"`
}

func round4(v float64) float64 {
	r := math.Round(v*10000) / 10000
	if r == 0 {
		return 0
	}
	return r
}

// CanonicalHash computes a deterministic SHA-256 hex digest identical to the TypeScript implementation.
func CanonicalHash(state *BoardState) string {
	if state == nil || len(state.Objects) == 0 {
		sum := sha256.Sum256([]byte("[]"))
		return hex.EncodeToString(sum[:])
	}

	ids := make([]string, 0, len(state.Objects))
	for id := range state.Objects {
		ids = append(ids, id)
	}
	sort.Strings(ids)

	list := make([]canonicalObject, 0, len(ids))
	for _, id := range ids {
		o := state.Objects[id]
		var preset string
		var seed int64
		var variant string
		if o.Brush != nil {
			preset = string(o.Brush.Preset)
			seed = o.Brush.Seed
			variant = o.Brush.Variant
		}
		pts := make([][]float64, len(o.Points))
		for i, pt := range o.Points {
			row := make([]float64, len(pt))
			for j, val := range pt {
				row[j] = round4(val)
			}
			pts[i] = row
		}
		cutouts := make([]canonicalCutout, len(o.Cutouts))
		for i, c := range o.Cutouts {
			cpts := make([][]float64, len(c.Points))
			for j, pt := range c.Points {
				row := make([]float64, len(pt))
				for k, val := range pt {
					row[k] = round4(val)
				}
				cpts[j] = row
			}
			cutouts[i] = canonicalCutout{
				Mode:   c.Mode,
				Radius: round4(c.Radius),
				Points: cpts,
			}
		}
		list = append(list, canonicalObject{
			ID:           o.ID,
			Type:         o.Type,
			Version:      o.Version,
			Deleted:      o.Deleted,
			ZIndex:       o.ZIndex,
			X:            round4(o.X),
			Y:            round4(o.Y),
			Width:        round4(o.Width),
			Height:       round4(o.Height),
			StrokeColor:  o.StrokeColor,
			FillColor:    o.FillColor,
			StrokeWidth:  round4(o.StrokeWidth),
			Opacity:      round4(o.Opacity),
			Text:         o.Text,
			FontSize:     round4(o.FontSize),
			X2:           round4(o.X2),
			Y2:           round4(o.Y2),
			BrushPreset:  preset,
			BrushSeed:    seed,
			BrushVariant: variant,
			Points:       pts,
			Cutouts:      cutouts,
			UpdatedAtSeq: o.UpdatedAtSeq,
		})
	}

	raw, _ := json.Marshal(list)
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}
