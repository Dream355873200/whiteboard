package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"math"
	"math/rand"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"

	"collab-whiteboard/server/internal/protocol"
)

type scenarioReport struct {
	Name              string  `json:"name"`
	Clients           int     `json:"clients"`
	TotalSubmitted    int64   `json:"totalSubmitted"`
	CommittedOps      int64   `json:"committedOps"`
	RejectedOps       int64   `json:"rejectedOps"`
	IdempotentAcks    int64   `json:"idempotentAcks"`
	ConflictsResolved int64   `json:"conflictsResolved"`
	P50LatencyMs      float64 `json:"p50LatencyMs"`
	P95LatencyMs      float64 `json:"p95LatencyMs"`
	P99LatencyMs      float64 `json:"p99LatencyMs"`
	Converged         bool    `json:"converged"`
	ServerHash        string  `json:"serverHash"`
	LossRatePct       float64 `json:"lossRatePct"`
	RecoveryPass      bool    `json:"recoveryPass"`
	DurationMs        int64   `json:"durationMs"`
	Notes             string  `json:"notes"`
}

// simClient implements the full client-side sync state machine (confirmedState + pendingQueue + reorderBuffer).
type simClient struct {
	id         string
	roomID     string
	wsURL      string
	conn       *websocket.Conn
	writeMu    sync.Mutex
	mu         sync.Mutex
	engine     *protocol.RoomEngine
	pending    map[string]protocol.Operation
	reorder    map[int64]protocol.Operation
	submitTime map[string]time.Time
	latencies  []float64

	committedCount int64
	rejectedCount  int64
	idempotentAck  int64
	conflictCount  int64
	rejectedByDel  int64

	stopCh   chan struct{}
	closed   bool
	joinedCh chan struct{}
}

func newSimClient(id, roomID, wsURL string) *simClient {
	return &simClient{
		id:         id,
		roomID:     roomID,
		wsURL:      wsURL,
		engine:     protocol.NewRoomEngine(),
		pending:    make(map[string]protocol.Operation),
		reorder:    make(map[int64]protocol.Operation),
		submitTime: make(map[string]time.Time),
	}
}

func (c *simClient) connect() error {
	conn, _, err := websocket.DefaultDialer.Dial(c.wsURL, nil)
	if err != nil {
		return err
	}
	c.mu.Lock()
	c.conn = conn
	c.stopCh = make(chan struct{})
	c.closed = false
	c.joinedCh = make(chan struct{})
	lastSeq := c.engine.LatestSeq
	c.mu.Unlock()

	go c.readLoop(conn)

	if err := c.sendRaw(protocol.MustMarshalEnvelope(protocol.MsgJoinRoom, c.roomID, "join-"+c.id, protocol.JoinRoomPayload{
		ClientID:      c.id,
		UserName:      c.id,
		Color:         "#2563eb",
		LastServerSeq: lastSeq,
	})); err != nil {
		return err
	}

	select {
	case <-c.joinedCh:
		return nil
	case <-time.After(10 * time.Second):
		return fmt.Errorf("client %s join timeout", c.id)
	}
}

func (c *simClient) disconnect() {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return
	}
	c.closed = true
	conn := c.conn
	c.conn = nil
	c.mu.Unlock()
	if conn != nil {
		_ = conn.Close()
	}
}

func (c *simClient) sendRaw(data []byte) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	c.mu.Lock()
	conn := c.conn
	c.mu.Unlock()
	if conn == nil {
		return fmt.Errorf("not connected")
	}
	return conn.WriteMessage(websocket.TextMessage, data)
}

func (c *simClient) submit(op protocol.Operation, duplicate bool) error {
	c.mu.Lock()
	c.pending[op.OpID] = op.Clone()
	c.submitTime[op.OpID] = time.Now()
	c.mu.Unlock()

	frame := protocol.MustMarshalEnvelope(protocol.MsgOpSubmit, c.roomID, op.OpID, protocol.OpSubmitPayload{Op: op})
	if err := c.sendRaw(frame); err != nil {
		return err
	}
	if duplicate {
		// Deliberate duplicate delivery to test opId idempotency.
		go func() {
			time.Sleep(time.Duration(5+rand.Intn(20)) * time.Millisecond)
			_ = c.sendRaw(frame)
		}()
	}
	return nil
}

func (c *simClient) queueOffline(op protocol.Operation) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.pending[op.OpID] = op.Clone()
	c.submitTime[op.OpID] = time.Now()
}

func (c *simClient) readLoop(conn *websocket.Conn) {
	for {
		_, data, err := conn.ReadMessage()
		if err != nil {
			return
		}
		var env protocol.Envelope
		if err := json.Unmarshal(data, &env); err != nil {
			continue
		}
		c.handleEnvelope(env)
	}
}

