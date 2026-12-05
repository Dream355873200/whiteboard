package room

import (
	"context"
	"errors"
	"fmt"
	"sync"

	"collab-whiteboard/server/internal/storage"
)

// Manager coordinates lifecycle and lookup of RoomActors.
type Manager struct {
	mu    sync.RWMutex
	store storage.Store
	cfg   Config
	rooms map[string]*RoomActor
}

func NewManager(store storage.Store, cfg Config) *Manager {
	return &Manager{
		store: store,
		cfg:   cfg,
		rooms: make(map[string]*RoomActor),
	}
}

// CreateRoom persists a new room and initializes its actor.
func (m *Manager) CreateRoom(ctx context.Context, roomID, name string) (storage.RoomMeta, error) {
	if roomID == "" {
		return storage.RoomMeta{}, errors.New("roomId is required")
	}
	if name == "" {
		name = roomID
	}
	meta, err := m.store.CreateRoom(ctx, roomID, name)
	if err != nil {
		return storage.RoomMeta{}, err
	}
	if _, err := m.GetOrLoad(ctx, roomID, name); err != nil {
		return storage.RoomMeta{}, err
	}
	return meta, nil
}

// GetOrLoad returns an active RoomActor or recovers it from persistent storage.
// If the room does not exist yet and autoCreateName is non-empty, it creates it automatically.
func (m *Manager) GetOrLoad(ctx context.Context, roomID, autoCreateName string) (*RoomActor, error) {
	m.mu.RLock()
	if actor, ok := m.rooms[roomID]; ok {
		m.mu.RUnlock()
		return actor, nil
	}
	m.mu.RUnlock()

	m.mu.Lock()
	defer m.mu.Unlock()
	if actor, ok := m.rooms[roomID]; ok {
		return actor, nil
	}

	meta, err := m.store.GetRoom(ctx, roomID)
	if errors.Is(err, storage.ErrRoomNotFound) {
		if autoCreateName == "" {
			return nil, storage.ErrRoomNotFound
		}
		meta, err = m.store.CreateRoom(ctx, roomID, autoCreateName)
		if err != nil {
			return nil, err
		}
	} else if err != nil {
		return nil, err
	}

	actor, err := newRoomActor(ctx, meta, m.store, m.cfg)
	if err != nil {
		return nil, fmt.Errorf("init room actor %s: %w", roomID, err)
	}
	m.rooms[roomID] = actor
	return actor, nil
}

// ListRooms returns all persisted rooms enriched with live online member counts.
func (m *Manager) ListRooms(ctx context.Context) ([]storage.RoomMeta, error) {
	rooms, err := m.store.ListRooms(ctx)
	if err != nil {
		return nil, err
	}
	m.mu.RLock()
	actors := make(map[string]*RoomActor, len(m.rooms))
	for k, v := range m.rooms {
		actors[k] = v
	}
	m.mu.RUnlock()

	for i := range rooms {
		if actor, ok := actors[rooms[i].RoomID]; ok {
			if summary, err := actor.Summary(ctx); err == nil {
				rooms[i].OnlineCount = summary.OnlineCount
				rooms[i].LatestSeq = summary.LatestSeq
			}
		}
	}
	return rooms, nil
}

// DeleteRoom stops the room actor and purges persistent data.
func (m *Manager) DeleteRoom(ctx context.Context, roomID string) error {
	m.mu.Lock()
	if actor, ok := m.rooms[roomID]; ok {
		actor.Stop()
		delete(m.rooms, roomID)
	}
	m.mu.Unlock()
	return m.store.DeleteRoom(ctx, roomID)
}

// Close shuts down all running room actors cleanly.
func (m *Manager) Close() {
	m.mu.Lock()
	defer m.mu.Unlock()
	for id, actor := range m.rooms {
		actor.Stop()
		delete(m.rooms, id)
	}
}
