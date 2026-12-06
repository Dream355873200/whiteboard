package room_test

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
	"time"

	"collab-whiteboard/server/internal/auth"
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

func readEnvelope(t *testing.T, sink *stubSink) protocol.Envelope {
	t.Helper()
	select {
	case raw := <-sink.msgs:
		var env protocol.Envelope
		if err := json.Unmarshal(raw, &env); err != nil {
			t.Fatalf("decode envelope: %v", err)
		}
		return env
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for room reply")
		return protocol.Envelope{}
	}
}

func TestRoomPasswordAccessControl(t *testing.T) {
	store := storage.NewMemoryStore()
	mgr := room.NewManager(store, room.DefaultConfig())
	defer mgr.Close()

	ctx := context.Background()
	hash, err := auth.HashNewPassword("secret")
	if err != nil {
		t.Fatalf("hash: %v", err)
	}
	if _, err := mgr.CreateRoom(ctx, "pw-room", "Password Room", hash); err != nil {
		t.Fatalf("create room: %v", err)
	}
	actor, err := mgr.GetOrLoad(ctx, "pw-room", "")
	if err != nil {
		t.Fatalf("load actor: %v", err)
	}

	// 1) Wrong password must be rejected with WRONG_PASSWORD and not admitted.
	sink := &stubSink{sessionID: "s1", clientID: "c1", msgs: make(chan []byte, 32)}
	actor.EnqueueJoin(sink, "j1", protocol.JoinRoomPayload{ClientID: "c1", Password: "wrong"})
	env := readEnvelope(t, sink)
	if env.Type != protocol.MsgError {
		t.Fatalf("expected ERROR for wrong password, got %s", env.Type)
	}
	var errPayload protocol.ErrorPayload
	_ = json.Unmarshal(env.Payload, &errPayload)
	if errPayload.Code != "WRONG_PASSWORD" {
		t.Fatalf("expected WRONG_PASSWORD code, got %s", errPayload.Code)
	}
	sum, _ := actor.Summary(ctx)
	if sum.OnlineCount != 0 {
		t.Fatalf("rejected join must not register the client, online=%d", sum.OnlineCount)
	}

	// 2) Correct password is admitted.
	actor.EnqueueJoin(sink, "j2", protocol.JoinRoomPayload{ClientID: "c1", Password: "secret"})
	env = readEnvelope(t, sink)
	if env.Type != protocol.MsgJoinAck {
		t.Fatalf("expected JOIN_ACK for correct password, got %s", env.Type)
	}

	// 3) Changing the password of a locked room requires the old one.
	if err := mgr.SetRoomPassword(ctx, "pw-room", "nope", "newsecret"); !errors.Is(err, auth.ErrWrongPassword) {
		t.Fatalf("expected ErrWrongPassword, got %v", err)
	}

	// 4) With the old password, the change applies to the live actor immediately.
	if err := mgr.SetRoomPassword(ctx, "pw-room", "secret", "newsecret"); err != nil {
		t.Fatalf("set password: %v", err)
	}
	sink2 := &stubSink{sessionID: "s2", clientID: "c2", msgs: make(chan []byte, 32)}
	actor.EnqueueJoin(sink2, "j3", protocol.JoinRoomPayload{ClientID: "c2", Password: "secret"})
	if env = readEnvelope(t, sink2); env.Type != protocol.MsgError {
		t.Fatalf("old password must stop working after change, got %s", env.Type)
	}
	actor.EnqueueJoin(sink2, "j4", protocol.JoinRoomPayload{ClientID: "c2", Password: "newsecret"})
	if env = readEnvelope(t, sink2); env.Type != protocol.MsgJoinAck {
		t.Fatalf("new password must work right away, got %s", env.Type)
	}

	// 5) Verify REST helper agrees with the actor state.
	if ok, _ := mgr.VerifyRoomPassword(ctx, "pw-room", "newsecret"); !ok {
		t.Fatal("VerifyRoomPassword should accept the new password")
	}
	if ok, _ := mgr.VerifyRoomPassword(ctx, "pw-room", "secret"); ok {
		t.Fatal("VerifyRoomPassword should reject the old password")
	}

	// 6) Removing the password re-opens the room.
	if err := mgr.SetRoomPassword(ctx, "pw-room", "newsecret", ""); err != nil {
		t.Fatalf("remove password: %v", err)
	}
	sink3 := &stubSink{sessionID: "s3", clientID: "c3", msgs: make(chan []byte, 32)}
	actor.EnqueueJoin(sink3, "j5", protocol.JoinRoomPayload{ClientID: "c3"})
	if env = readEnvelope(t, sink3); env.Type != protocol.MsgJoinAck {
		t.Fatalf("unlocked room must admit passwordless joins, got %s", env.Type)
	}

	// 7) Claim semantics: an unlocked room is locked by whoever sets a password first.
	if err := mgr.SetRoomPassword(ctx, "pw-room", "", "claim"); err != nil {
		t.Fatalf("claim password: %v", err)
	}
	if err := mgr.DeleteRoom(ctx, "pw-room", "wrong"); !errors.Is(err, auth.ErrWrongPassword) {
		t.Fatalf("delete without password must fail, got %v", err)
	}
	if err := mgr.DeleteRoom(ctx, "pw-room", "claim"); err != nil {
		t.Fatalf("delete with owner password: %v", err)
	}
	if _, err := store.GetRoom(ctx, "pw-room"); !errors.Is(err, storage.ErrRoomNotFound) {
		t.Fatalf("room data must be purged, got %v", err)
	}
}