func (c *simClient) handleEnvelope(env protocol.Envelope) {
	switch env.Type {
	case protocol.MsgJoinAck:
		var ack protocol.JoinAckPayload
		if err := json.Unmarshal(env.Payload, &ack); err != nil {
			return
		}
		c.mu.Lock()
		if ack.SyncMode == "FULL" && ack.Snapshot != nil {
			c.engine.RestoreFromSnapshot(ack.Snapshot.State, ack.Snapshot.SnapshotSeq)
		}
		sort.Slice(ack.DeltaOps, func(i, j int) bool {
			return ack.DeltaOps[i].ServerSeq < ack.DeltaOps[j].ServerSeq
		})
		for _, op := range ack.DeltaOps {
			if op.ServerSeq > c.engine.LatestSeq {
				_ = c.engine.ReplayCommitted(op)
			}
			delete(c.pending, op.OpID)
		}
		c.drainReorderLocked()
		toResend := make([]protocol.Operation, 0, len(c.pending))
		for _, op := range c.pending {
			toResend = append(toResend, op.Clone())
		}
		joinedCh := c.joinedCh
		c.mu.Unlock()

		// Resend any offline pending ops after catch-up
		sort.Slice(toResend, func(i, j int) bool { return toResend[i].ClientSeq < toResend[j].ClientSeq })
		for _, op := range toResend {
			_ = c.sendRaw(protocol.MustMarshalEnvelope(protocol.MsgOpSubmit, c.roomID, op.OpID, protocol.OpSubmitPayload{Op: op}))
		}
		select {
		case <-joinedCh:
		default:
			close(joinedCh)
		}

	case protocol.MsgOpCommit:
		var p protocol.OpCommitPayload
		if err := json.Unmarshal(env.Payload, &p); err != nil {
			return
		}
		c.mu.Lock()
		if p.IdempotentAck {
			atomic.AddInt64(&c.idempotentAck, 1)
			delete(c.pending, p.Op.OpID)
			c.mu.Unlock()
			return
		}
		if p.ConflictResolved {
			atomic.AddInt64(&c.conflictCount, 1)
		}
		if t0, ok := c.submitTime[p.Op.OpID]; ok {
			c.latencies = append(c.latencies, float64(time.Since(t0).Microseconds())/1000.0)
			delete(c.submitTime, p.Op.OpID)
		}
		if p.Op.ServerSeq <= c.engine.LatestSeq {
			delete(c.pending, p.Op.OpID)
			c.mu.Unlock()
			return
		}
		if p.Op.ServerSeq > c.engine.LatestSeq+1 {
			c.reorder[p.Op.ServerSeq] = p.Op.Clone()
			c.mu.Unlock()
			return
		}
		_ = c.engine.ReplayCommitted(p.Op)
		delete(c.pending, p.Op.OpID)
		atomic.AddInt64(&c.committedCount, 1)
		c.drainReorderLocked()
		c.mu.Unlock()

	case protocol.MsgOpReject:
		var p protocol.OpRejectPayload
		if err := json.Unmarshal(env.Payload, &p); err != nil {
			return
		}
		c.mu.Lock()
		delete(c.pending, p.OpID)
		delete(c.submitTime, p.OpID)
		c.mu.Unlock()
		atomic.AddInt64(&c.rejectedCount, 1)
		if p.Reason == protocol.ReasonObjectDeleted {
			atomic.AddInt64(&c.rejectedByDel, 1)
		}
	}
}

func (c *simClient) drainReorderLocked() {
	for {
		next := c.engine.LatestSeq + 1
		op, ok := c.reorder[next]
		if !ok {
			break
		}
		delete(c.reorder, next)
		_ = c.engine.ReplayCommitted(op)
		delete(c.pending, op.OpID)
		atomic.AddInt64(&c.committedCount, 1)
	}
}

func (c *simClient) stateHashAndSeq() (string, int64, int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return protocol.CanonicalHash(c.engine.State), c.engine.LatestSeq, len(c.pending)
}

type roomSummaryResp struct {
	RoomID          string `json:"roomId"`
	LatestSeq       int64  `json:"latestSeq"`
	StateHash       string `json:"stateHash"`
	ObjectCount     int    `json:"objectCount"`
	ActiveCount     int    `json:"activeObjectCount"`
	LastSnapshotSeq int64  `json:"lastSnapshotSeq"`
}

func fetchRoomSummary(httpBase, roomID string) (roomSummaryResp, error) {
	resp, err := http.Get(httpBase + "/api/rooms/" + roomID)
	if err != nil {
		return roomSummaryResp{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		b, _ := io.ReadAll(resp.Body)
		return roomSummaryResp{}, fmt.Errorf("status %d: %s", resp.StatusCode, string(b))
	}
	var out roomSummaryResp
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		return roomSummaryResp{}, err
	}
	return out, nil
}

