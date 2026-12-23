package tunnel

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"tailscale.com/tsnet"
)

type ctxKeyRemote struct{}

// WithRemoteTunnel marks an HTTP request as arriving from the embedded tsnet remote listener.
func WithRemoteTunnel(r *http.Request) *http.Request {
	return r.WithContext(context.WithValue(r.Context(), ctxKeyRemote{}, true))
}

// IsRemoteTunnel reports whether an HTTP request arrived via the embedded tsnet remote listener.
func IsRemoteTunnel(ctx context.Context) bool {
	v, _ := ctx.Value(ctxKeyRemote{}).(bool)
	return v
}

// Status represents the live state of the embedded Tailscale (tsnet) + Funnel tunnel.
type Status struct {
	State         string `json:"state"` // "stopped" | "starting" | "needs_login" | "running" | "error"
	Hostname      string `json:"hostname"`
	FunnelEnabled bool   `json:"funnelEnabled"`
	FunnelActive  bool   `json:"funnelActive"`
	AuthURL       string `json:"authUrl,omitempty"`
	TailscaleIP   string `json:"tailscaleIp,omitempty"`
	DNSName       string `json:"dnsName,omitempty"`
	PublicURL     string `json:"publicUrl,omitempty"`
	LastError     string `json:"lastError,omitempty"`
}

// StartOptions configures starting the embedded tsnet node.
type StartOptions struct {
	Hostname string `json:"hostname"`
	AuthKey  string `json:"authKey"`
	Funnel   bool   `json:"funnel"`
}

type savedConfig struct {
	Enabled  bool   `json:"enabled"`
	Hostname string `json:"hostname"`
	Funnel   bool   `json:"funnel"`
}

// Manager owns the lifecycle of the embedded tsnet.Server inside agentd.
type Manager struct {
	dataDir string
	handler http.Handler

	mu     sync.Mutex
	status Status
	cancel context.CancelFunc
	tsSrv  *tsnet.Server
	httpSv *http.Server
	ln     net.Listener
}

// NewManager creates an embedded tsnet tunnel manager backed by dataDir.
func NewManager(dataDir string) *Manager {
	if dataDir == "" {
		dataDir = filepath.Join(os.TempDir(), "codex-remote-tsnet")
	}
	return &Manager{
		dataDir: dataDir,
		status: Status{
			State:         "stopped",
			Hostname:      "codex-remote",
			FunnelEnabled: true,
		},
	}
}

// SetHandler attaches the HTTP handler served over the tsnet listener.
func (m *Manager) SetHandler(h http.Handler) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.handler = h
}

// Status returns a snapshot of the current tunnel status.
func (m *Manager) Status() Status {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.status
}

// PublicURL returns the active HTTPS Funnel (or Tailnet TLS) URL if running.
func (m *Manager) PublicURL() string {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.status.State == "running" {
		return m.status.PublicURL
	}
	return ""
}

// AutoStartIfEnabled restores the embedded tunnel on boot if previously enabled by the user.
func (m *Manager) AutoStartIfEnabled() {
	cfg := m.loadConfig()
	if cfg.Enabled {
		_, _ = m.Start(StartOptions{
			Hostname: cfg.Hostname,
			Funnel:   cfg.Funnel,
		})
	}
}

// Start boots the embedded tsnet node and exposes the handler via Tailscale Funnel (or TLS).
func (m *Manager) Start(opts StartOptions) (Status, error) {
	hostname := sanitizeHostname(opts.Hostname)
	if hostname == "" {
		hostname = "codex-remote"
	}

	m.mu.Lock()
	if m.handler == nil {
		m.mu.Unlock()
		return m.Status(), fmt.Errorf("tunnel handler not configured")
	}
	// Stop any previous instance cleanly before starting a new one.
	m.stopLocked()

	stateDir := filepath.Join(m.dataDir, "tsnet")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		m.mu.Unlock()
		return m.Status(), err
	}

	ctx, cancel := context.WithCancel(context.Background())
	tsSrv := &tsnet.Server{
		Dir:      stateDir,
		Hostname: hostname,
		AuthKey:  strings.TrimSpace(opts.AuthKey),
		Logf: func(format string, args ...any) {
			msg := fmt.Sprintf(format, args...)
			if strings.Contains(msg, "error") || strings.Contains(msg, "failed") || strings.Contains(msg, "timeout") {
				log.Printf("[tsnet] %s", msg)
			}
		},
	}

	m.cancel = cancel
	m.tsSrv = tsSrv
	m.status = Status{
		State:         "starting",
		Hostname:      hostname,
		FunnelEnabled: opts.Funnel,
	}
	handler := m.handler
	m.mu.Unlock()

	m.saveConfig(savedConfig{Enabled: true, Hostname: hostname, Funnel: opts.Funnel})

	go m.runLoop(ctx, tsSrv, handler, hostname, opts.Funnel)
	return m.Status(), nil
}

