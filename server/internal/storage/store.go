package storage

import (
	"context"
	"errors"
	"time"

	"collab-whiteboard/server/internal/protocol"
)

var (
	ErrRoomNotFound     = errors.New("room not found")
	ErrDuplicateOpID    = errors.New("duplicate opId")
	ErrSequenceConflict = errors.New("sequence conflict")
)

// RoomMeta describes persistent room metadata.
type RoomMeta struct {
	RoomID       string    `json:"roomId"`
	Name         string    `json:"name"`
	LatestSeq    int64     `json:"latestSeq"`
	OnlineCount  int       `json:"onlineCount"`
	HasPassword  bool      `json:"hasPassword"`
	CreatedAt    time.Time `json:"createdAt"`
	UpdatedAt    time.Time `json:"updatedAt"`
	PasswordHash string    `json:"-"` // salted digest, never serialized to clients
}

// Store abstracts durable persistence for rooms, operation logs, and periodic snapshots.
type Store interface {
	EnsureSchema(ctx context.Context) error
	CreateRoom(ctx context.Context, roomID, name, passwordHash string) (RoomMeta, error)
	UpdateRoomPassword(ctx context.Context, roomID, passwordHash string) error
	GetRoom(ctx context.Context, roomID string) (RoomMeta, error)
	ListRooms(ctx context.Context) ([]RoomMeta, error)
	DeleteRoom(ctx context.Context, roomID string) error

	AppendOperation(ctx context.Context, roomID string, op protocol.Operation) error
	GetOperationByOpID(ctx context.Context, roomID, opID string) (*protocol.Operation, error)
	ListOperationsAfter(ctx context.Context, roomID string, afterSeq int64) ([]protocol.Operation, error)

	SaveSnapshot(ctx context.Context, roomID string, snap protocol.SnapshotData) error
	GetLatestSnapshot(ctx context.Context, roomID string) (*protocol.SnapshotData, error)

	Close() error
}