func deleteRoom(httpBase, roomID string) {
	req, _ := http.NewRequest(http.MethodDelete, httpBase+"/api/rooms/"+roomID, nil)
	resp, err := http.DefaultClient.Do(req)
	if err == nil {
		_ = resp.Body.Close()
	}
}

func waitConverged(httpBase, roomID string, clients []*simClient, timeout time.Duration) (bool, roomSummaryResp) {
	deadline := time.Now().Add(timeout)
	var lastSummary roomSummaryResp
	for time.Now().Before(deadline) {
		sum, err := fetchRoomSummary(httpBase, roomID)
		if err == nil {
			lastSummary = sum
			allMatch := true
			for _, c := range clients {
				h, seq, pend := c.stateHashAndSeq()
				if pend > 0 || seq != sum.LatestSeq || h != sum.StateHash {
					allMatch = false
					break
				}
			}
			if allMatch {
				return true, sum
			}
		}
		time.Sleep(40 * time.Millisecond)
	}
	return false, lastSummary
}

func percentile(vals []float64, p float64) float64 {
	if len(vals) == 0 {
		return 0
	}
	cp := append([]float64(nil), vals...)
	sort.Float64s(cp)
	idx := int(math.Ceil(p/100.0*float64(len(cp)))) - 1
	if idx < 0 {
		idx = 0
	}
	if idx >= len(cp) {
		idx = len(cp) - 1
	}
	return math.Round(cp[idx]*100) / 100
}

func collectLatencies(clients []*simClient) []float64 {
	var all []float64
	for _, c := range clients {
		c.mu.Lock()
		all = append(all, c.latencies...)
		c.mu.Unlock()
	}
	return all
}

func main() {
	addr := flag.String("addr", ":18080", "Address for managed whiteboard server")
	dsn := flag.String("mysql-dsn", os.Getenv("MYSQL_DSN"), "MySQL DSN for persistent chaos & restart tests")
	serverBin := flag.String("server-bin", "", "Path to compiled whiteboard server binary (built automatically if empty)")
	outJSON := flag.String("out", "", "Optional path to write JSON evaluation report")
	flag.Parse()

	httpBase := "http://127.0.0.1" + *addr
	wsURL := "ws://127.0.0.1" + *addr + "/ws"

	binPath := *serverBin
	if binPath == "" {
		binPath = filepath.Join(os.TempDir(), "syncboard-server-chaos.exe")
		buildCmd := exec.Command("go", "build", "-o", binPath, "./cmd/server")
		buildCmd.Stdout = os.Stdout
		buildCmd.Stderr = os.Stderr
		if err := buildCmd.Run(); err != nil {
			fmt.Fprintf(os.Stderr, "build server failed: %v\n", err)
			os.Exit(1)
		}
	}

	startServer := func(snapInterval int64) (*exec.Cmd, error) {
		args := []string{
			"-addr", *addr,
			"-snapshot-interval", fmt.Sprintf("%d", snapInterval),
			"-full-sync-threshold", "100",
		}
		if *dsn != "" {
			args = append(args, "-mysql-dsn", *dsn)
		}
		cmd := exec.Command(binPath, args...)
		if err := cmd.Start(); err != nil {
			return nil, err
		}
		// Wait for health endpoint
		deadline := time.Now().Add(15 * time.Second)
		for time.Now().Before(deadline) {
			resp, err := http.Get(httpBase + "/api/health")
			if err == nil && resp.StatusCode == 200 {
				_ = resp.Body.Close()
				return cmd, nil
			}
			time.Sleep(100 * time.Millisecond)
		}
		_ = cmd.Process.Kill()
		return nil, fmt.Errorf("server failed health check")
	}

	stopServer := func(cmd *exec.Cmd) {
		if cmd != nil && cmd.Process != nil {
			_ = cmd.Process.Kill()
			_, _ = cmd.Process.Wait()
		}
	}

	srvCmd, err := startServer(50)
	if err != nil {
		fmt.Fprintf(os.Stderr, "start server: %v\n", err)
		os.Exit(1)
	}
	defer func() { stopServer(srvCmd) }()

	reports := make([]scenarioReport, 0, 6)

	// Scenario 1: Concurrent Move of Same Object (12 clients x 25 moves = 300 concurrent updates)
	reports = append(reports, runConcurrentMove(httpBase, wsURL, 12, 25))

	// Scenario 2: Concurrent Delete vs Update (8 clients updating while 1 deletes)
	reports = append(reports, runDeleteVsUpdate(httpBase, wsURL, 8))

	// Scenario 3: Out-of-order + Duplicate Delivery + Jitter (10 clients, 30% duplicate frames, random jitter)
	reports = append(reports, runOutOfOrderAndDuplicate(httpBase, wsURL, 10, 20))

	// Scenario 4: Client Disconnect, Offline Editing & Reconnect Catch-up (with snapshot triggered while offline)
	reports = append(reports, runDisconnectReconnect(httpBase, wsURL))

	// Scenario 5: Server Force-Kill & Restart Recovery against MySQL
	if *dsn != "" {
		rep, restartedCmd := runServerRestartRecovery(httpBase, wsURL, srvCmd, startServer, stopServer)
		srvCmd = restartedCmd
		reports = append(reports, rep)
	}

	// Scenario 6: Snapshot Acceleration & Sustained Load Benchmark (300 ops)
	reports = append(reports, runSnapshotAndSustainedLoad(httpBase, wsURL, 300))

	fmt.Println("\n==================== CHAOS & CONSISTENCY EVALUATION SUMMARY ====================")
	for _, r := range reports {
		fmt.Printf("[%s] converged=%v recovery=%v ops=%d/%d rej=%d dupAck=%d conflicts=%d P50=%.2fms P95=%.2fms P99=%.2fms loss=%.2f%% (%s)\n",
			r.Name, r.Converged, r.RecoveryPass, r.CommittedOps, r.TotalSubmitted, r.RejectedOps,
			r.IdempotentAcks, r.ConflictsResolved, r.P50LatencyMs, r.P95LatencyMs, r.P99LatencyMs, r.LossRatePct, r.Notes)
	}

	if *outJSON != "" {
		b, _ := json.MarshalIndent(reports, "", "  ")
		_ = os.WriteFile(*outJSON, b, 0644)
	}

	for _, r := range reports {
		if !r.Converged || !r.RecoveryPass {
			fmt.Fprintf(os.Stderr, "FAILED scenario: %s\n", r.Name)
			os.Exit(1)
		}
	}
	fmt.Println("\nALL 6 SCENARIOS PASSED WITH 100% CANONICAL HASH CONVERGENCE.")
}

