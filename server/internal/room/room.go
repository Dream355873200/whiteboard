package room

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"sort"
	"sync"
	"time"

	"collab-whiteboard/server/internal/auth"
	"collab-whiteboard/server/internal/protocol"
	"collab-whiteboard/server/internal/storage"
)

// ClientSink abstracts an outbound WebSocket client connection.
type ClientSink interface {
	SessionID() string
	ClientID() string
	Send(msg []byte) bool
	CloseWithReason(code int, reason string)
}

// Config tunes snapshot frequency and catch-up thresholds.
type Config struct {
	SnapshotInterval  int64 // Persist a snapshot every N committed ops (default 100)
	FullSyncThreshold int64 // Use snapshot+delta when client lags behind by more than N ops (default 200)
}

func DefaultConfig() Config {
	return Config{
		SnapshotInterval:  100,
		FullSyncThreshold: 200,
	}
}

type activeClient struct {
	sink     ClientSink
	member   protocol.MemberInfo
	lastSeen time.Time
}

type actorEvent struct {
	kind            string
	sink            ClientSink
	reqID           string
	join            *protocol.JoinRoomPayload
	opSubmit        *protocol.OpSubmitPayload
	syncReq         *protocol.SyncReqPayload
	rawPayload      json.RawMessage
	msgType         protocol.MessageType
	newPasswordHash string
	replyCh         chan any
}

// RoomStateSummary is used by REST endpoints and chaos tests to inspect authoritative room state.
type RoomStateSummary struct {
	RoomID       string                 `json:"roomId"`
	Name         string                 `json:"name"`
	LatestSeq    int64                  `json:"latestSeq"`
	StateHash    string                 `json:"stateHash"`
	ObjectCount  int                    `json:"objectCount"`
	ActiveCount  int                    `json:"activeObjectCount"`
	OnlineCount  int                    `json:"onlineCount"`
	Members      []protocol.MemberInfo  `json:"members"`
	SnapshotSeq  int64                  `json:"lastSnapshotSeq"`
}

// RoomActor owns a single room's authoritative state and processes all room events serially.
type RoomActor struct {
	id              string
	name            string
	passwordHash    string // salted digest; empty means the room is unlocked
	cfg             Config
	store           storage.Store
	engine          *protocol.RoomEngine
	clients         map[string]*activeClient // keyed by clientId
	inbox           chan actorEvent
	stopCh          chan struct{}
	stopOnce        sync.Once
	lastSnapshotSeq int64
}

func newRoomActor(ctx context.Context, meta storage.RoomMeta, store storage.Store, cfg Config) (*RoomActor, error) {
	if cfg.SnapshotInterval <= 0 {
		cfg.SnapshotInterval = 100
	}
	if cfg.FullSyncThreshold <= 0 {
		cfg.FullSyncThreshold = 200
	}

	eng := protocol.NewRoomEngine()
	var snapSeq int64

	// Recovery: load latest snapshot then replay all delta operation logs after snapshotSeq.
	snap, err := store.GetLatestSnapshot(ctx, meta.RoomID)
	if err != nil {
		return nil, fmt.Errorf("load snapshot for %s: %w", meta.RoomID, err)
	}
	if snap != nil {
		eng.RestoreFromSnapshot(snap.State, snap.SnapshotSeq)
		snapSeq = snap.SnapshotSeq
	}

	// Load all operations after snapshot to rebuild exact state.
	// Also load recent operations up to snapshot to hydrate idempotency cache across restarts.
	deltaOps, err := store.ListOperationsAfter(ctx, meta.RoomID, snapSeq)
	if err != nil {
		return nil, fmt.Errorf("load delta ops for %s: %w", meta.RoomID, err)
	}
	for _, op := range deltaOps {
		if err := eng.ReplayCommitted(op); err != nil {
			return nil, fmt.Errorf("replay op seq=%d in %s: %w", op.ServerSeq, meta.RoomID, err)
		}
	}

	// Hydrate idempotency index for ops <= snapSeq (bounded window or full history if small)
	if snapSeq > 0 {
		historyStart := snapSeq - 500
		if historyStart < 0 {
			historyStart = 0
		}
		recentOps, err := store.ListOperationsAfter(ctx, meta.RoomID, historyStart)
		if err == nil {
			for _, op := range recentOps {
				if op.ServerSeq <= snapSeq {
					eng.ProcessedOps[op.OpID] = op.Clone()
				}
			}
		}
	}

	actor := &RoomActor{
		id:              meta.RoomID,
		name:            meta.Name,
		passwordHash:    meta.PasswordHash,
		cfg:             cfg,
		store:           store,
		engine:          eng,
		clients:         make(map[string]*activeClient),
		inbox:           make(chan actorEvent, 1024),
		stopCh:          make(chan struct{}),
		lastSnapshotSeq: snapSeq,
	}
	go actor.run()
	return actor, nil
}

