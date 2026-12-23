package main

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"codex-remote/backend/internal/adapter"
	"codex-remote/backend/internal/config"
	"codex-remote/backend/internal/server"
	"codex-remote/backend/internal/store"
	"codex-remote/backend/internal/tunnel"
)

func main() {
	cfg, err := config.Load(".env")
	if err != nil {
		log.Fatalf("[agentd] invalid configuration: %v", err)
	}

	st, err := store.Open(cfg.DataDir)
	if err != nil {
		log.Fatalf("[agentd] failed to open store: %v", err)
	}

	tmuxAdapter := adapter.NewTmuxAdapter(cfg.TmuxBin)

	var srv *server.Server
	codexBridge := adapter.NewCodexBridge(cfg.CodexBin, func(method string, params json.RawMessage) {
		if srv != nil {
			srv.HandleCodexNotification(method, params)
		}
	})

	srv = server.New(cfg, st, tmuxAdapter, codexBridge)
	srv.AutoStartTunnel()

	httpServer := &http.Server{
		Addr:              cfg.BindAddr,
		Handler:           srv,
		ReadHeaderTimeout: 10 * time.Second,
	}

	// Dedicated Fail-Closed LAN listener (:7682 by default) so paired devices on home Wi-Fi
	// can seamlessly switch from remote tunnel to ultra-low-latency direct LAN.
	// Every request on this listener is tagged with WithRemoteTunnel so valid device Bearer token is mandatory.
	lanAddr := os.Getenv("AGENTD_LAN_ADDR")
	if lanAddr == "" {
		lanAddr = ":7682"
	}
	var lanServer *http.Server
	if lanAddr != "off" && lanAddr != "disabled" {
		lanServer = &http.Server{
			Addr: lanAddr,
			Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				srv.ServeHTTP(w, tunnel.WithRemoteTunnel(r))
			}),
			ReadHeaderTimeout: 10 * time.Second,
			IdleTimeout:       120 * time.Second,
		}
		go func() {
			log.Printf("[agentd] LAN Fail-Closed listener on %s (device token required)", lanAddr)
			if err := lanServer.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
				log.Printf("[agentd] LAN listener warning (%s): %v", lanAddr, err)
			}
		}()
	}

	errCh := make(chan error, 1)
	go func() {
		log.Printf("[agentd] listening on http://%s (env=%s, strictApproval=%v, tmux=%v)",
			cfg.BindAddr, cfg.AppEnv, cfg.ApprovalStrict, tmuxAdapter.Available())
		if cfg.DeviceToken == "" {
			log.Printf("[agentd] WARNING: AGENTD_DEVICE_TOKEN is empty (loopback-only development mode)")
		}
		if err := httpServer.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errCh <- err
		}
	}()

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)

	select {
	case err := <-errCh:
		log.Fatalf("[agentd] server error: %v", err)
	case sig := <-sigCh:
		log.Printf("[agentd] received %s, shutting down gracefully...", sig)
	}

	srv.StopTunnel()
	_ = codexBridge.Close()
	srv.CloseAllClients()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if lanServer != nil {
		_ = lanServer.Shutdown(ctx)
	}
	if err := httpServer.Shutdown(ctx); err != nil {
		log.Printf("[agentd] graceful shutdown error: %v", err)
	}
	log.Printf("[agentd] stopped")
}