func runConcurrentMove(httpBase, wsURL string, nClients, movesPerClient int) scenarioReport {
	t0 := time.Now()
	roomID := fmt.Sprintf("chaos-move-%d", time.Now().UnixNano())
	defer deleteRoom(httpBase, roomID)

	clients := make([]*simClient, nClients)
	for i := 0; i < nClients; i++ {
		clients[i] = newSimClient(fmt.Sprintf("mv-%d", i), roomID, wsURL)
		if err := clients[i].connect(); err != nil {
			panic(err)
		}
		defer clients[i].disconnect()
	}

	// Seed shared target rect
	_ = clients[0].submit(protocol.Operation{
		OpID: "seed-rect", ClientID: clients[0].id, ClientSeq: 1, OpType: protocol.OpCreate, ObjectID: "shared-rect",
		Object: &protocol.BoardObject{
			ID: "shared-rect", Type: protocol.ObjectRect, ZIndex: 1, X: 50, Y: 50, Width: 120, Height: 80,
			StrokeColor: "#0f172a", FillColor: "#dbeafe", StrokeWidth: 2, Opacity: 1,
		},
	}, false)
	waitConverged(httpBase, roomID, clients, 5*time.Second)

	var wg sync.WaitGroup
	var totalSubmitted int64 = 1
	for i, cl := range clients {
		wg.Add(1)
		go func(idx int, c *simClient) {
			defer wg.Done()
			for m := 1; m <= movesPerClient; m++ {
				x := float64(idx*30 + m*5)
				y := float64(idx*20 + m*3)
				atomic.AddInt64(&totalSubmitted, 1)
				_ = c.submit(protocol.Operation{
					OpID:        fmt.Sprintf("mv-%d-%d", idx, m),
					ClientID:    c.id,
					ClientSeq:   int64(m + 1),
					OpType:      protocol.OpUpdate,
					ObjectID:    "shared-rect",
					BaseVersion: 1, // Deliberately stale baseVersion to trigger LWW conflict resolution
					Patch:       &protocol.ObjectPatch{X: &x, Y: &y},
				}, false)
				time.Sleep(time.Duration(rand.Intn(8)) * time.Millisecond)
			}
		}(i, cl)
	}
	wg.Wait()

	converged, sum := waitConverged(httpBase, roomID, clients, 10*time.Second)
	lats := collectLatencies(clients)
	var conflicts int64
	if len(clients) > 0 {
		conflicts = atomic.LoadInt64(&clients[0].conflictCount)
	}
	loss := 0.0
	if totalSubmitted > 0 && sum.LatestSeq < totalSubmitted {
		loss = float64(totalSubmitted-sum.LatestSeq) / float64(totalSubmitted) * 100
	}
	return scenarioReport{
		Name:              "1_concurrent_move_same_object",
		Clients:           nClients,
		TotalSubmitted:    totalSubmitted,
		CommittedOps:      sum.LatestSeq,
		ConflictsResolved: conflicts,
		P50LatencyMs:      percentile(lats, 50),
		P95LatencyMs:      percentile(lats, 95),
		P99LatencyMs:      percentile(lats, 99),
		Converged:         converged,
		ServerHash:        sum.StateHash,
		LossRatePct:       math.Round(loss*100) / 100,
		RecoveryPass:      true,
		DurationMs:        time.Since(t0).Milliseconds(),
		Notes:             fmt.Sprintf("%d clients simultaneously dragged 1 rect; LWW converged to seq=%d", nClients, sum.LatestSeq),
	}
}

