package storage_test

import (
	"context"
	"os"
	"testing"
	"time"

	"collab-whiteboard/server/internal/protocol"
	"collab-whiteboard/server/internal/room"
	"collab-whiteboard/server/internal/storage"
)

func TestMySQLPersistenceAndRestartRecovery(t *testing.T) {
	dsn := os.Getenv("MYSQL_DSN")
	if dsn == "" {
		t.Skip("MYSQL_DSN not set; skipping live MySQL integration test")
	}

	store, err := storage.NewMySQLStore(dsn)
	if err != nil {
		t.Fatalf("connect mysql: %v", err)
	}
	defer func() { _ = store.Close() }()

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	if err := store.EnsureSchema(ctx); err != nil {
		t.Fatalf("ensure schema: %v", err)
	}

	roomID := "test-mysql-recovery"
	_ = store.DeleteRoom(ctx, roomID)
	defer func() { _ = store.DeleteRoom(context.Background(), roomID) }()

	if _, err := store.CreateRoom(ctx, roomID, "MySQL Recovery Room", ""); err != nil {
		t.Fatalf("create room: %v", err)
	}

	// Build 5 operations, save snapshot at seq 3, append 4 and 5 after snapshot.
	eng := protocol.NewRoomEngine()
	for i := 1; i <= 5; i++ {
		op := protocol.Operation{
			OpID:      "mysql-op-" + string(rune('0'+i)),
			ClientID:  "c-mysql",
			ClientSeq: int64(i),
			OpType:    protocol.OpCreate,
			ObjectID:  "obj-" + string(rune('0'+i)),
			Object: &protocol.BoardObject{
				ID:          "obj-" + string(rune('0'+i)),
				Type:        protocol.ObjectRect,
				ZIndex:      i,
				X:           float64(i * 40),
				Y:           float64(i * 30),
				Width:       100,
				Height:      60,
				StrokeColor: "#111827",
				FillColor:   "#dbeafe",
				StrokeWidth: 2,
				Opacity:     1,
			},
			Timestamp: time.Now().UnixMilli(),
		}
		res := eng.ProcessOperation(op)
		if res.Status != protocol.StatusCommitted {
			t.Fatalf("op %d status=%s", i, res.Status)
		}
		if err := store.AppendOperation(ctx, roomID, *res.CommittedOp); err != nil {
			t.Fatalf("append op %d: %v", i, err)
		}
		if i == 3 {
			if err := store.SaveSnapshot(ctx, roomID, protocol.SnapshotData{
				SnapshotSeq: 3,
				State:       eng.State.Clone(),
				StateHash:   protocol.CanonicalHash(eng.State),
			}); err != nil {
				t.Fatalf("save snapshot: %v", err)
			}
		}
	}

	expectedHash := protocol.CanonicalHash(eng.State)

	// Verify duplicate opId is rejected by unique index.
	if err := store.AppendOperation(ctx, roomID, eng.ProcessedOps["mysql-op-1"]); err != storage.ErrDuplicateOpID {
		t.Fatalf("expected ErrDuplicateOpID, got %v", err)
	}

	// Recover via a fresh RoomManager (simulating server restart).
	mgr := room.NewManager(store, room.DefaultConfig())
	defer mgr.Close()

	actor, err := mgr.GetOrLoad(ctx, roomID, "")
	if err != nil {
		t.Fatalf("recover room: %v", err)
	}
	summary, err := actor.Summary(ctx)
	if err != nil {
		t.Fatalf("summary: %v", err)
	}
	if summary.LatestSeq != 5 || summary.SnapshotSeq != 3 || summary.StateHash != expectedHash {
		t.Fatalf("recovered summary mismatch: got seq=%d snap=%d hash=%s, want seq=5 snap=3 hash=%s",
			summary.LatestSeq, summary.SnapshotSeq, summary.StateHash, expectedHash)
	}
}
