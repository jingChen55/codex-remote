package config

import "testing"

func TestConfigFailClosedValidation(t *testing.T) {
	ws := []string{t.TempDir()}

	// Tailscale IP without DeviceToken must fail closed.
	cfg := Config{BindAddr: "100.64.12.8:7681", AllowedWorkspaces: ws}
	if err := cfg.Validate(); err == nil {
		t.Fatal("expected error when binding Tailscale IP without DeviceToken")
	}

	// Tailscale IP with DeviceToken succeeds.
	cfg.DeviceToken = "tok_123456"
	if err := cfg.Validate(); err != nil {
		t.Fatalf("expected Tailscale IP + token to pass, got %v", err)
	}

	// Public IP without ALLOW_PUBLIC_BIND must fail closed even with token.
	pub := Config{BindAddr: "8.8.8.8:7681", DeviceToken: "tok_123456", AllowedWorkspaces: ws}
	if err := pub.Validate(); err == nil {
		t.Fatal("expected error when binding public IP without AllowPublicBind")
	}

	// Loopback without token is allowed for local development.
	local := Config{BindAddr: "127.0.0.1:7681", AllowedWorkspaces: ws}
	if err := local.Validate(); err != nil {
		t.Fatalf("expected loopback dev config to pass, got %v", err)
	}
}