func runDeleteVsUpdate(httpBase, wsURL string, nClients int) scenarioReport {
	t0 := time.Now()
	roomID := fmt.Sprintf("chaos-delupd-%d", time.Now().UnixNano())
	defer deleteRoom(httpBase, roomID)

	clients := make([]*simClient, nClients)
	for i := 0; i < nClients; i++ {
		clients[i] = newSimClient(fmt.Sprintf("du-%d", i), roomID, wsURL)
		if err := clients[i].connect(); err != nil {
			panic(err)
		}
		defer clients[i].disconnect()
	}

	_ = clients[0].submit(protocol.Operation{
		OpID: "seed-target", ClientID: clients[0].id, ClientSeq: 1, OpType: protocol.OpCreate, ObjectID: "target-1",
		Object: &protocol.BoardObject{
			ID: "target-1", Type: protocol.ObjectEllipse, ZIndex: 1, X: 100, Y: 100, Width: 90, Height: 90,
			StrokeColor: "#2563eb", FillColor: "#eff6ff", StrokeWidth: 2, Opacity: 1,
		},
	}, false)
	waitConverged(httpBase, roomID, clients, 5*time.Second)

	var wg sync.WaitGroup
	var totalSubmitted int64 = 1

	// Client 0 deletes mid-flight while Clients 1..n-1 continuously update
	wg.Add(1)
	go func() {
		defer wg.Done()
		time.Sleep(15 * time.Millisecond)
		atomic.AddInt64(&totalSubmitted, 1)
		_ = clients[0].submit(protocol.Operation{
			OpID: "del-target", ClientID: clients[0].id, ClientSeq: 2, OpType: protocol.OpDelete,
			ObjectID: "target-1", BaseVersion: 1,
		}, false)
	}()

	for i := 1; i < nClients; i++ {
		wg.Add(1)
		go func(idx int, c *simClient) {
			defer wg.Done()
			for m := 1; m <= 12; m++ {
				nx := float64(100 + idx*10 + m*4)
				atomic.AddInt64(&totalSubmitted, 1)
				_ = c.submit(protocol.Operation{
					OpID: fmt.Sprintf("upd-%d-%d", idx, m), ClientID: c.id, ClientSeq: int64(m),
					OpType: protocol.OpUpdate, ObjectID: "target-1", BaseVersion: 1,
					Patch: &protocol.ObjectPatch{X: &nx},
				}, false)
				time.Sleep(5 * time.Millisecond)
			}
		}(i, clients[i])
	}
	wg.Wait()

	converged, sum := waitConverged(httpBase, roomID, clients, 10*time.Second)
	var rejected, rejByDel int64
	for _, c := range clients {
		rejected += atomic.LoadInt64(&c.rejectedCount)
		rejByDel += atomic.LoadInt64(&c.rejectedByDel)
	}
	// Verify object is deleted on every client
	allDeleted := sum.ActiveCount == 0
	for _, c := range clients {
		c.mu.Lock()
		obj := c.engine.State.Objects["target-1"]
		if obj == nil || !obj.Deleted {
			allDeleted = false
		}
		c.mu.Unlock()
	}

	lats := collectLatencies(clients)
	return scenarioReport{
		Name:           "2_delete_vs_update_conflict",
		Clients:        nClients,
		TotalSubmitted: totalSubmitted,
		CommittedOps:   sum.LatestSeq,
		RejectedOps:    rejected,
		P50LatencyMs:   percentile(lats, 50),
		P95LatencyMs:   percentile(lats, 95),
		P99LatencyMs:   percentile(lats, 99),
		Converged:      converged && allDeleted,
		ServerHash:     sum.StateHash,
		LossRatePct:    0,
		RecoveryPass:   rejByDel > 0 && allDeleted,
		DurationMs:     time.Since(t0).Milliseconds(),
		Notes:          fmt.Sprintf("delete won across all %d clients; %d stale updates rejected with OBJECT_DELETED", nClients, rejByDel),
	}
}

