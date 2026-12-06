package storage

import (
	"context"
	"sort"
	"sync"
	"time"

	"collab-whiteboard/server/internal/protocol"
)

// MemoryStore implements Store in memory for fast unit/integration tests and fallback mode.
type MemoryStore struct {
	mu        sync.RWMutex
	rooms     map[string]RoomMeta
	ops       map[string][]protocol.Operation
	opIndex   map[string]map[string]protocol.Operation
	snapshots map[string][]protocol.SnapshotData
}

func NewMemoryStore() *MemoryStore {
	return &MemoryStore{
		rooms:     make(map[string]RoomMeta),
		ops:       make(map[string][]protocol.Operation),
		opIndex:   make(map[string]map[string]protocol.Operation),
		snapshots: make(map[string][]protocol.SnapshotData),
	}
}

func (m *MemoryStore) EnsureSchema(ctx context.Context) error { return nil }
func (m *MemoryStore) Close() error                           { return nil }

func (m *MemoryStore) CreateRoom(ctx context.Context, roomID, name, passwordHash string) (RoomMeta, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if existing, ok := m.rooms[roomID]; ok {
		return existing, nil
	}
	now := time.Now()
	meta := RoomMeta{
		RoomID:       roomID,
		Name:         name,
		LatestSeq:    0,
		HasPassword:  passwordHash != "",
		PasswordHash: passwordHash,
		CreatedAt:    now,
		UpdatedAt:    now,
	}
	m.rooms[roomID] = meta
	m.opIndex[roomID] = make(map[string]protocol.Operation)
	return meta, nil
}

func (m *MemoryStore) UpdateRoomPassword(ctx context.Context, roomID, passwordHash string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	meta, ok := m.rooms[roomID]
	if !ok {
		return ErrRoomNotFound
	}
	meta.PasswordHash = passwordHash
	meta.HasPassword = passwordHash != ""
	meta.UpdatedAt = time.Now()
	m.rooms[roomID] = meta
	return nil
}

func (m *MemoryStore) GetRoom(ctx context.Context, roomID string) (RoomMeta, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	meta, ok := m.rooms[roomID]
	if !ok {
		return RoomMeta{}, ErrRoomNotFound
	}
	return meta, nil
}

func (m *MemoryStore) ListRooms(ctx context.Context) ([]RoomMeta, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]RoomMeta, 0, len(m.rooms))
	for _, r := range m.rooms {
		out = append(out, r)
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].UpdatedAt.After(out[j].UpdatedAt)
	})
	return out, nil
}

func (m *MemoryStore) DeleteRoom(ctx context.Context, roomID string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.rooms, roomID)
	delete(m.ops, roomID)
	delete(m.opIndex, roomID)
	delete(m.snapshots, roomID)
	return nil
}

func (m *MemoryStore) AppendOperation(ctx context.Context, roomID string, op protocol.Operation) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.opIndex[roomID]; !ok {
		m.opIndex[roomID] = make(map[string]protocol.Operation)
	}
	if _, dup := m.opIndex[roomID][op.OpID]; dup {
		return ErrDuplicateOpID
	}
	for _, existing := range m.ops[roomID] {
		if existing.ServerSeq == op.ServerSeq {
			return ErrSequenceConflict
		}
	}
	cp := op.Clone()
	m.ops[roomID] = append(m.ops[roomID], cp)
	m.opIndex[roomID][op.OpID] = cp
	if r, ok := m.rooms[roomID]; ok {
		if op.ServerSeq > r.LatestSeq {
			r.LatestSeq = op.ServerSeq
		}
		r.UpdatedAt = time.Now()
		m.rooms[roomID] = r
	}
	return nil
}

func (m *MemoryStore) GetOperationByOpID(ctx context.Context, roomID, opID string) (*protocol.Operation, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if idx, ok := m.opIndex[roomID]; ok {
		if op, found := idx[opID]; found {
			cp := op.Clone()
			return &cp, nil
		}
	}
	return nil, nil
}

func (m *MemoryStore) ListOperationsAfter(ctx context.Context, roomID string, afterSeq int64) ([]protocol.Operation, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	list := m.ops[roomID]
	out := make([]protocol.Operation, 0)
	for _, op := range list {
		if op.ServerSeq > afterSeq {
			out = append(out, op.Clone())
		}
	}
	return out, nil
}

func (m *MemoryStore) SaveSnapshot(ctx context.Context, roomID string, snap protocol.SnapshotData) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	cp := protocol.SnapshotData{
		SnapshotSeq: snap.SnapshotSeq,
		State:       snap.State.Clone(),
		StateHash:   snap.StateHash,
	}
	m.snapshots[roomID] = append(m.snapshots[roomID], cp)
	return nil
}

func (m *MemoryStore) GetLatestSnapshot(ctx context.Context, roomID string) (*protocol.SnapshotData, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	list := m.snapshots[roomID]
	if len(list) == 0 {
		return nil, nil
	}
	last := list[len(list)-1]
	return &protocol.SnapshotData{
		SnapshotSeq: last.SnapshotSeq,
		State:       last.State.Clone(),
		StateHash:   last.StateHash,
	}, nil
}
