CREATE DATABASE IF NOT EXISTS collab_whiteboard
  DEFAULT CHARACTER SET utf8mb4
  DEFAULT COLLATE utf8mb4_unicode_ci;

USE collab_whiteboard;

CREATE TABLE IF NOT EXISTS rooms (
  room_id VARCHAR(64) NOT NULL,
  name VARCHAR(128) NOT NULL,
  latest_seq BIGINT NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  PRIMARY KEY (room_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS operation_logs (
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
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS snapshots (
  id BIGINT NOT NULL AUTO_INCREMENT,
  room_id VARCHAR(64) NOT NULL,
  snapshot_seq BIGINT NOT NULL,
  state_json LONGTEXT NOT NULL,
  state_hash CHAR(64) NOT NULL,
  created_at DATETIME(3) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uk_room_snapshot_seq (room_id, snapshot_seq),
  KEY idx_room_latest_snap (room_id, snapshot_seq DESC)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