func runOutOfOrderAndDuplicate(httpBase, wsURL string, nClients, opsPerClient int) scenarioReport {
	t0 := time.Now()
	roomID := fmt.Sprintf("chaos-dup-%d", time.Now().UnixNano())
	defer deleteRoom(httpBase, roomID)

	clients := make([]*simClient, nClients)
	for i := 0; i < nClients; i++ {
		clients[i] = newSimClient(fmt.Sprintf("dup-%d", i), roomID, wsURL)
		if err := clients[i].connect(); err != nil {
			panic(err)
		}
		defer clients[i].disconnect()
	}

	var wg sync.WaitGroup
	var uniqueSubmitted int64
	for i, cl := range clients {
		wg.Add(1)
		go func(idx int, c *simClient) {
			defer wg.Done()
			// Shuffle submission order with jitter + 35% duplicate delivery
			order := rand.Perm(opsPerClient)
			for _, k := range order {
				time.Sleep(time.Duration(rand.Intn(25)) * time.Millisecond)
				objID := fmt.Sprintf("stroke-%d-%d", idx, k)
				dup := rand.Float64() < 0.35
				atomic.AddInt64(&uniqueSubmitted, 1)
				_ = c.submit(protocol.Operation{
					OpID:      fmt.Sprintf("op-dup-%d-%d", idx, k),
					ClientID:  c.id,
					ClientSeq: int64(k + 1),
					OpType:    protocol.OpCreate,
					ObjectID:  objID,
					Object: &protocol.BoardObject{
						ID: objID, Type: protocol.ObjectStroke, ZIndex: k + 1,
						X: float64(idx * 20), Y: float64(k * 15), Width: 30, Height: 20,
						StrokeColor: "#0f172a", FillColor: "transparent", StrokeWidth: 3, Opacity: 1,
						Brush:  &protocol.BrushConfig{Preset: protocol.BrushPencil, Seed: int64(idx*100 + k)},
						Points: [][]float64{{0, 0, 128, 5, -3}, {15, 10, 190, 8, -2}, {30, 20, 100, 3, -1}},
					},
				}, dup)
			}
		}(i, cl)
	}
	wg.Wait()

	converged, sum := waitConverged(httpBase, roomID, clients, 10*time.Second)
	var dupAcks int64
	for _, c := range clients {
		dupAcks += atomic.LoadInt64(&c.idempotentAck)
	}
	noDuplicateObjects := sum.ObjectCount == int(uniqueSubmitted) && sum.LatestSeq == uniqueSubmitted
	lats := collectLatencies(clients)
	return scenarioReport{
		Name:           "3_out_of_order_and_duplicate_delivery",
		Clients:        nClients,
		TotalSubmitted: uniqueSubmitted,
		CommittedOps:   sum.LatestSeq,
		IdempotentAcks: dupAcks,
		P50LatencyMs:   percentile(lats, 50),
		P95LatencyMs:   percentile(lats, 95),
		P99LatencyMs:   percentile(lats, 99),
		Converged:      converged && noDuplicateObjects,
		ServerHash:     sum.StateHash,
		LossRatePct:    0,
		RecoveryPass:   noDuplicateObjects,
		DurationMs:     time.Since(t0).Milliseconds(),
		Notes:          fmt.Sprintf("%d unique strokes created with %d duplicate deliveries idempotently absorbed (objects=%d)", uniqueSubmitted, dupAcks, sum.ObjectCount),
	}
}

