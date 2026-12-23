package adapter

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os/exec"
	"strconv"
	"strings"
)

var ErrTmuxUnavailable = errors.New("tmux binary not found on host")

// TmuxSession describes an active host tmux session.
type TmuxSession struct {
	Name     string `json:"name"`
	Windows  int    `json:"windows"`
	Attached bool   `json:"attached"`
}

// TmuxAdapter bridges host tmux sessions for fallback and direct terminal takeover.
type TmuxAdapter struct {
	Bin string
}

// NewTmuxAdapter constructs a TmuxAdapter with the configured binary path.
func NewTmuxAdapter(bin string) *TmuxAdapter {
	if bin == "" {
		bin = "tmux"
	}
	return &TmuxAdapter{Bin: bin}
}

// Available reports whether the tmux executable is present on the host.
func (t *TmuxAdapter) Available() bool {
	_, err := exec.LookPath(t.Bin)
	return err == nil
}

func (t *TmuxAdapter) run(ctx context.Context, args ...string) (string, error) {
	if !t.Available() {
		return "", ErrTmuxUnavailable
	}
	cmd := exec.CommandContext(ctx, t.Bin, args...)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = err.Error()
		}
		return "", fmt.Errorf("tmux %s: %s", strings.Join(args, " "), msg)
	}
	return stdout.String(), nil
}

// ListSessions returns active tmux sessions on the host.
func (t *TmuxAdapter) ListSessions(ctx context.Context) ([]TmuxSession, error) {
	out, err := t.run(ctx, "list-sessions", "-F", "#{session_name}\t#{session_windows}\t#{session_attached}")
	if err != nil {
		if strings.Contains(err.Error(), "no server running") {
			return []TmuxSession{}, nil
		}
		return nil, err
	}

	var sessions []TmuxSession
	for _, line := range strings.Split(strings.TrimSpace(out), "\n") {
		if line == "" {
			continue
		}
		parts := strings.Split(line, "\t")
		if len(parts) < 3 {
			continue
		}
		wins, _ := strconv.Atoi(parts[1])
		sessions = append(sessions, TmuxSession{
			Name:     parts[0],
			Windows:  wins,
			Attached: parts[2] != "0",
		})
	}
	return sessions, nil
}

// CreateSession creates a detached tmux session in cwd running optional command.
func (t *TmuxAdapter) CreateSession(ctx context.Context, name, cwd, command string) error {
	if strings.TrimSpace(name) == "" {
		return errors.New("tmux session name is required")
	}
	args := []string{"new-session", "-d", "-s", name}
	if cwd != "" {
		args = append(args, "-c", cwd)
	}
	if command != "" {
		args = append(args, command)
	}
	_, err := t.run(ctx, args...)
	return err
}

// SendKeys delivers input or control keys (e.g. C-c, Enter) to a tmux session.
func (t *TmuxAdapter) SendKeys(ctx context.Context, session, keys string, enter bool) error {
	args := []string{"send-keys", "-t", session, keys}
	if enter {
		args = append(args, "Enter")
	}
	_, err := t.run(ctx, args...)
	return err
}

// CapturePane captures the last N lines of a tmux pane for mobile/desktop mirroring.
func (t *TmuxAdapter) CapturePane(ctx context.Context, session string, lines int) (string, error) {
	if lines <= 0 {
		lines = 120
	}
	return t.run(ctx, "capture-pane", "-p", "-t", session, "-S", fmt.Sprintf("-%d", lines))
}
