package server

import (
	"net/http"

	"codex-remote/backend/internal/tunnel"
)

func (s *Server) handleTunnelStatus(w http.ResponseWriter, r *http.Request) {
	if s.tunnel == nil {
		writeJSON(w, http.StatusOK, tunnel.Status{State: "stopped"})
		return
	}
	writeJSON(w, http.StatusOK, s.tunnel.Status())
}

func (s *Server) handleTunnelStart(w http.ResponseWriter, r *http.Request) {
	if tunnel.IsRemoteTunnel(r.Context()) {
		writeError(w, http.StatusForbidden, "local_only", "tunnel control is only allowed from the host machine")
		return
	}
	var req struct {
		Hostname string `json:"hostname"`
		AuthKey  string `json:"authKey"`
		Funnel   *bool  `json:"funnel"`
	}
	_ = decodeJSONBody(w, r, &req)
	funnel := true
	if req.Funnel != nil {
		funnel = *req.Funnel
	}
	st, err := s.tunnel.Start(tunnel.StartOptions{
		Hostname: req.Hostname,
		AuthKey:  req.AuthKey,
		Funnel:   funnel,
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "tunnel_start_failed", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, st)
}

func (s *Server) handleTunnelStop(w http.ResponseWriter, r *http.Request) {
	if tunnel.IsRemoteTunnel(r.Context()) {
		writeError(w, http.StatusForbidden, "local_only", "tunnel control is only allowed from the host machine")
		return
	}
	st := s.tunnel.Stop()
	writeJSON(w, http.StatusOK, st)
}