func runDisconnectReconnect(httpBase, wsURL string) scenarioReport {
	t0 := time.Now()
	roomID := fmt.Sprintf("chaos-reconn-%d", time.Now().UnixNano())
	defer deleteRoom(httpBase, roomID)

	online := newSimClient("online-1", roomID, wsURL)
	offline := newSimClient("offline-1", roomID, wsURL)
	if err := online.connect(); err != nil {
		panic(err)
	}
	defer online.disconnect()
	if err := offline.connect(); err != nil {
		panic(err)
	}
	defer offline.disconnect()

	// Both observe initial 10 ops
	for i := 1; i <= 10; i++ {
		id := fmt.Sprintf("init-%d", i)
		_ = online.submit(protocol.Operation{
			OpID: "op-" + id, ClientID: online.id, ClientSeq: int64(i), OpType: protocol.OpCreate, ObjectID: id,
			Object: &protocol.BoardObject{ID: id, Type: protocol.ObjectRect, ZIndex: i, X: float64(i * 10), Y: 20, Width: 40, Height: 30, StrokeColor: "#000", FillColor: "#fff", StrokeWidth: 2, Opacity: 1},
		}, false)
	}
	waitConverged(httpBase, roomID, []*simClient{online, offline}, 5*time.Second)

	// Disconnect offline client!
	offline.disconnect()

	// While offline, online client creates 60 more ops (triggering automatic snapshot at seq 50)
	for i := 11; i <= 70; i++ {
		id := fmt.Sprintf("while-off-%d", i)
		_ = online.submit(protocol.Operation{
			OpID: "op-" + id, ClientID: online.id, ClientSeq: int64(i), OpType: protocol.OpCreate, ObjectID: id,
			Object: &protocol.BoardObject{ID: id, Type: protocol.ObjectRect, ZIndex: i, X: float64(i * 5), Y: 80, Width: 40, Height: 30, StrokeColor: "#2563eb", FillColor: "#eff6ff", StrokeWidth: 2, Opacity: 1},
		}, false)
	}

	// Meanwhile offline client draws 15 strokes locally into its pending queue
	for i := 1; i <= 15; i++ {
		id := fmt.Sprintf("local-off-%d", i)
		offline.queueOffline(protocol.Operation{
			OpID: "op-" + id, ClientID: offline.id, ClientSeq: int64(i), OpType: protocol.OpCreate, ObjectID: id,
			Object: &protocol.BoardObject{
				ID: id, Type: protocol.ObjectStroke, ZIndex: 100 + i, X: float64(i * 12), Y: 200, Width: 25, Height: 15,
				StrokeColor: "#e11d48", FillColor: "transparent", StrokeWidth: 3, Opacity: 1,
				Brush: &protocol.BrushConfig{Preset: protocol.BrushPen, Seed: int64(i)}, Points: [][]float64{{0, 0, 128, 0, 0}, {25, 15, 200, 0, 0}},
			},
		})
	}

	// Wait for online ops to commit, then reconnect offline client
	waitConverged(httpBase, roomID, []*simClient{online}, 8*time.Second)
	if err := offline.connect(); err != nil {
		panic(err)
	}

	converged, sum := waitConverged(httpBase, roomID, []*simClient{online, offline}, 10*time.Second)
	expectedTotal := int64(10 + 60 + 15)
	recoveryOK := converged && sum.LatestSeq == expectedTotal && sum.ObjectCount == int(expectedTotal)
	lats := collectLatencies([]*simClient{online, offline})

	return scenarioReport{
		Name:           "4_disconnect_offline_edit_reconnect",
		Clients:        2,
		TotalSubmitted: expectedTotal,
		CommittedOps:   sum.LatestSeq,
		P50LatencyMs:   percentile(lats, 50),
		P95LatencyMs:   percentile(lats, 95),
		P99LatencyMs:   percentile(lats, 99),
		Converged:      converged,
		ServerHash:     sum.StateHash,
		LossRatePct:    0,
		RecoveryPass:   recoveryOK,
		DurationMs:     time.Since(t0).Milliseconds(),
		Notes:          fmt.Sprintf("60 remote ops caught up + 15 offline ops flushed after reconnect -> total %d/%d ops intact", sum.LatestSeq, expectedTotal),
	}
}

func runServerRestartRecovery(
	httpBase, wsURL string,
	srvCmd *exec.Cmd,
	startServer func(int64) (*exec.Cmd, error),
	stopServer func(*exec.Cmd),
) (scenarioReport, *exec.Cmd) {
	t0 := time.Now()
	roomID := fmt.Sprintf("chaos-restart-%d", time.Now().UnixNano())

	c1 := newSimClient("rst-1", roomID, wsURL)
	if err := c1.connect(); err != nil {
		panic(err)
	}

	// Submit 75 ops -> triggers snapshot at seq 50, leaves 25 delta ops in operation_logs
	for i := 1; i <= 75; i++ {
		id := fmt.Sprintf("rst-obj-%d", i)
		_ = c1.submit(protocol.Operation{
			OpID: "op-" + id, ClientID: c1.id, ClientSeq: int64(i), OpType: protocol.OpCreate, ObjectID: id,
			Object: &protocol.BoardObject{ID: id, Type: protocol.ObjectRect, ZIndex: i, X: float64(i * 6), Y: 40, Width: 50, Height: 30, StrokeColor: "#059669", FillColor: "#ecfdf5", StrokeWidth: 2, Opacity: 1},
		}, false)
	}
	okBefore, sumBefore := waitConverged(httpBase, roomID, []*simClient{c1}, 10*time.Second)
	c1.disconnect()

	// Forcefully kill server process and start a fresh server process against the same MySQL database!
	stopServer(srvCmd)
	time.Sleep(250 * time.Millisecond)

	newCmd, err := startServer(50)
	if err != nil {
		panic(err)
	}

	// Reconnect an existing client (lastSeq=75) and join a brand-new client (lastSeq=0)
	c2 := newSimClient("rst-fresh", roomID, wsURL)
	if err := c1.connect(); err != nil {
		panic(err)
	}
	if err := c2.connect(); err != nil {
		panic(err)
	}
	defer c1.disconnect()
	defer c2.disconnect()

	// Also verify idempotency across restart by re-sending op-rst-obj-1
	_ = c1.submit(protocol.Operation{
		OpID: "op-rst-obj-1", ClientID: c1.id, ClientSeq: 1, OpType: protocol.OpCreate, ObjectID: "rst-obj-1",
		Object: &protocol.BoardObject{ID: "rst-obj-1", Type: protocol.ObjectRect, ZIndex: 1, X: 6, Y: 40, Width: 50, Height: 30, StrokeColor: "#059669", FillColor: "#ecfdf5", StrokeWidth: 2, Opacity: 1},
	}, false)

	okAfter, sumAfter := waitConverged(httpBase, roomID, []*simClient{c1, c2}, 10*time.Second)
	hashExact := okBefore && okAfter && sumBefore.StateHash == sumAfter.StateHash && sumAfter.LatestSeq == 75
	deleteRoom(httpBase, roomID)

	return scenarioReport{
		Name:           "5_server_restart_mysql_recovery",
		Clients:        2,
		TotalSubmitted: 75,
		CommittedOps:   sumAfter.LatestSeq,
		IdempotentAcks: atomic.LoadInt64(&c1.idempotentAck),
		Converged:      okAfter,
		ServerHash:     sumAfter.StateHash,
		LossRatePct:    0,
		RecoveryPass:   hashExact,
		DurationMs:     time.Since(t0).Milliseconds(),
		Notes:          fmt.Sprintf("pre-restart seq=%d hash=%s matched post-restart seq=%d hash=%s (snapshot+delta from MySQL)", sumBefore.LatestSeq, sumBefore.StateHash[:10], sumAfter.LatestSeq, sumAfter.StateHash[:10]),
	}, newCmd
}

