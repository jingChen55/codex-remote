package config

import (
	"bufio"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"
)

// Config holds runtime configuration for agentd.
type Config struct {
	AppEnv            string
	BindAddr          string
	AllowPublicBind   bool
	DataDir           string
	AllowedWorkspaces []string
	CORSOrigins       []string
	CodexBin          string
	ClaudeBin         string
	TmuxBin           string
	ApprovalStrict    bool
	DeviceToken       string
}

// Load reads configuration from optional .env file and environment variables.
func Load(envFile string) (Config, error) {
	if envFile != "" {
		if err := loadDotEnv(envFile); err != nil && !errors.Is(err, os.ErrNotExist) {
			return Config{}, fmt.Errorf("failed to read env file %q: %w", envFile, err)
		}
	}

	home, homeErr := os.UserHomeDir()
	defaultWorkspace := ""
	if homeErr == nil && home != "" {
		defaultWorkspace = filepath.Join(home, "code")
	}

	cfg := Config{
		AppEnv:          envOrDefault("APP_ENV", "development"),
		BindAddr:        envOrDefault("AGENTD_BIND_ADDR", "127.0.0.1:7681"),
		AllowPublicBind: strings.EqualFold(os.Getenv("ALLOW_PUBLIC_BIND"), "true"),
		DataDir:         envOrDefault("AGENTD_DATA_DIR", "../data"),
		CodexBin:        envOrDefault("CODEX_BIN", "codex"),
		ClaudeBin:       envOrDefault("CLAUDE_BIN", "claude"),
		TmuxBin:         envOrDefault("TMUX_BIN", "tmux"),
		ApprovalStrict:  !strings.EqualFold(os.Getenv("APPROVAL_STRICT_MODE"), "false"),
		DeviceToken:     strings.TrimSpace(os.Getenv("AGENTD_DEVICE_TOKEN")),
	}

	rawOrigins := envOrDefault("AGENTD_CORS_ORIGINS", "http://localhost:5173,http://127.0.0.1:5173,http://localhost,capacitor://localhost,null,file://")
	for _, o := range strings.Split(rawOrigins, ",") {
		if trimmed := strings.TrimSpace(o); trimmed != "" {
			cfg.CORSOrigins = append(cfg.CORSOrigins, trimmed)
		}
	}

	rawWS := envOrDefault("AGENTD_ALLOWED_WORKSPACES", defaultWorkspace)
	for _, part := range strings.Split(rawWS, ",") {
		p := strings.TrimSpace(part)
		if p == "" {
			continue
		}
		if strings.HasPrefix(p, "~/") {
			if homeErr != nil || home == "" {
				return Config{}, fmt.Errorf("cannot expand %q: user home directory unavailable", p)
			}
			p = filepath.Join(home, p[2:])
		}
		abs, err := filepath.Abs(p)
		if err != nil {
			return Config{}, fmt.Errorf("invalid workspace path %q: %w", p, err)
		}
		if resolved, err := filepath.EvalSymlinks(abs); err == nil {
			abs = resolved
		}
		cfg.AllowedWorkspaces = append(cfg.AllowedWorkspaces, filepath.Clean(abs))
	}

	if err := cfg.Validate(); err != nil {
		return Config{}, err
	}
	return cfg, nil
}

// Validate enforces Fail-Closed network, auth, and workspace boundaries.
func (c Config) Validate() error {
	host, _, err := net.SplitHostPort(c.BindAddr)
	if err != nil {
		return errors.New("AGENTD_BIND_ADDR must be host:port")
	}
	if !c.AllowPublicBind && !isPrivateOrLoopbackHost(host) {
		return errors.New("refusing to bind public address without ALLOW_PUBLIC_BIND=true; use 127.0.0.1 or Tailscale 100.64.0.0/10")
	}
	// Fail-Closed: any non-loopback binding (including Tailscale or LAN) requires a device token.
	if !isLoopbackHost(host) && c.DeviceToken == "" {
		return errors.New("AGENTD_DEVICE_TOKEN is required when binding non-loopback address")
	}
	if len(c.AllowedWorkspaces) == 0 {
		return errors.New("AGENTD_ALLOWED_WORKSPACES must contain at least one directory")
	}
	return nil
}

func isLoopbackHost(host string) bool {
	if host == "localhost" {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func isPrivateOrLoopbackHost(host string) bool {
	if isLoopbackHost(host) {
		return true
	}
	ip := net.ParseIP(host)
	if ip == nil {
		return false
	}
	if ip.IsPrivate() {
		return true
	}
	// Tailscale CGNAT range: 100.64.0.0/10
	if ip4 := ip.To4(); ip4 != nil {
		return ip4[0] == 100 && ip4[1] >= 64 && ip4[1] <= 127
	}
	return false
}

func envOrDefault(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func loadDotEnv(path string) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()

	scanner := bufio.NewScanner(f)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		line = strings.TrimPrefix(line, "export ")
		k, v, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		k = strings.TrimSpace(k)
		v = strings.Trim(strings.TrimSpace(v), `"'`)
		if _, exists := os.LookupEnv(k); !exists && k != "" {
			_ = os.Setenv(k, v)
		}
	}
	return scanner.Err()
}
