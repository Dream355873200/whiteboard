package transport_test

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"collab-whiteboard/server/internal/protocol"
	"collab-whiteboard/server/internal/room"
	"collab-whiteboard/server/internal/storage"
	"collab-whiteboard/server/internal/transport"
)

type testWSClient struct {
	t        *testing.T
	conn     *websocket.Conn
	clientID string
	roomID   string
}

func dialTestClient(t *testing.T, wsURL, roomID, clientID, userName string, lastSeq int64) (*testWSClient, protocol.JoinAckPayload) {
	t.Helper()
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial ws: %v", err)
	}
	c := &testWSClient{t: t, conn: conn, clientID: clientID, roomID: roomID}
	c.send(protocol.MsgJoinRoom, "req-join", protocol.JoinRoomPayload{
		ClientID:      clientID,
		UserName:      userName,
		Color:         "#2563eb",
		LastServerSeq: lastSeq,
	})
	env := c.readUntil(protocol.MsgJoinAck, 3*time.Second)
	var ack protocol.JoinAckPayload
	if err := json.Unmarshal(env.Payload, &ack); err != nil {
		t.Fatalf("unmarshal join ack: %v", err)
	}
	return c, ack
}

func (c *testWSClient) send(msgType protocol.MessageType, reqID string, payload any) {
	c.t.Helper()
	raw := protocol.MustMarshalEnvelope(msgType, c.roomID, reqID, payload)
	if err := c.conn.WriteMessage(websocket.TextMessage, raw); err != nil {
		c.t.Fatalf("write ws (%s): %v", msgType, err)
	}
}

func (c *testWSClient) readUntil(want protocol.MessageType, timeout time.Duration) protocol.Envelope {
	c.t.Helper()
	deadline := time.Now().Add(timeout)
	for {
		_ = c.conn.SetReadDeadline(deadline)
		_, data, err := c.conn.ReadMessage()
		if err != nil {
			c.t.Fatalf("read ws waiting for %s: %v", want, err)
		}
		var env protocol.Envelope
		if err := json.Unmarshal(data, &env); err != nil {
			c.t.Fatalf("unmarshal envelope: %v", err)
		}
		if env.Type == want {
			return env
		}
	}
}

func (c *testWSClient) close() {
	_ = c.conn.Close()
}

