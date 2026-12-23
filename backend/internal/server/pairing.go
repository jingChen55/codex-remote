package server

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"net"
	"net/http"
	"os"
	"strings"
	"time"

	"codex-remote/backend/internal/model"
	"codex-remote/backend/internal/store"
)

const (
	pairingCodeTTL  = 5 * time.Minute
	pairingAlphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789" // excludes ambiguous 0/O/1/I
)

type pairingChallenge struct {
	Code      string
	ExpiresAt int64
	Used      bool
}

type deviceView struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Platform    string `json:"platform"`
	TokenPrefix string `json:"tokenPrefix"`
	CreatedAt   int64  `json:"createdAt"`
	LastSeenAt  int64  `json:"lastSeenAt"`
	Revoked     bool   `json:"revoked"`
}

func toDeviceView(d model.PairedDevice) deviceView {
	return deviceView{
		ID:          d.ID,
		Name:        d.Name,
		Platform:    d.Platform,
		TokenPrefix: d.TokenPrefix,
		CreatedAt:   d.CreatedAt,
		LastSeenAt:  d.LastSeenAt,
		Revoked:     d.Revoked,
	}
}

func hashToken(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

func (s *Server) verifyToken(token string) bool {
	if s.cfg.DeviceToken != "" && subtle.ConstantTimeCompare([]byte(token), []byte(s.cfg.DeviceToken)) == 1 {
		return true
	}
	if token == "" {
		return false
	}
	if _, ok := s.store.MatchDeviceTokenHash(hashToken(token)); ok {
		return true
	}
	return false
}

func (s *Server) authRequired() bool {
	if s.cfg.DeviceToken != "" {
		return true
	}
	for _, d := range s.store.ListDevices() {
		if !d.Revoked {
			return true
		}
	}
	return false
}

func generatePairingCode() string {
	var raw [6]byte
	_, _ = rand.Read(raw[:])
	out := make([]byte, 6)
	for i := 0; i < 6; i++ {
		out[i] = pairingAlphabet[int(raw[i])%len(pairingAlphabet)]
	}
	return string(out[:3]) + "-" + string(out[3:])
}

func normalizePairingCode(code string) string {
	cleaned := strings.ToUpper(strings.ReplaceAll(strings.TrimSpace(code), "-", ""))
	if len(cleaned) == 6 {
		return cleaned[:3] + "-" + cleaned[3:]
	}
	return cleaned
}

func generateDeviceToken() string {
	var raw [32]byte
	_, _ = rand.Read(raw[:])
	return "crd_" + hex.EncodeToString(raw[:])
}

func discoverHostEndpoints(bindAddr string) (hostName string, tailscaleIPs []string, lanIPs []string) {
	hostName, _ = os.Hostname()
	if hostName == "" {
		hostName = "Codex Host"
	}
	_, port, err := net.SplitHostPort(bindAddr)
	if err != nil || port == "" {
		port = "7681"
	}

	ifaces, err := net.Interfaces()
	if err != nil {
		return hostName, nil, nil
	}
	for _, iface := range ifaces {
		if (iface.Flags&net.FlagUp) == 0 || (iface.Flags&net.FlagLoopback) != 0 {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, a := range addrs {
			ipNet, ok := a.(*net.IPNet)
			if !ok {
				continue
			}
			ip4 := ipNet.IP.To4()
			if ip4 == nil || ip4.IsLoopback() || ip4.IsLinkLocalUnicast() {
				continue
			}
			endpoint := "http://" + ip4.String() + ":" + port
			if ip4[0] == 100 && ip4[1] >= 64 && ip4[1] <= 127 {
				tailscaleIPs = append(tailscaleIPs, endpoint)
			} else if ip4.IsPrivate() {
				lanIPs = append(lanIPs, endpoint)
			}
		}
	}
	return hostName, tailscaleIPs, lanIPs
}

// handlePairingStart issues a one-time 5-minute pairing code and discovers host Tailscale/LAN addresses.
func (s *Server) handlePairingStart(w http.ResponseWriter, r *http.Request) {
	code := generatePairingCode()
	expiresAt := time.Now().Add(pairingCodeTTL).UnixMilli()

	s.pairMu.Lock()
	now := time.Now().UnixMilli()
	for k, v := range s.pairCodes {
		if v.Used || v.ExpiresAt < now {
			delete(s.pairCodes, k)
		}
	}
	s.pairCodes[code] = &pairingChallenge{
		Code:      code,
		ExpiresAt: expiresAt,
	}
	s.pairMu.Unlock()

	hostName, tailscaleIPs, lanIPs := discoverHostEndpoints("0.0.0.0:7682")
	var endpoints []string
	if s.tunnel != nil {
		if pub := s.tunnel.PublicURL(); pub != "" {
			endpoints = append(endpoints, pub)
			tailscaleIPs = append([]string{pub}, tailscaleIPs...)
		}
	}
	endpoints = append(endpoints, tailscaleIPs...)
	endpoints = append(endpoints, lanIPs...)
	// Deduplicate endpoints while keeping priority order (Funnel HTTPS > Tailscale IP > LAN IP)
	seen := make(map[string]struct{}, len(endpoints))
	deduped := make([]string, 0, len(endpoints))
	for _, ep := range endpoints {
		if _, ok := seen[ep]; ok {
			continue
		}
		seen[ep] = struct{}{}
		deduped = append(deduped, ep)
	}
	endpoints = deduped

	writeJSON(w, http.StatusCreated, map[string]any{
		"code":         code,
		"expiresAt":    expiresAt,
		"hostName":     hostName,
		"tailscaleIPs": tailscaleIPs,
		"lanIPs":       lanIPs,
		"endpoints":    endpoints,
	})
}

// handlePairingClaim exchanges a valid one-time pairing code for a long-lived device token.
func (s *Server) handlePairingClaim(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Code     string `json:"code"`
		Name     string `json:"name"`
		Platform string `json:"platform"`
	}
	if err := decodeJSONBody(w, r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_json", err.Error())
		return
	}
	normCode := normalizePairingCode(req.Code)
	if normCode == "" {
		writeError(w, http.StatusBadRequest, "missing_code", "pairing code is required")
		return
	}

	s.pairMu.Lock()
	ch, ok := s.pairCodes[normCode]
	if !ok || ch.Used || time.Now().UnixMilli() > ch.ExpiresAt {
		s.pairMu.Unlock()
		writeError(w, http.StatusUnauthorized, "invalid_pairing_code", "pairing code is invalid, expired, or already used")
		return
	}
	ch.Used = true
	delete(s.pairCodes, normCode)
	s.pairMu.Unlock()

	name := strings.TrimSpace(req.Name)
	if name == "" {
		name = "移动设备"
	}
	platform := strings.TrimSpace(req.Platform)
	if platform == "" {
		platform = "Mobile"
	}

	token := generateDeviceToken()
	dev, err := s.store.RegisterDevice(model.PairedDevice{
		ID:          newID("dev"),
		Name:        name,
		Platform:    platform,
		TokenHash:   hashToken(token),
		TokenPrefix: token[:10] + "…",
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "store_error", err.Error())
		return
	}

	view := toDeviceView(dev)
	s.BroadcastEvent(model.Envelope{
		V:    1,
		Type: "event",
		Seq:  s.store.CurrentSeq() + 1,
		Payload: model.EventData{
			Kind: "device.updated",
			Data: view,
		},
		TS: time.Now().UnixMilli(),
	})

	writeJSON(w, http.StatusCreated, map[string]any{
		"device": view,
		"token":  token,
	})
}

func (s *Server) handleListDevices(w http.ResponseWriter, r *http.Request) {
	raw := s.store.ListDevices()
	out := make([]deviceView, 0, len(raw))
	for _, d := range raw {
		out = append(out, toDeviceView(d))
	}
	writeJSON(w, http.StatusOK, map[string]any{"devices": out})
}

func (s *Server) handleRevokeDevice(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	dev, err := s.store.RevokeDevice(id, "host")
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeError(w, http.StatusNotFound, "device_not_found", "device does not exist")
			return
		}
		writeError(w, http.StatusInternalServerError, "store_error", err.Error())
		return
	}
	view := toDeviceView(dev)
	s.BroadcastEvent(model.Envelope{
		V:    1,
		Type: "event",
		Seq:  s.store.CurrentSeq() + 1,
		Payload: model.EventData{
			Kind: "device.updated",
			Data: view,
		},
		TS: time.Now().UnixMilli(),
	})
	writeJSON(w, http.StatusOK, view)
}

func (s *Server) handleDeleteDevice(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if err := s.store.DeleteDevice(id, "host"); err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeError(w, http.StatusNotFound, "device_not_found", "device does not exist")
			return
		}
		if errors.Is(err, store.ErrDeviceNotRevoked) {
			writeError(w, http.StatusConflict, "device_not_revoked", "only revoked devices can be deleted")
			return
		}
		writeError(w, http.StatusInternalServerError, "store_error", err.Error())
		return
	}
	s.BroadcastEvent(model.Envelope{
		V:    1,
		Type: "event",
		Seq:  s.store.CurrentSeq() + 1,
		Payload: model.EventData{
			Kind: "device.deleted",
			Data: map[string]string{"id": id},
		},
		TS: time.Now().UnixMilli(),
	})
	writeJSON(w, http.StatusOK, map[string]any{"deleted": id})
}