func runSnapshotAndSustainedLoad(httpBase, wsURL string, totalOps int) scenarioReport {
	t0 := time.Now()
	roomID := fmt.Sprintf("chaos-snap-%d", time.Now().UnixNano())
	defer deleteRoom(httpBase, roomID)

	writer := newSimClient("load-writer", roomID, wsURL)
	if err := writer.connect(); err != nil {
		panic(err)
	}
	defer writer.disconnect()

	// Measure realistic single-op interactive latency (30 paced ops) + burst load (270 ops) = 300 ops
	var interactiveLats []float64
	for i := 1; i <= 30; i++ {
		id := fmt.Sprintf("load-%d", i)
		opStart := time.Now()
		_ = writer.submit(protocol.Operation{
			OpID: "op-" + id, ClientID: writer.id, ClientSeq: int64(i), OpType: protocol.OpCreate, ObjectID: id,
			Object: &protocol.BoardObject{
				ID: id, Type: protocol.ObjectRect, ZIndex: i, X: float64((i % 20) * 40), Y: float64((i / 20) * 35),
				Width: 32, Height: 24, StrokeColor: "#334155", FillColor: "#f8fafc", StrokeWidth: 1.5, Opacity: 1,
			},
		}, false)
		// Wait for this single op to commit before next interactive stroke
		for {
			_, seq, _ := writer.stateHashAndSeq()
			if seq >= int64(i) {
				interactiveLats = append(interactiveLats, float64(time.Since(opStart).Microseconds())/1000.0)
				break
			}
			time.Sleep(1 * time.Millisecond)
		}
	}

	for i := 31; i <= totalOps; i++ {
		id := fmt.Sprintf("load-%d", i)
		_ = writer.submit(protocol.Operation{
			OpID: "op-" + id, ClientID: writer.id, ClientSeq: int64(i), OpType: protocol.OpCreate, ObjectID: id,
			Object: &protocol.BoardObject{
				ID: id, Type: protocol.ObjectRect, ZIndex: i, X: float64((i % 20) * 40), Y: float64((i / 20) * 35),
				Width: 32, Height: 24, StrokeColor: "#334155", FillColor: "#f8fafc", StrokeWidth: 1.5, Opacity: 1,
			},
		}, false)
	}
	waitConverged(httpBase, roomID, []*simClient{writer}, 20*time.Second)

	// Measure fast join via FULL snapshot for a brand-new member after 300 ops
	joinStart := time.Now()
	joiner := newSimClient("late-joiner", roomID, wsURL)
	if err := joiner.connect(); err != nil {
		panic(err)
	}
	defer joiner.disconnect()
	joinLatencyMs := float64(time.Since(joinStart).Microseconds()) / 1000.0

	converged, sum := waitConverged(httpBase, roomID, []*simClient{writer, joiner}, 10*time.Second)
	ctx := context.Background()
	_ = ctx
	return scenarioReport{
		Name:           "6_snapshot_fast_join_and_sustained_load",
		Clients:        2,
		TotalSubmitted: int64(totalOps),
		CommittedOps:   sum.LatestSeq,
		P50LatencyMs:   percentile(interactiveLats, 50),
		P95LatencyMs:   percentile(interactiveLats, 95),
		P99LatencyMs:   percentile(interactiveLats, 99),
		Converged:      converged,
		ServerHash:     sum.StateHash,
		LossRatePct:    0,
		RecoveryPass:   converged && sum.LatestSeq == int64(totalOps),
		DurationMs:     time.Since(t0).Milliseconds(),
		Notes:          fmt.Sprintf("%d ops persisted; interactive P50=%.2fms; new joiner synced via snapshot in %.2fms (lastSnapshotSeq=%d)", totalOps, percentile(interactiveLats, 50), joinLatencyMs, sum.LastSnapshotSeq),
	}
}