// Stop tears down the embedded tsnet node and clears auto-start persistence (user-initiated).
func (m *Manager) Stop() Status {
	m.mu.Lock()
	hostname := m.status.Hostname
	funnel := m.status.FunnelEnabled
	m.stopLocked()
	m.status = Status{
		State:         "stopped",
		Hostname:      hostname,
		FunnelEnabled: funnel,
	}
	st := m.status
	m.mu.Unlock()

	m.saveConfig(savedConfig{Enabled: false, Hostname: hostname, Funnel: funnel})
	return st
}

// Close tears down the embedded tsnet node during process shutdown WITHOUT clearing auto-start persistence.
func (m *Manager) Close() {
	m.mu.Lock()
	m.stopLocked()
	m.mu.Unlock()
}

func (m *Manager) stopLocked() {
	if m.cancel != nil {
		m.cancel()
		m.cancel = nil
	}
	if m.httpSv != nil {
		_ = m.httpSv.Close()
		m.httpSv = nil
	}
	if m.ln != nil {
		_ = m.ln.Close()
		m.ln = nil
	}
	if m.tsSrv != nil {
		_ = m.tsSrv.Close()
		m.tsSrv = nil
	}
}

func (m *Manager) runLoop(ctx context.Context, tsSrv *tsnet.Server, handler http.Handler, hostname string, wantFunnel bool) {
	// Quick DNS check to surface Clash/proxy Fake-IP (198.18.0.0/15) conflicts early.
	if fakeIP := detectTailscaleFakeIP(ctx); fakeIP != "" {
		log.Printf("[tsnet] WARNING: controlplane.tailscale.com resolved to Fake-IP %s", fakeIP)
		m.mu.Lock()
		if m.tsSrv == tsSrv {
			m.status.LastError = fmt.Sprintf("检测到 Tailscale 域名解析到代理 Fake-IP (%s)，请在代理 fake-ip-filter 放行 *.tailscale.com 和 *.ts.net", fakeIP)
		}
		m.mu.Unlock()
	}

	if err := tsSrv.Start(); err != nil {
		m.setError(tsSrv, "启动内嵌 Tailscale 失败："+err.Error())
		return
	}

	lc, err := tsSrv.LocalClient()
	if err != nil {
		m.setError(tsSrv, "获取 Tailscale LocalClient 失败："+err.Error())
		return
	}

	// Wait until node reaches Running state, surfacing AuthURL for one-click browser login.
	ticker := time.NewTicker(1 * time.Second)
	defer ticker.Stop()
	startedAt := time.Now()

	var dnsName, tsIP string
	for {
		st, err := lc.Status(ctx)
		if err == nil && st != nil {
			if st.BackendState == "Running" {
				if st.Self != nil {
					dnsName = strings.TrimSuffix(st.Self.DNSName, ".")
				}
				if ip4, _ := tsSrv.TailscaleIPs(); ip4.IsValid() {
					tsIP = ip4.String()
				}
				break
			}
			if st.AuthURL != "" {
				m.mu.Lock()
				if m.tsSrv == tsSrv {
					m.status.State = "needs_login"
					m.status.AuthURL = st.AuthURL
					m.status.LastError = ""
				}
				m.mu.Unlock()
			} else if time.Since(startedAt) > 25*time.Second {
				m.mu.Lock()
				if m.tsSrv == tsSrv && m.status.LastError == "" {
					m.status.LastError = fmt.Sprintf("远程通道连接耗时较长（当前状态：%s），请检查网络或代理对 *.tailscale.com 的放行", st.BackendState)
				}
				m.mu.Unlock()
			}
		}

		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}

	if ctx.Err() != nil {
		return
	}

	var ln net.Listener
	funnelActive := false
	warnErr := ""

	if wantFunnel {
		ln, err = tsSrv.ListenFunnel("tcp", ":443")
		if err != nil {
			log.Printf("[tsnet] ListenFunnel failed, falling back to Tailnet TLS: %v", err)
			warnErr = "Funnel 尚未在你的 Tailscale 控制台启用，当前仅 Tailnet 内网可访问。请在 Tailscale Admin 开启 Funnel 后重试。"
			ln, err = tsSrv.ListenTLS("tcp", ":443")
		} else {
			funnelActive = true
		}
	} else {
		ln, err = tsSrv.ListenTLS("tcp", ":443")
	}

	if err != nil {
		m.setError(tsSrv, "监听 HTTPS 端口失败（请确认 Tailscale 控制台已开启 HTTPS/MagicDNS）："+err.Error())
		return
	}

	publicURL := ""
	if dnsName != "" {
		publicURL = "https://" + dnsName
	} else if tsIP != "" {
		publicURL = "https://" + tsIP
	}

	wrapped := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		handler.ServeHTTP(w, WithRemoteTunnel(r))
	})

	// Disable HTTP/2 (TLSNextProto empty map) so stdlib WebSocket http.Hijacker works reliably over Funnel/TLS.
	httpSv := &http.Server{
		Handler:           wrapped,
		ReadHeaderTimeout: 15 * time.Second,
		IdleTimeout:       120 * time.Second,
		TLSNextProto:      make(map[string]func(*http.Server, *tls.Conn, http.Handler)),
	}

	m.mu.Lock()
	if m.tsSrv != tsSrv {
		m.mu.Unlock()
		_ = ln.Close()
		return
	}
	m.ln = ln
	m.httpSv = httpSv
	m.status = Status{
		State:         "running",
		Hostname:      hostname,
		FunnelEnabled: wantFunnel,
		FunnelActive:  funnelActive,
		AuthURL:       "",
		TailscaleIP:   tsIP,
		DNSName:       dnsName,
		PublicURL:     publicURL,
		LastError:     warnErr,
	}
	m.mu.Unlock()

	log.Printf("[tsnet] ready: publicURL=%s funnel=%v ip=%s", publicURL, funnelActive, tsIP)
	if err := httpSv.Serve(ln); err != nil && ctx.Err() == nil {
		m.setError(tsSrv, "远程隧道服务中断："+err.Error())
	}
}

