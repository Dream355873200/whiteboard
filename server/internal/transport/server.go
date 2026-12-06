package transport

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"

	"collab-whiteboard/server/internal/auth"
	"collab-whiteboard/server/internal/protocol"
	"collab-whiteboard/server/internal/room"
	"collab-whiteboard/server/internal/storage"
)

const (
	writeWait      = 15 * time.Second
	pongWait       = 35 * time.Second
	pingPeriod     = 15 * time.Second
	maxMessageSize = 8 * 1024 * 1024 // 8 MB
)

// Server wires HTTP REST APIs, WebSocket connections, and optional static SPA hosting.
type Server struct {
	manager   *room.Manager
	staticDir string
	upgrader  websocket.Upgrader
	mux       *http.ServeMux
}

func NewServer(manager *room.Manager, staticDir ...string) *Server {
	dir := ""
	if len(staticDir) > 0 {
		dir = strings.TrimSpace(staticDir[0])
	}
	s := &Server{
		manager:   manager,
		staticDir: dir,
		upgrader: websocket.Upgrader{
			ReadBufferSize:    32 * 1024,
			WriteBufferSize:   32 * 1024,
			EnableCompression: true,
			CheckOrigin:       func(r *http.Request) bool { return true },
		},
		mux: http.NewServeMux(),
	}
	s.routes()
	return s
}

func (s *Server) Handler() http.Handler {
	return corsMiddleware(s.mux)
}

func (s *Server) routes() {
	s.mux.HandleFunc("GET /api/health", s.handleHealth)
	s.mux.HandleFunc("GET /api/rooms", s.handleListRooms)
	s.mux.HandleFunc("POST /api/rooms", s.handleCreateRoom)
	s.mux.HandleFunc("GET /api/rooms/{roomId}", s.handleGetRoomSummary)
	s.mux.HandleFunc("POST /api/rooms/{roomId}/snapshot", s.handleForceSnapshot)
	s.mux.HandleFunc("POST /api/rooms/{roomId}/verify", s.handleVerifyRoomPassword)
	s.mux.HandleFunc("POST /api/rooms/{roomId}/password", s.handleSetRoomPassword)
	s.mux.HandleFunc("DELETE /api/rooms/{roomId}", s.handleDeleteRoom)
	s.mux.HandleFunc("GET /ws", s.handleWS)
	if s.staticDir != "" {
		s.mux.Handle("/", s.spaHandler(s.staticDir))
	}
}

func (s *Server) spaHandler(dir string) http.Handler {
	absDir, err := filepath.Abs(dir)
	if err != nil {
		absDir = dir
	}
	fs := http.FileServer(http.Dir(absDir))
	indexPath := filepath.Join(absDir, "index.html")

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/api/") || r.URL.Path == "/ws" {
			http.NotFound(w, r)
			return
		}
		cleanPath := filepath.Clean(strings.TrimPrefix(r.URL.Path, "/"))
		target := filepath.Join(absDir, cleanPath)
		if info, err := os.Stat(target); err == nil && !info.IsDir() {
			fs.ServeHTTP(w, r)
			return
		}
		http.ServeFile(w, r, indexPath)
	})
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"status": "ok",
		"time":   time.Now().UnixMilli(),
	})
}

func (s *Server) handleListRooms(w http.ResponseWriter, r *http.Request) {
	rooms, err := s.manager.ListRooms(r.Context())
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"rooms": rooms})
}

