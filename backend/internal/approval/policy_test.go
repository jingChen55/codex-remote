package approval

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestEvaluateCommand(t *testing.T) {
	p := Policy{AllowedWorkspaces: []string{"/tmp/ws"}, StrictMode: true}

	cases := []struct {
		cmd          string
		wantRisk     string
		wantApproval bool
	}{
		{"rm -rf /tmp/foo", "high", true},
		{"git push origin main --force", "high", true},
		{"sudo reboot", "high", true},
		{"pnpm install lodash", "medium", true},
		{"git status", "low", false},
		{"go test ./...", "low", false},
		// Compound command bypass attempts MUST require approval.
		{`git status && python3 -c "import os"`, "medium", true},
		{"ls; chmod 777 /", "high", true},
		{"git status | sh", "medium", true},
		{"ls $(whoami)", "medium", true},
	}

	for _, tc := range cases {
		v := p.EvaluateCommand(tc.cmd)
		if v.Risk != tc.wantRisk || v.RequireApproval != tc.wantApproval {
			t.Errorf("EvaluateCommand(%q) = {risk:%s, approve:%v}, want {risk:%s, approve:%v}",
				tc.cmd, v.Risk, v.RequireApproval, tc.wantRisk, tc.wantApproval)
		}
	}
}

func TestEvaluateFileWriteBoundaryAndSymlinkEscape(t *testing.T) {
	ws := t.TempDir()
	outside := t.TempDir()
	p := Policy{AllowedWorkspaces: []string{ws}, StrictMode: true}

	inside := filepath.Join(ws, "src", "main.go")
	v, err := p.EvaluateFileWrite(inside)
	if err != nil || v.Blocked {
		t.Fatalf("expected inside path %q to be allowed, got v=%+v err=%v", inside, v, err)
	}

	traversal := filepath.Join(ws, "..", "etc", "passwd")
	v, err = p.EvaluateFileWrite(traversal)
	if !errors.Is(err, ErrOutsideWorkspace) || !v.Blocked {
		t.Fatalf("expected traversal path %q to be blocked, got v=%+v err=%v", traversal, v, err)
	}

	// Symlink inside workspace pointing outside workspace MUST be blocked.
	linkPath := filepath.Join(ws, "escape")
	if err := os.Symlink(outside, linkPath); err != nil {
		t.Fatalf("os.Symlink: %v", err)
	}
	escapedTarget := filepath.Join(linkPath, "pwn.txt")
	v, err = p.EvaluateFileWrite(escapedTarget)
	if !errors.Is(err, ErrOutsideWorkspace) || !v.Blocked {
		t.Fatalf("expected symlink escape path %q to be blocked, got v=%+v err=%v", escapedTarget, v, err)
	}
}
