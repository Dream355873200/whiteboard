package main

import (
	"context"
	"flag"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"

	"collab-whiteboard/server/internal/room"
	"collab-whiteboard/server/internal/storage"
	"collab-whiteboard/server/internal/transport"
)

func main() {
	addr := flag.String("addr", envOr("ADDR", ":8080"), "HTTP/WebSocket listen address")
	dsn := flag.String("mysql-dsn", os.Getenv("MYSQL_DSN"), "MySQL DSN, e.g. root:whiteboard123@tcp(127.0.0.1:3307)/collab_whiteboard")
	staticDir := flag.String("static-dir", os.Getenv("STATIC_DIR"), "Optional directory containing built frontend assets (e.g. ./web)")
	snapshotInterval := flag.Int64("snapshot-interval", envInt64Or("SNAPSHOT_INTERVAL", 100), "Operations per automatic snapshot")
	fullSyncThreshold := flag.Int64("full-sync-threshold", envInt64Or("FULL_SYNC_THRESHOLD", 200), "Delta op threshold before switching to full snapshot sync")
	flag.Parse()

	var store storage.Store
	if *dsn != "" {
		mysqlStore, err := storage.NewMySQLStore(*dsn)
		if err != nil {
			log.Fatalf("connect MySQL failed: %v", err)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		if err := mysqlStore.EnsureSchema(ctx); err != nil {
			cancel()
			log.Fatalf("ensure MySQL schema failed: %v", err)
		}
		cancel()
		store = mysqlStore
		log.Printf("[storage] using MySQL persistence")
	} else {
		store = storage.NewMemoryStore()
		log.Printf("[storage] MYSQL_DSN not set; running with in-memory store (pass -mysql-dsn or set MYSQL_DSN for MySQL persistence)")
	}
	defer func() { _ = store.Close() }()

	cfg := room.Config{
		SnapshotInterval:  *snapshotInterval,
		FullSyncThreshold: *fullSyncThreshold,
	}
	manager := room.NewManager(store, cfg)
	defer manager.Close()

	// Seed a default demo room so the UI has a ready room on first load.
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	_, _ = manager.CreateRoom(ctx, "demo-room", "默认协同白板", "")
	cancel()

	srv := transport.NewServer(manager, *staticDir)
	httpServer := &http.Server{
		Addr:              *addr,
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
	}

	errCh := make(chan error, 1)
	go func() {
		log.Printf("[server] listening on %s (staticDir=%q, snapshotInterval=%d, fullSyncThreshold=%d)", *addr, *staticDir, cfg.SnapshotInterval, cfg.FullSyncThreshold)
		errCh <- httpServer.ListenAndServe()
	}()

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)

	select {
	case err := <-errCh:
		if err != nil && err != http.ErrServerClosed {
			log.Fatalf("server error: %v", err)
		}
	case sig := <-sigCh:
		log.Printf("[server] received signal %s, shutting down...", sig)
		shutCtx, shutCancel := context.WithTimeout(context.Background(), 5*time.Second)
		_ = httpServer.Shutdown(shutCtx)
		shutCancel()
	}
}

func envOr(k, fallback string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return fallback
}

func envInt64Or(k string, fallback int64) int64 {
	if v := os.Getenv(k); v != "" {
		if n, err := strconv.ParseInt(v, 10, 64); err == nil && n > 0 {
			return n
		}
	}
	return fallback
}