func (m *Manager) setError(tsSrv *tsnet.Server, msg string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.tsSrv != tsSrv {
		return
	}
	m.status.State = "error"
	m.status.LastError = msg
}

func (m *Manager) configPath() string {
	return filepath.Join(m.dataDir, "tunnel.json")
}

func (m *Manager) loadConfig() savedConfig {
	raw, err := os.ReadFile(m.configPath())
	if err != nil {
		return savedConfig{Hostname: "codex-remote", Funnel: true}
	}
	var cfg savedConfig
	if json.Unmarshal(raw, &cfg) != nil {
		return savedConfig{Hostname: "codex-remote", Funnel: true}
	}
	if cfg.Hostname == "" {
		cfg.Hostname = "codex-remote"
	}
	return cfg
}

func (m *Manager) saveConfig(cfg savedConfig) {
	_ = os.MkdirAll(m.dataDir, 0o700)
	raw, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return
	}
	_ = os.WriteFile(m.configPath(), raw, 0o600)
}

func sanitizeHostname(raw string) string {
	raw = strings.ToLower(strings.TrimSpace(raw))
	var b strings.Builder
	for _, r := range raw {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-' {
			b.WriteRune(r)
		}
	}
	return strings.Trim(b.String(), "-")
}

func detectTailscaleFakeIP(ctx context.Context) string {
	lookupCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	addrs, err := net.DefaultResolver.LookupIPAddr(lookupCtx, "controlplane.tailscale.com")
	if err != nil {
		return ""
	}
	for _, a := range addrs {
		ip4 := a.IP.To4()
		if ip4 != nil && ip4[0] == 198 && (ip4[1] == 18 || ip4[1] == 19) {
			return ip4.String()
		}
	}
	return ""
}