func (s *Server) handleCreateRoom(w http.ResponseWriter, r *http.Request) {
	var body struct {
		RoomID   string `json:"roomId"`
		Name     string `json:"name"`
		Password string `json:"password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid json"})
		return
	}
	roomID := strings.TrimSpace(body.RoomID)
	if roomID == "" {
		roomID = "room-" + randHex(4)
	}
	name := strings.TrimSpace(body.Name)
	if name == "" {
		name = "协同白板 " + roomID
	}
	if len(body.Password) > auth.MaxPasswordLength {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "密码过长（最多 64 字符）"})
		return
	}
	passwordHash := ""
	if body.Password != "" {
		var err error
		if passwordHash, err = auth.HashNewPassword(body.Password); err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
			return
		}
	}
	meta, err := s.manager.CreateRoom(r.Context(), roomID, name, passwordHash)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusCreated, meta)
}

func (s *Server) handleGetRoomSummary(w http.ResponseWriter, r *http.Request) {
	roomID := r.PathValue("roomId")
	actor, err := s.manager.GetOrLoad(r.Context(), roomID, "")
	if errors.Is(err, storage.ErrRoomNotFound) {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "room not found"})
		return
	}
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	summary, err := actor.Summary(r.Context())
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, summary)
}

func (s *Server) handleForceSnapshot(w http.ResponseWriter, r *http.Request) {
	roomID := r.PathValue("roomId")
	actor, err := s.manager.GetOrLoad(r.Context(), roomID, "")
	if errors.Is(err, storage.ErrRoomNotFound) {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "room not found"})
		return
	}
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	seq, err := actor.ForceSnapshot(r.Context())
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"roomId": roomID, "snapshotSeq": seq})
}

// handleVerifyRoomPassword lets the UI check a room password before opening the WebSocket.
func (s *Server) handleVerifyRoomPassword(w http.ResponseWriter, r *http.Request) {
	roomID := r.PathValue("roomId")
	var body struct {
		Password string `json:"password"`
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	ok, err := s.manager.VerifyRoomPassword(r.Context(), roomID, body.Password)
	if errors.Is(err, storage.ErrRoomNotFound) {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "room not found"})
		return
	}
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	if !ok {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "房间密码错误"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// handleSetRoomPassword claims (unlocked room) or changes/removes (locked room) the password.
func (s *Server) handleSetRoomPassword(w http.ResponseWriter, r *http.Request) {
	roomID := r.PathValue("roomId")
	var body struct {
		OldPassword string `json:"oldPassword"`
		NewPassword string `json:"newPassword"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid json"})
		return
	}
	if len(body.NewPassword) > auth.MaxPasswordLength {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "密码过长（最多 64 字符）"})
		return
	}
	if err := s.manager.SetRoomPassword(r.Context(), roomID, body.OldPassword, body.NewPassword); err != nil {
		switch {
		case errors.Is(err, storage.ErrRoomNotFound):
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "room not found"})
		case errors.Is(err, auth.ErrWrongPassword):
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "当前密码错误，无法修改"})
		default:
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		}
		return
	}
	removed := body.NewPassword == ""
	writeJSON(w, http.StatusOK, map[string]any{"roomId": roomID, "passwordRemoved": removed})
}

func (s *Server) handleDeleteRoom(w http.ResponseWriter, r *http.Request) {
	roomID := r.PathValue("roomId")
	var body struct {
		Password string `json:"password"`
	}
	// Body is optional for backwards compatibility with unlocked rooms.
	_ = json.NewDecoder(r.Body).Decode(&body)
	if err := s.manager.DeleteRoom(r.Context(), roomID, body.Password); err != nil {
		switch {
		case errors.Is(err, storage.ErrRoomNotFound):
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "room not found"})
		case errors.Is(err, auth.ErrWrongPassword):
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "删除房间需要正确的房间密码"})
		default:
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		}
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"deleted": roomID})
}

func (s *Server) handleWS(w http.ResponseWriter, r *http.Request) {
	conn, err := s.upgrader.Upgrade(w, r, nil)
	if err != nil {
		log.Printf("[ws] upgrade failed: %v", err)
		return
	}
	client := &wsClient{
		sessionID: "sess-" + randHex(6),
		conn:      conn,
		sendCh:    make(chan []byte, 256),
		doneCh:    make(chan struct{}),
		manager:   s.manager,
	}
	go client.writePump()
	client.readPump()
}

type wsClient struct {
	sessionID string
	clientID  string
	roomID    string
	actor     *room.RoomActor
	conn      *websocket.Conn
	sendCh    chan []byte
	doneCh    chan struct{}
	closeOnce sync.Once
	mu        sync.RWMutex
	manager   *room.Manager
}

func (c *wsClient) SessionID() string { return c.sessionID }

func (c *wsClient) ClientID() string {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.clientID
}

func (c *wsClient) Send(msg []byte) bool {
	select {
	case <-c.doneCh:
		return false
	default:
	}
	select {
	case c.sendCh <- msg:
		return true
	case <-c.doneCh:
		return false
	default:
		// Outbound buffer full: slow client, close connection to trigger clean reconnect.
		c.CloseWithReason(1008, "send buffer overflow")
		return false
	}
}

func (c *wsClient) CloseWithReason(code int, reason string) {
	c.closeOnce.Do(func() {
		close(c.doneCh)
		_ = c.conn.WriteControl(
			websocket.CloseMessage,
			websocket.FormatCloseMessage(code, reason),
			time.Now().Add(time.Second),
		)
		_ = c.conn.Close()
	})
}

func (c *wsClient) readPump() {
	defer func() {
		c.mu.RLock()
		actor := c.actor
		c.mu.RUnlock()
		if actor != nil {
			actor.EnqueueLeave(c)
		}
		c.CloseWithReason(websocket.CloseNormalClosure, "closed")
	}()

	c.conn.SetReadLimit(maxMessageSize)
	_ = c.conn.SetReadDeadline(time.Now().Add(pongWait))
	c.conn.SetPongHandler(func(string) error {
		_ = c.conn.SetReadDeadline(time.Now().Add(pongWait))
		return nil
	})

	for {
		_, data, err := c.conn.ReadMessage()
		if err != nil {
			return
		}
		_ = c.conn.SetReadDeadline(time.Now().Add(pongWait))

		var env protocol.Envelope
		if err := json.Unmarshal(data, &env); err != nil {
			c.Send(protocol.MustMarshalEnvelope(protocol.MsgError, "", "", protocol.ErrorPayload{
				Code:    "BAD_FRAME",
				Message: "invalid JSON envelope",
			}))
			continue
		}

		c.dispatch(env)
	}
}

