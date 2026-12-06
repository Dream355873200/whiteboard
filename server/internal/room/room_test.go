package room_test

import (
	"context"
	"testing"
	"time"

	"collab-whiteboard/server/internal/protocol"
	"collab-whiteboard/server/internal/room"
	"collab-whiteboard/server/internal/storage"
)

type stubSink struct {
	sessionID string
	clientID  string
	msgs      chan []byte
}

func (s *stubSink) SessionID() string            { return s.sessionID }
func (s *stubSink) ClientID() string             { return s.clientID }
func (s *stubSink) CloseWithReason(int, string)  {}
func (s *stubSink) Send(msg []byte) bool {
	select {
	case s.msgs <- msg:
		return true
	default:
		return false
	}
}

func TestRoomSelfHealsAfterStorageSequenceDrift(t *testing.T) {
	store := storage.NewMemoryStore()
	mgr := room.NewManager(store, room.DefaultConfig())
	defer mgr.Close()

	ctx := context.Background()
	actor, err := mgr.GetOrLoad(ctx, "heal-room", "Heal Room")
	if err != nil {
		t.Fatalf("get room: %v", err)
	}

	sink := &stubSink{sessionID: "s1", clientID: "c1", msgs: make(chan []byte, 32)}
	actor.EnqueueJoin(sink, "j1", protocol.JoinRoomPayload{ClientID: "c1", UserName: "Tester"})
	time.Sleep(30 * time.Millisecond)

	// Simulate an op that committed to MySQL after a client-side Go timeout (so RoomActor LatestSeq is still 0,
	// while storage already has server_seq=1).
	ghostOp := protocol.Operation{
		OpID:      "ghost-op-1",
		ClientID:  "c1",
		ClientSeq: 1,
		ServerSeq: 1,
		OpType:    protocol.OpCreate,
		ObjectID:  "ghost-rect",
		Object: &protocol.BoardObject{
			ID: "ghost-rect", Type: protocol.ObjectRect, Version: 1, ZIndex: 1,
			X: 10, Y: 10, Width: 50, Height: 40, StrokeColor: "#000", FillColor: "#fff", StrokeWidth: 2, Opacity: 1,
		},
	}
	if err := store.AppendOperation(ctx, "heal-room", ghostOp); err != nil {
		t.Fatalf("seed ghost op: %v", err)
	}

	// Now submit a brand-new op; previously this hit PRIMARY 1062 and permanently deadlocked the room!
	actor.EnqueueOpSubmit(sink, "r2", protocol.OpSubmitPayload{
		Op: protocol.Operation{
			OpID:      "new-op-2",
			ClientID:  "c1",
			ClientSeq: 2,
			OpType:    protocol.OpCreate,
			ObjectID:  "live-rect",
			Object: &protocol.BoardObject{
				ID: "live-rect", Type: protocol.ObjectRect, ZIndex: 2,
				X: 80, Y: 80, Width: 60, Height: 50, StrokeColor: "#2563eb", FillColor: "#eff6ff", StrokeWidth: 2, Opacity: 1,
			},
		},
	})

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		sum, err := actor.Summary(ctx)
		if err == nil && sum.LatestSeq == 2 && sum.ObjectCount == 2 {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	sum, _ := actor.Summary(ctx)
	t.Fatalf("expected room to self-heal to seq=2 objects=2, got seq=%d objects=%d", sum.LatestSeq, sum.ObjectCount)
}