func TestEndToEndSyncConflictsReconnectAndRestartRecovery(t *testing.T) {
	store := storage.NewMemoryStore()
	cfg := room.Config{SnapshotInterval: 2, FullSyncThreshold: 50}
	mgr := room.NewManager(store, cfg)
	srv := transport.NewServer(mgr)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/ws"

	c1, ack1 := dialTestClient(t, wsURL, "r1", "cli-1", "Alice", 0)
	defer c1.close()
	if ack1.SyncMode != "FULL" || ack1.ServerSeq != 0 {
		t.Fatalf("unexpected initial ack: %+v", ack1)
	}

	c2, _ := dialTestClient(t, wsURL, "r1", "cli-2", "Bob", 0)
	defer c2.close()

	// 1. Create a rect & send duplicate opId -> idempotent ACK, no duplicate object.
	createOp := protocol.Operation{
		OpID:      "op-create-1",
		ClientID:  "cli-1",
		ClientSeq: 1,
		OpType:    protocol.OpCreate,
		ObjectID:  "rect-1",
		Object: &protocol.BoardObject{
			ID: "rect-1", Type: protocol.ObjectRect, ZIndex: 1,
			X: 10, Y: 20, Width: 100, Height: 60,
			StrokeColor: "#111", FillColor: "#eee", StrokeWidth: 2, Opacity: 1,
		},
	}
	c1.send(protocol.MsgOpSubmit, "r1", protocol.OpSubmitPayload{Op: createOp})
	env1 := c1.readUntil(protocol.MsgOpCommit, 2*time.Second)
	env2 := c2.readUntil(protocol.MsgOpCommit, 2*time.Second)
	var commit1, commit2 protocol.OpCommitPayload
	_ = json.Unmarshal(env1.Payload, &commit1)
	_ = json.Unmarshal(env2.Payload, &commit2)
	if commit1.Op.ServerSeq != 1 || commit2.Op.ServerSeq != 1 {
		t.Fatalf("expected serverSeq=1 on both clients, got %d / %d", commit1.Op.ServerSeq, commit2.Op.ServerSeq)
	}

	// Duplicate delivery of same opId
	c1.send(protocol.MsgOpSubmit, "r1-dup", protocol.OpSubmitPayload{Op: createOp})
	dupEnv := c1.readUntil(protocol.MsgOpCommit, 2*time.Second)
	var dupCommit protocol.OpCommitPayload
	_ = json.Unmarshal(dupEnv.Payload, &dupCommit)
	if !dupCommit.IdempotentAck || dupCommit.Op.ServerSeq != 1 {
		t.Fatalf("expected idempotent ack seq=1, got %+v", dupCommit)
	}

	// 2. Concurrent move from c1 & c2 both at baseVersion=1 -> LWW, second marks conflictResolved=true
	x1, y1 := 150.0, 200.0
	x2, y2 := 320.0, 90.0
	c1.send(protocol.MsgOpSubmit, "m1", protocol.OpSubmitPayload{
		Op: protocol.Operation{
			OpID: "op-move-1", ClientID: "cli-1", ClientSeq: 2, OpType: protocol.OpUpdate,
			ObjectID: "rect-1", BaseVersion: 1, Patch: &protocol.ObjectPatch{X: &x1, Y: &y1},
		},
	})
	_ = c1.readUntil(protocol.MsgOpCommit, 2*time.Second)
	_ = c2.readUntil(protocol.MsgOpCommit, 2*time.Second)

	c2.send(protocol.MsgOpSubmit, "m2", protocol.OpSubmitPayload{
		Op: protocol.Operation{
			OpID: "op-move-2", ClientID: "cli-2", ClientSeq: 1, OpType: protocol.OpUpdate,
			ObjectID: "rect-1", BaseVersion: 1, Patch: &protocol.ObjectPatch{X: &x2, Y: &y2},
		},
	})
	move2Env := c2.readUntil(protocol.MsgOpCommit, 2*time.Second)
	_ = c1.readUntil(protocol.MsgOpCommit, 2*time.Second)
	var move2 protocol.OpCommitPayload
	_ = json.Unmarshal(move2Env.Payload, &move2)
	if !move2.ConflictResolved || move2.Op.ServerSeq != 3 || move2.AppliedVersion != 3 {
		t.Fatalf("expected conflictResolved LWW seq=3 ver=3, got %+v", move2)
	}

	// 3. Delete vs Update: c2 deletes, c1 submits stale update -> rejected with OBJECT_DELETED
	c2.send(protocol.MsgOpSubmit, "d1", protocol.OpSubmitPayload{
		Op: protocol.Operation{
			OpID: "op-del-1", ClientID: "cli-2", ClientSeq: 2, OpType: protocol.OpDelete,
			ObjectID: "rect-1", BaseVersion: 3,
		},
	})
	_ = c2.readUntil(protocol.MsgOpCommit, 2*time.Second)
	_ = c1.readUntil(protocol.MsgOpCommit, 2*time.Second)

	x3 := 500.0
	c1.send(protocol.MsgOpSubmit, "u-after-del", protocol.OpSubmitPayload{
		Op: protocol.Operation{
			OpID: "op-upd-after-del", ClientID: "cli-1", ClientSeq: 3, OpType: protocol.OpUpdate,
			ObjectID: "rect-1", BaseVersion: 3, Patch: &protocol.ObjectPatch{X: &x3},
		},
	})
	rejEnv := c1.readUntil(protocol.MsgOpReject, 2*time.Second)
	var rej protocol.OpRejectPayload
	_ = json.Unmarshal(rejEnv.Payload, &rej)
	if rej.Reason != protocol.ReasonObjectDeleted {
		t.Fatalf("expected OBJECT_DELETED reject, got %+v", rej)
	}

	// 4. Delta reconnect: c3 reconnects from lastServerSeq=2 -> receives DELTA ops [3, 4]
	c3, ack3 := dialTestClient(t, wsURL, "r1", "cli-3", "Charlie", 2)
	defer c3.close()
	if ack3.SyncMode != "DELTA" || len(ack3.DeltaOps) != 2 || ack3.DeltaOps[0].ServerSeq != 3 || ack3.DeltaOps[1].ServerSeq != 4 {
		t.Fatalf("unexpected delta catch-up: mode=%s len=%d", ack3.SyncMode, len(ack3.DeltaOps))
	}

	// Force a snapshot & capture authoritative hash before simulated server restart.
	actorBefore, err := mgr.GetOrLoad(context.Background(), "r1", "")
	if err != nil {
		t.Fatalf("get actor before restart: %v", err)
	}
	if _, err := actorBefore.ForceSnapshot(context.Background()); err != nil {
		t.Fatalf("force snapshot: %v", err)
	}
	sumBefore, err := actorBefore.Summary(context.Background())
	if err != nil {
		t.Fatalf("summary before restart: %v", err)
	}

	// 5. Simulate server restart with a brand new RoomManager backed by the same persistent store.
	mgr.Close()
	mgrAfter := room.NewManager(store, cfg)
	defer mgrAfter.Close()

	actorAfter, err := mgrAfter.GetOrLoad(context.Background(), "r1", "")
	if err != nil {
		t.Fatalf("recover room after restart: %v", err)
	}
	sumAfter, err := actorAfter.Summary(context.Background())
	if err != nil {
		t.Fatalf("summary after restart: %v", err)
	}
	if sumAfter.LatestSeq != sumBefore.LatestSeq || sumAfter.StateHash != sumBefore.StateHash {
		t.Fatalf("restart recovery mismatch: before=(seq=%d hash=%s) after=(seq=%d hash=%s)",
			sumBefore.LatestSeq, sumBefore.StateHash, sumAfter.LatestSeq, sumAfter.StateHash)
	}
}
