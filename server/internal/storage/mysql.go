package storage

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/go-sql-driver/mysql"

	"collab-whiteboard/server/internal/protocol"
)

// MySQLStore implements Store backed by MySQL 5.7/8.0.
type MySQLStore struct {
	db *sql.DB
}

// NewMySQLStore opens a pooled MySQL connection and verifies reachability.
func NewMySQLStore(dsn string) (*MySQLStore, error) {
	if !strings.Contains(dsn, "parseTime=") {
		sep := "?"
		if strings.Contains(dsn, "?") {
			sep = "&"
		}
		dsn += sep + "parseTime=true&loc=Local&charset=utf8mb4"
	}
	db, err := sql.Open("mysql", dsn)
	if err != nil {
		return nil, fmt.Errorf("open mysql: %w", err)
	}
	db.SetMaxOpenConns(25)
	db.SetMaxIdleConns(10)
	db.SetConnMaxLifetime(10 * time.Minute)

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := db.PingContext(ctx); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("ping mysql: %w", err)
	}
	return &MySQLStore{db: db}, nil
}

func (s *MySQLStore) Close() error {
	return s.db.Close()
}

func (s *MySQLStore) EnsureSchema(ctx context.Context) error {
	stmts := []string{
		`CREATE TABLE IF NOT EXISTS rooms (
			room_id VARCHAR(64) NOT NULL,
			name VARCHAR(128) NOT NULL,
			latest_seq BIGINT NOT NULL DEFAULT 0,
			password_hash VARCHAR(160) NOT NULL DEFAULT '',
			created_at DATETIME(3) NOT NULL,
			updated_at DATETIME(3) NOT NULL,
			PRIMARY KEY (room_id)
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
		`CREATE TABLE IF NOT EXISTS operation_logs (
			room_id VARCHAR(64) NOT NULL,
			server_seq BIGINT NOT NULL,
			op_id VARCHAR(64) NOT NULL,
			client_id VARCHAR(64) NOT NULL,
			op_type VARCHAR(32) NOT NULL,
			object_id VARCHAR(64) NOT NULL,
			payload_json MEDIUMTEXT NOT NULL,
			created_at DATETIME(3) NOT NULL,
			PRIMARY KEY (room_id, server_seq),
			UNIQUE KEY uk_room_op_id (room_id, op_id),
			KEY idx_room_object (room_id, object_id)
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
		`CREATE TABLE IF NOT EXISTS snapshots (
			id BIGINT NOT NULL AUTO_INCREMENT,
			room_id VARCHAR(64) NOT NULL,
			snapshot_seq BIGINT NOT NULL,
			state_json LONGTEXT NOT NULL,
			state_hash CHAR(64) NOT NULL,
			created_at DATETIME(3) NOT NULL,
			PRIMARY KEY (id),
			UNIQUE KEY uk_room_snapshot_seq (room_id, snapshot_seq),
			KEY idx_room_latest_snap (room_id, snapshot_seq)
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
	}
	for _, stmt := range stmts {
		if _, err := s.db.ExecContext(ctx, stmt); err != nil {
			return fmt.Errorf("ensure schema: %w", err)
		}
	}
	// Lightweight in-place migration for databases created before room passwords
	// existed (v1.0.2 and earlier): add the column, tolerating "duplicate column".
	if _, err := s.db.ExecContext(ctx,
		`ALTER TABLE rooms ADD COLUMN password_hash VARCHAR(160) NOT NULL DEFAULT ''`); err != nil {
		var mysqlErr *mysql.MySQLError
		if !errors.As(err, &mysqlErr) || mysqlErr.Number != 1060 {
			return fmt.Errorf("migrate rooms.password_hash: %w", err)
		}
	}
	return nil
}

func (s *MySQLStore) CreateRoom(ctx context.Context, roomID, name, passwordHash string) (RoomMeta, error) {
	now := time.Now().Truncate(time.Millisecond)
	_, err := s.db.ExecContext(ctx,
		`INSERT INTO rooms (room_id, name, latest_seq, password_hash, created_at, updated_at)
		 VALUES (?, ?, 0, ?, ?, ?)
		 ON DUPLICATE KEY UPDATE updated_at = updated_at`,
		roomID, name, passwordHash, now, now,
	)
	if err != nil {
		return RoomMeta{}, fmt.Errorf("create room: %w", err)
	}
	return s.GetRoom(ctx, roomID)
}

func (s *MySQLStore) UpdateRoomPassword(ctx context.Context, roomID, passwordHash string) error {
	res, err := s.db.ExecContext(ctx,
		`UPDATE rooms SET password_hash = ?, updated_at = ? WHERE room_id = ?`,
		passwordHash, time.Now().Truncate(time.Millisecond), roomID,
	)
	if err != nil {
		return fmt.Errorf("update room password: %w", err)
	}
	if affected, _ := res.RowsAffected(); affected == 0 {
		return ErrRoomNotFound
	}
	return nil
}

func (s *MySQLStore) GetRoom(ctx context.Context, roomID string) (RoomMeta, error) {
	var m RoomMeta
	err := s.db.QueryRowContext(ctx,
		`SELECT room_id, name, latest_seq, password_hash, created_at, updated_at FROM rooms WHERE room_id = ?`,
		roomID,
	).Scan(&m.RoomID, &m.Name, &m.LatestSeq, &m.PasswordHash, &m.CreatedAt, &m.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return RoomMeta{}, ErrRoomNotFound
	}
	if err != nil {
		return RoomMeta{}, fmt.Errorf("get room: %w", err)
	}
	m.HasPassword = m.PasswordHash != ""
	return m, nil
}

func (s *MySQLStore) ListRooms(ctx context.Context) ([]RoomMeta, error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT r.room_id, r.name,
		        COALESCE((SELECT MAX(l.server_seq) FROM operation_logs l WHERE l.room_id = r.room_id), r.latest_seq) AS latest_seq,
		        r.password_hash, r.created_at, r.updated_at
		 FROM rooms r ORDER BY r.updated_at DESC`,
	)
	if err != nil {
		return nil, fmt.Errorf("list rooms: %w", err)
	}
	defer rows.Close()

	out := make([]RoomMeta, 0)
	for rows.Next() {
		var m RoomMeta
		if err := rows.Scan(&m.RoomID, &m.Name, &m.LatestSeq, &m.PasswordHash, &m.CreatedAt, &m.UpdatedAt); err != nil {
			return nil, err
		}
		m.HasPassword = m.PasswordHash != ""
		out = append(out, m)
	}
	return out, rows.Err()
}

func (s *MySQLStore) DeleteRoom(ctx context.Context, roomID string) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	for _, q := range []string{
		`DELETE FROM snapshots WHERE room_id = ?`,
		`DELETE FROM operation_logs WHERE room_id = ?`,
		`DELETE FROM rooms WHERE room_id = ?`,
	} {
		if _, err := tx.ExecContext(ctx, q, roomID); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func (s *MySQLStore) AppendOperation(ctx context.Context, roomID string, op protocol.Operation) error {
	payload, err := json.Marshal(op)
	if err != nil {
		return fmt.Errorf("marshal op: %w", err)
	}
	now := time.Now().Truncate(time.Millisecond)

	// Single atomic INSERT minimizes DB roundtrips on the room hot path while guaranteeing
	// write-ahead durability and unique (room_id, op_id) idempotency.
	_, err = s.db.ExecContext(ctx,
		`INSERT INTO operation_logs (room_id, server_seq, op_id, client_id, op_type, object_id, payload_json, created_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		roomID, op.ServerSeq, op.OpID, op.ClientID, string(op.OpType), op.ObjectID, string(payload), now,
	)
	if err != nil {
		var me *mysql.MySQLError
		if errors.As(err, &me) && me.Number == 1062 {
			// Distinguish duplicate op_id (idempotent retry) from PRIMARY (room_id, server_seq)
			// collision caused by a previously timed-out write that committed on MySQL.
			if strings.Contains(me.Message, "uk_room_op_id") {
				return ErrDuplicateOpID
			}
			return ErrSequenceConflict
		}
		return fmt.Errorf("insert operation_log: %w", err)
	}
	return nil
}

func (s *MySQLStore) GetOperationByOpID(ctx context.Context, roomID, opID string) (*protocol.Operation, error) {
	var raw string
	err := s.db.QueryRowContext(ctx,
		`SELECT payload_json FROM operation_logs WHERE room_id = ? AND op_id = ?`,
		roomID, opID,
	).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var op protocol.Operation
	if err := json.Unmarshal([]byte(raw), &op); err != nil {
		return nil, err
	}
	return &op, nil
}

func (s *MySQLStore) ListOperationsAfter(ctx context.Context, roomID string, afterSeq int64) ([]protocol.Operation, error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT payload_json FROM operation_logs
		 WHERE room_id = ? AND server_seq > ?
		 ORDER BY server_seq ASC`,
		roomID, afterSeq,
	)
	if err != nil {
		return nil, fmt.Errorf("list ops after %d: %w", afterSeq, err)
	}
	defer rows.Close()

	ops := make([]protocol.Operation, 0)
	for rows.Next() {
		var raw string
		if err := rows.Scan(&raw); err != nil {
			return nil, err
		}
		var op protocol.Operation
		if err := json.Unmarshal([]byte(raw), &op); err != nil {
			return nil, err
		}
		ops = append(ops, op)
	}
	return ops, rows.Err()
}

func (s *MySQLStore) SaveSnapshot(ctx context.Context, roomID string, snap protocol.SnapshotData) error {
	raw, err := json.Marshal(snap.State)
	if err != nil {
		return fmt.Errorf("marshal snapshot: %w", err)
	}
	now := time.Now().Truncate(time.Millisecond)
	_, err = s.db.ExecContext(ctx,
		`INSERT INTO snapshots (room_id, snapshot_seq, state_json, state_hash, created_at)
		 VALUES (?, ?, ?, ?, ?)
		 ON DUPLICATE KEY UPDATE state_json = VALUES(state_json), state_hash = VALUES(state_hash), created_at = VALUES(created_at)`,
		roomID, snap.SnapshotSeq, string(raw), snap.StateHash, now,
	)
	if err != nil {
		return fmt.Errorf("save snapshot: %w", err)
	}
	_, _ = s.db.ExecContext(ctx,
		`UPDATE rooms SET latest_seq = GREATEST(latest_seq, ?), updated_at = ? WHERE room_id = ?`,
		snap.SnapshotSeq, now, roomID,
	)
	return nil
}

func (s *MySQLStore) GetLatestSnapshot(ctx context.Context, roomID string) (*protocol.SnapshotData, error) {
	var seq int64
	var raw string
	var hash string
	err := s.db.QueryRowContext(ctx,
		`SELECT snapshot_seq, state_json, state_hash
		 FROM snapshots WHERE room_id = ?
		 ORDER BY snapshot_seq DESC LIMIT 1`,
		roomID,
	).Scan(&seq, &raw, &hash)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("get latest snapshot: %w", err)
	}

	state := protocol.NewBoardState()
	if err := json.Unmarshal([]byte(raw), state); err != nil {
		return nil, fmt.Errorf("unmarshal snapshot: %w", err)
	}
	return &protocol.SnapshotData{
		SnapshotSeq: seq,
		State:       state,
		StateHash:   hash,
	}, nil
}