func (c *wsClient) dispatch(env protocol.Envelope) {
	switch env.Type {
	case protocol.MsgPing:
		var p protocol.PingPayload
		_ = json.Unmarshal(env.Payload, &p)
		c.Send(protocol.MustMarshalEnvelope(protocol.MsgPong, env.RoomID, env.ReqID, protocol.PongPayload{
			TS:       p.TS,
			ServerTS: time.Now().UnixMilli(),
		}))
		return

	case protocol.MsgJoinRoom:
		var p protocol.JoinRoomPayload
		if err := json.Unmarshal(env.Payload, &p); err != nil || env.RoomID == "" {
			c.Send(protocol.MustMarshalEnvelope(protocol.MsgError, env.RoomID, env.ReqID, protocol.ErrorPayload{
				Code:    "INVALID_JOIN",
				Message: "roomId and valid JOIN_ROOM payload required",
			}))
			return
		}
		if p.ClientID == "" {
			p.ClientID = "cli-" + randHex(6)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		actor, err := c.manager.GetOrLoad(ctx, env.RoomID, "协同白板 "+env.RoomID)
		cancel()
		if err != nil {
			c.Send(protocol.MustMarshalEnvelope(protocol.MsgError, env.RoomID, env.ReqID, protocol.ErrorPayload{
				Code:    "ROOM_LOAD_FAILED",
				Message: err.Error(),
			}))
			return
		}

		// If switching rooms on an existing socket, leave the previous room first.
		c.mu.Lock()
		prevActor := c.actor
		c.clientID = p.ClientID
		c.roomID = env.RoomID
		c.actor = actor
		c.mu.Unlock()

		if prevActor != nil && prevActor != actor {
			prevActor.EnqueueLeave(c)
		}
		actor.EnqueueJoin(c, env.ReqID, p)
		return
	}

	c.mu.RLock()
	actor := c.actor
	c.mu.RUnlock()
	if actor == nil {
		c.Send(protocol.MustMarshalEnvelope(protocol.MsgError, env.RoomID, env.ReqID, protocol.ErrorPayload{
			Code:    "NOT_IN_ROOM",
			Message: "send JOIN_ROOM before room messages",
		}))
		return
	}

	switch env.Type {
	case protocol.MsgLeaveRoom:
		actor.EnqueueLeave(c)
		c.mu.Lock()
		c.actor = nil
		c.roomID = ""
		c.mu.Unlock()
	case protocol.MsgOpSubmit:
		var p protocol.OpSubmitPayload
		if err := json.Unmarshal(env.Payload, &p); err != nil {
			c.Send(protocol.MustMarshalEnvelope(protocol.MsgError, env.RoomID, env.ReqID, protocol.ErrorPayload{
				Code:    "INVALID_OP",
				Message: "invalid OP_SUBMIT payload",
			}))
			return
		}
		actor.EnqueueOpSubmit(c, env.ReqID, p)
	case protocol.MsgSyncReq:
		var p protocol.SyncReqPayload
		if err := json.Unmarshal(env.Payload, &p); err != nil {
			return
		}
		actor.EnqueueSyncReq(c, env.ReqID, p)
	case protocol.MsgCursorMove, protocol.MsgStrokeDraft, protocol.MsgEraseDraft, protocol.MsgSelectionChange:
		actor.EnqueueEphemeral(c, env.Type, env.Payload)
	default:
		c.Send(protocol.MustMarshalEnvelope(protocol.MsgError, env.RoomID, env.ReqID, protocol.ErrorPayload{
			Code:    "UNKNOWN_TYPE",
			Message: "unsupported message type: " + string(env.Type),
		}))
	}
}

func (c *wsClient) writePump() {
	ticker := time.NewTicker(pingPeriod)
	defer func() {
		ticker.Stop()
		c.CloseWithReason(websocket.CloseNormalClosure, "writer exit")
	}()

	for {
		select {
		case <-c.doneCh:
			return
		case msg := <-c.sendCh:
			_ = c.conn.SetWriteDeadline(time.Now().Add(writeWait))
			if err := c.conn.WriteMessage(websocket.TextMessage, msg); err != nil {
				return
			}
		case <-ticker.C:
			_ = c.conn.SetWriteDeadline(time.Now().Add(writeWait))
			if err := c.conn.WriteMessage(websocket.PingMessage, nil); err != nil {
				return
			}
		}
	}
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func corsMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization")
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func randHex(nBytes int) string {
	b := make([]byte, nBytes)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}