func (r *RoomActor) Stop() {
	r.stopOnce.Do(func() {
		close(r.stopCh)
	})
}

func (r *RoomActor) EnqueueJoin(sink ClientSink, reqID string, payload protocol.JoinRoomPayload) {
	r.enqueue(actorEvent{kind: "join", sink: sink, reqID: reqID, join: &payload})
}

func (r *RoomActor) EnqueueLeave(sink ClientSink) {
	r.enqueue(actorEvent{kind: "leave", sink: sink})
}

func (r *RoomActor) EnqueueOpSubmit(sink ClientSink, reqID string, payload protocol.OpSubmitPayload) {
	r.enqueue(actorEvent{kind: "op_submit", sink: sink, reqID: reqID, opSubmit: &payload})
}

func (r *RoomActor) EnqueueSyncReq(sink ClientSink, reqID string, payload protocol.SyncReqPayload) {
	r.enqueue(actorEvent{kind: "sync_req", sink: sink, reqID: reqID, syncReq: &payload})
}

func (r *RoomActor) EnqueueEphemeral(sink ClientSink, msgType protocol.MessageType, raw json.RawMessage) {
	r.enqueue(actorEvent{kind: "ephemeral", sink: sink, msgType: msgType, rawPayload: raw})
}

func (r *RoomActor) Summary(ctx context.Context) (RoomStateSummary, error) {
	reply := make(chan any, 1)
	ev := actorEvent{kind: "summary", replyCh: reply}
	select {
	case r.inbox <- ev:
	case <-r.stopCh:
		return RoomStateSummary{}, errors.New("room closed")
	case <-ctx.Done():
		return RoomStateSummary{}, ctx.Err()
	}
	select {
	case res := <-reply:
		return res.(RoomStateSummary), nil
	case <-r.stopCh:
		return RoomStateSummary{}, errors.New("room closed")
	case <-ctx.Done():
		return RoomStateSummary{}, ctx.Err()
	}
}

func (r *RoomActor) ForceSnapshot(ctx context.Context) (int64, error) {
	reply := make(chan any, 1)
	ev := actorEvent{kind: "force_snapshot", replyCh: reply}
	select {
	case r.inbox <- ev:
	case <-r.stopCh:
		return 0, errors.New("room closed")
	case <-ctx.Done():
		return 0, ctx.Err()
	}
	select {
	case res := <-reply:
		switch v := res.(type) {
		case error:
			return 0, v
		case int64:
			return v, nil
		default:
			return 0, nil
		}
	case <-ctx.Done():
		return 0, ctx.Err()
	}
}

// SetPasswordSync updates the room password through the actor's serial loop,
// so live joins immediately honour the new digest; the change is persisted here too.
func (r *RoomActor) SetPasswordSync(ctx context.Context, passwordHash string) error {
	reply := make(chan any, 1)
	ev := actorEvent{kind: "set_password", newPasswordHash: passwordHash, replyCh: reply}
	select {
	case r.inbox <- ev:
	case <-r.stopCh:
		return errors.New("room closed")
	case <-ctx.Done():
		return ctx.Err()
	}
	select {
	case res := <-reply:
		if err, ok := res.(error); ok {
			return err
		}
		return nil
	case <-r.stopCh:
		return errors.New("room closed")
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (r *RoomActor) enqueue(ev actorEvent) {
	select {
	case r.inbox <- ev:
	case <-r.stopCh:
	}
}

func (r *RoomActor) run() {
	for {
		select {
		case <-r.stopCh:
			for _, c := range r.clients {
				c.sink.CloseWithReason(1001, "room shutting down")
			}
			return
		case ev := <-r.inbox:
			switch ev.kind {
			case "join":
				r.handleJoin(ev.sink, ev.reqID, *ev.join)
			case "leave":
				r.handleLeave(ev.sink)
			case "op_submit":
				r.handleOpSubmit(ev.sink, ev.reqID, *ev.opSubmit)
			case "sync_req":
				r.handleSyncReq(ev.sink, ev.reqID, *ev.syncReq)
			case "ephemeral":
				r.handleEphemeral(ev.sink, ev.msgType, ev.rawPayload)
			case "summary":
				ev.replyCh <- r.buildSummary()
			case "set_password":
				r.passwordHash = ev.newPasswordHash
				err := r.store.UpdateRoomPassword(context.Background(), r.id, r.passwordHash)
				ev.replyCh <- err
			case "force_snapshot":
				seq, err := r.saveSnapshotSync()
				if err != nil {
					ev.replyCh <- err
				} else {
					ev.replyCh <- seq
				}
			}
		}
	}
}

func (r *RoomActor) handleJoin(sink ClientSink, reqID string, req protocol.JoinRoomPayload) {
	// Access control: locked rooms require the room password even to observe.
	if r.passwordHash != "" && !auth.VerifyPassword(req.Password, r.passwordHash) {
		sink.Send(protocol.MustMarshalEnvelope(protocol.MsgError, r.id, reqID, protocol.ErrorPayload{
			Code:    "WRONG_PASSWORD",
			Message: "房间密码错误，无法加入该房间",
		}))
		return
	}

	clientID := req.ClientID
	if clientID == "" {
		clientID = sink.ClientID()
	}
	userName := req.UserName
	if userName == "" {
		userName = "协作者-" + shortID(clientID)
	}
	color := req.Color
	if color == "" {
		color = "#2563eb"
	}

	// Duplicate connection idempotent replacement: close previous connection for the same clientId.
	if prev, exists := r.clients[clientID]; exists && prev.sink.SessionID() != sink.SessionID() {
		prev.sink.CloseWithReason(4001, "replaced by new connection with same clientId")
	}

	now := time.Now()
	r.clients[clientID] = &activeClient{
		sink: sink,
		member: protocol.MemberInfo{
			ClientID: clientID,
			UserName: userName,
			Color:    color,
			JoinedAt: now.UnixMilli(),
		},
		lastSeen: now,
	}

	syncMode, snap, deltaOps := r.buildCatchUp(req.LastServerSeq)
	members := r.listMembers()

	ack := protocol.JoinAckPayload{
		RoomID:    r.id,
		RoomName:  r.name,
		ServerSeq: r.engine.LatestSeq,
		StateHash: protocol.CanonicalHash(r.engine.State),
		Members:   members,
		SyncMode:  syncMode,
		Snapshot:  snap,
		DeltaOps:  deltaOps,
	}
	sink.Send(protocol.MustMarshalEnvelope(protocol.MsgJoinAck, r.id, reqID, ack))

	// Broadcast updated online member list to everyone.
	r.broadcast(protocol.MustMarshalEnvelope(protocol.MsgRoomMembers, r.id, "", protocol.RoomMembersPayload{
		Members: members,
	}), "")
}

func (r *RoomActor) handleLeave(sink ClientSink) {
	cid := sink.ClientID()
	cur, ok := r.clients[cid]
	if !ok {
		return
	}
	// Guard against stale close from an already-replaced connection.
	if cur.sink.SessionID() != sink.SessionID() {
		return
	}
	delete(r.clients, cid)

	r.broadcast(protocol.MustMarshalEnvelope(protocol.MsgRoomMembers, r.id, "", protocol.RoomMembersPayload{
		Members: r.listMembers(),
	}), "")
	// Clear remote cursor / selection / active draft on disconnect.
	r.broadcast(protocol.MustMarshalEnvelope(protocol.MsgSelectionChange, r.id, "", protocol.SelectionChangePayload{
		ClientID:  cid,
		ObjectIDs: []string{},
	}), cid)
}

func (r *RoomActor) handleOpSubmit(sink ClientSink, reqID string, req protocol.OpSubmitPayload) {
	op := req.Op
	if op.ClientID == "" {
		op.ClientID = sink.ClientID()
	}
	if op.Timestamp == 0 {
		op.Timestamp = time.Now().UnixMilli()
	}

	// Check DB-level idempotency fallback if opId is older than in-memory cache after restart.
	if _, inMem := r.engine.ProcessedOps[op.OpID]; !inMem && op.OpID != "" {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		existing, err := r.store.GetOperationByOpID(ctx, r.id, op.OpID)
		cancel()
		if err == nil && existing != nil {
			r.engine.ProcessedOps[op.OpID] = existing.Clone()
		}
	}

	res, nextObj := r.engine.ValidateAndPreview(op)

	switch res.Status {
	case protocol.StatusIdempotentAck:
		// Re-send original committed operation only to requester as idempotent ACK.
		payload := protocol.OpCommitPayload{
			Op:             *res.CommittedOp,
			AppliedVersion: res.AppliedVersion,
			IdempotentAck:  true,
		}
		sink.Send(protocol.MustMarshalEnvelope(protocol.MsgOpCommit, r.id, reqID, payload))
		return

	case protocol.StatusRejected:
		payload := protocol.OpRejectPayload{
			OpID:           op.OpID,
			ObjectID:       op.ObjectID,
			Reason:         res.RejectReason,
			CurrentVersion: res.CurrentVersion,
			Message:        res.Message,
		}
		sink.Send(protocol.MustMarshalEnvelope(protocol.MsgOpReject, r.id, reqID, payload))
		return

	case protocol.StatusCommitted:
		// Write-ahead persistence with bounded retry & automatic sequence self-healing.
		// If a previous DB write timed out on the Go side after committing on MySQL, MySQL returns
		// ErrSequenceConflict on PRIMARY(room_id, server_seq). We recover by replaying missing
		// committed rows from storage and re-evaluating the operation at the updated sequence.
		var err error
		for attempt := 0; attempt < 3; attempt++ {
			if attempt > 0 {
				time.Sleep(time.Duration(200*attempt) * time.Millisecond)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
			err = r.store.AppendOperation(ctx, r.id, *res.CommittedOp)
			cancel()
			if err == nil || errors.Is(err, storage.ErrDuplicateOpID) {
				break
			}
			if errors.Is(err, storage.ErrSequenceConflict) {
				log.Printf("[room %s] detected PRIMARY sequence conflict at seq=%d; self-healing from storage...", r.id, res.CommittedOp.ServerSeq)
				if healErr := r.resyncFromStorage(); healErr != nil {
					log.Printf("[room %s] self-heal failed: %v", r.id, healErr)
					err = healErr
					break
				}
				// Re-evaluate op against healed state (handles both already-committed opId and new nextSeq).
				res, nextObj = r.engine.ValidateAndPreview(op)
				if res.Status == protocol.StatusIdempotentAck {
					sink.Send(protocol.MustMarshalEnvelope(protocol.MsgOpCommit, r.id, reqID, protocol.OpCommitPayload{
						Op:             *res.CommittedOp,
						AppliedVersion: res.AppliedVersion,
						IdempotentAck:  true,
					}))
					return
				}
				if res.Status == protocol.StatusRejected {
					sink.Send(protocol.MustMarshalEnvelope(protocol.MsgOpReject, r.id, reqID, protocol.OpRejectPayload{
						OpID:           op.OpID,
						ObjectID:       op.ObjectID,
						Reason:         res.RejectReason,
						CurrentVersion: res.CurrentVersion,
						Message:        res.Message,
					}))
					return
				}
				continue
			}
			log.Printf("[room %s] persist attempt %d failed seq=%d: %v", r.id, attempt+1, res.CommittedOp.ServerSeq, err)
		}
		if err != nil {
			if errors.Is(err, storage.ErrDuplicateOpID) {
				// Fallback idempotency race safety
				ctx2, cancel2 := context.WithTimeout(context.Background(), 2*time.Second)
				existing, _ := r.store.GetOperationByOpID(ctx2, r.id, op.OpID)
				cancel2()
				if existing != nil {
					r.engine.ProcessedOps[op.OpID] = existing.Clone()
					sink.Send(protocol.MustMarshalEnvelope(protocol.MsgOpCommit, r.id, reqID, protocol.OpCommitPayload{
						Op:            *existing,
						IdempotentAck: true,
					}))
					return
				}
			}
			log.Printf("[room %s] persist op seq=%d FAILED after retries: %v", r.id, res.CommittedOp.ServerSeq, err)
			sink.Send(protocol.MustMarshalEnvelope(protocol.MsgError, r.id, reqID, protocol.ErrorPayload{
				Code:    "STORAGE_ERROR",
				Message: "服务端持久化失败，请重试",
			}))
			return
		}

		// Commit in memory and broadcast ordered OP_COMMIT to all room clients.
		r.engine.CommitPreviewed(res, nextObj)

		commitMsg := protocol.MustMarshalEnvelope(protocol.MsgOpCommit, r.id, "", protocol.OpCommitPayload{
			Op:               *res.CommittedOp,
			AppliedVersion:   res.AppliedVersion,
			ConflictResolved: res.ConflictResolved,
			ConflictNote:     res.ConflictNote,
		})
		r.broadcast(commitMsg, "")

		// Periodic async snapshot every SnapshotInterval ops.
		if r.engine.LatestSeq-r.lastSnapshotSeq >= r.cfg.SnapshotInterval {
			r.triggerAsyncSnapshot()
		}
	}
}

func (r *RoomActor) handleSyncReq(sink ClientSink, reqID string, req protocol.SyncReqPayload) {
	syncMode, snap, deltaOps := r.buildCatchUp(req.LastServerSeq)
	resp := protocol.SyncRespPayload{
		SyncMode:  syncMode,
		Snapshot:  snap,
		DeltaOps:  deltaOps,
		LatestSeq: r.engine.LatestSeq,
		StateHash: protocol.CanonicalHash(r.engine.State),
	}
	sink.Send(protocol.MustMarshalEnvelope(protocol.MsgSyncResp, r.id, reqID, resp))
}

func (r *RoomActor) handleEphemeral(sink ClientSink, msgType protocol.MessageType, raw json.RawMessage) {
	cid := sink.ClientID()
	member, ok := r.clients[cid]
	if !ok {
		return
	}
	member.lastSeen = time.Now()

	// Enrich ephemeral messages with server-known userName/color where applicable.
	switch msgType {
	case protocol.MsgCursorMove:
		var p protocol.CursorMovePayload
		if json.Unmarshal(raw, &p) == nil {
			p.ClientID = cid
			p.UserName = member.member.UserName
			p.Color = member.member.Color
			r.broadcast(protocol.MustMarshalEnvelope(msgType, r.id, "", p), cid)
		}
	case protocol.MsgStrokeDraft:
		var p protocol.StrokeDraftPayload
		if json.Unmarshal(raw, &p) == nil {
			p.ClientID = cid
			p.UserName = member.member.UserName
			r.broadcast(protocol.MustMarshalEnvelope(msgType, r.id, "", p), cid)
		}
	case protocol.MsgEraseDraft:
		var p protocol.EraseDraftPayload
		if json.Unmarshal(raw, &p) == nil {
			p.ClientID = cid
			p.UserName = member.member.UserName
			r.broadcast(protocol.MustMarshalEnvelope(msgType, r.id, "", p), cid)
		}
	case protocol.MsgSelectionChange:
		var p protocol.SelectionChangePayload
		if json.Unmarshal(raw, &p) == nil {
			p.ClientID = cid
			p.UserName = member.member.UserName
			p.Color = member.member.Color
			r.broadcast(protocol.MustMarshalEnvelope(msgType, r.id, "", p), cid)
		}
	}
}

func (r *RoomActor) buildCatchUp(lastServerSeq int64) (string, *protocol.SnapshotData, []protocol.Operation) {
	latest := r.engine.LatestSeq
	if lastServerSeq < 0 {
		lastServerSeq = 0
	}

	// Already up-to-date
	if lastServerSeq >= latest {
		if lastServerSeq == 0 {
			snap := &protocol.SnapshotData{
				SnapshotSeq: 0,
				State:       protocol.NewBoardState(),
				StateHash:   protocol.CanonicalHash(protocol.NewBoardState()),
			}
			return "FULL", snap, []protocol.Operation{}
		}
		return "DELTA", nil, []protocol.Operation{}
	}

	gap := latest - lastServerSeq
	// Use FULL snapshot mode for fresh joiners (seq==0) or lagging reconnectors exceeding threshold.
	if lastServerSeq == 0 || gap > r.cfg.FullSyncThreshold {
		snap := &protocol.SnapshotData{
			SnapshotSeq: latest,
			State:       r.engine.State.Clone(),
			StateHash:   protocol.CanonicalHash(r.engine.State),
		}
		return "FULL", snap, []protocol.Operation{}
	}

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	ops, err := r.store.ListOperationsAfter(ctx, r.id, lastServerSeq)
	cancel()
	if err != nil {
		// Fall back safely to full snapshot
		snap := &protocol.SnapshotData{
			SnapshotSeq: latest,
			State:       r.engine.State.Clone(),
			StateHash:   protocol.CanonicalHash(r.engine.State),
		}
		return "FULL", snap, []protocol.Operation{}
	}
	return "DELTA", nil, ops
}

func (r *RoomActor) triggerAsyncSnapshot() {
	seq := r.engine.LatestSeq
	stateCopy := r.engine.State.Clone()
	hash := protocol.CanonicalHash(stateCopy)
	r.lastSnapshotSeq = seq

	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		err := r.store.SaveSnapshot(ctx, r.id, protocol.SnapshotData{
			SnapshotSeq: seq,
			State:       stateCopy,
			StateHash:   hash,
		})
		if err != nil {
			log.Printf("[room %s] async snapshot seq=%d failed: %v", r.id, seq, err)
		}
	}()
}

func (r *RoomActor) saveSnapshotSync() (int64, error) {
	seq := r.engine.LatestSeq
	stateCopy := r.engine.State.Clone()
	hash := protocol.CanonicalHash(stateCopy)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	if err := r.store.SaveSnapshot(ctx, r.id, protocol.SnapshotData{
		SnapshotSeq: seq,
		State:       stateCopy,
		StateHash:   hash,
	}); err != nil {
		return 0, err
	}
	r.lastSnapshotSeq = seq
	return seq, nil
}

// resyncFromStorage catches up in-memory state with any already-persisted rows above LatestSeq.
// Prevents permanent room deadlock if a prior DB write committed after client-side timeout.
func (r *RoomActor) resyncFromStorage() error {
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	ops, err := r.store.ListOperationsAfter(ctx, r.id, r.engine.LatestSeq)
	if err != nil {
		return err
	}
	for _, committed := range ops {
		if err := r.engine.ReplayCommitted(committed); err != nil {
			return err
		}
		// Broadcast healed ops so online clients stay aligned with storage.
		r.broadcast(protocol.MustMarshalEnvelope(protocol.MsgOpCommit, r.id, "", protocol.OpCommitPayload{
			Op: committed,
		}), "")
	}
	return nil
}

func (r *RoomActor) broadcast(msg []byte, excludeClientID string) {
	for cid, client := range r.clients {
		if excludeClientID != "" && cid == excludeClientID {
			continue
		}
		client.sink.Send(msg)
	}
}

func (r *RoomActor) listMembers() []protocol.MemberInfo {
	members := make([]protocol.MemberInfo, 0, len(r.clients))
	for _, c := range r.clients {
		members = append(members, c.member)
	}
	sort.Slice(members, func(i, j int) bool {
		if members[i].JoinedAt == members[j].JoinedAt {
			return members[i].ClientID < members[j].ClientID
		}
		return members[i].JoinedAt < members[j].JoinedAt
	})
	return members
}

func (r *RoomActor) buildSummary() RoomStateSummary {
	active := 0
	for _, o := range r.engine.State.Objects {
		if !o.Deleted {
			active++
		}
	}
	members := r.listMembers()
	return RoomStateSummary{
		RoomID:      r.id,
		Name:        r.name,
		LatestSeq:   r.engine.LatestSeq,
		StateHash:   protocol.CanonicalHash(r.engine.State),
		ObjectCount: len(r.engine.State.Objects),
		ActiveCount: active,
		OnlineCount: len(members),
		Members:     members,
		SnapshotSeq: r.lastSnapshotSeq,
	}
}

func shortID(id string) string {
	if len(id) <= 6 {
		return id
	}
	return id[:6]
}
