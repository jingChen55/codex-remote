package server

import (
	"context"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

type dirEntryView struct {
	Name  string `json:"name"`
	Path  string `json:"path"`
	IsGit bool   `json:"isGit"`
}

func detectGitBranch(cwd string) string {
	if cwd == "" {
		return ""
	}
	ctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
	defer cancel()
	out, err := exec.CommandContext(ctx, "git", "-C", cwd, "rev-parse", "--abbrev-ref", "HEAD").Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}

// handleListDirs serves GET /api/fs/dirs?path=... for cross-device (desktop/web/mobile) folder selection.
func (s *Server) handleListDirs(w http.ResponseWriter, r *http.Request) {
	home, _ := os.UserHomeDir()
	rawPath := strings.TrimSpace(r.URL.Query().Get("path"))
	if rawPath == "" {
		if home != "" {
			rawPath = home
		} else if len(s.cfg.AllowedWorkspaces) > 0 {
			rawPath = s.cfg.AllowedWorkspaces[0]
		} else {
			rawPath = "/"
		}
	}
	if strings.HasPrefix(rawPath, "~/") && home != "" {
		rawPath = filepath.Join(home, rawPath[2:])
	}
	absPath, err := filepath.Abs(filepath.Clean(rawPath))
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid_path", err.Error())
		return
	}
	info, err := os.Stat(absPath)
	if err != nil || !info.IsDir() {
		writeError(w, http.StatusNotFound, "dir_not_found", "directory does not exist")
		return
	}

	entries, err := os.ReadDir(absPath)
	if err != nil {
		writeError(w, http.StatusForbidden, "dir_unreadable", err.Error())
		return
	}

	dirs := make([]dirEntryView, 0, len(entries))
	for _, e := range entries {
		name := e.Name()
		if strings.HasPrefix(name, ".") || name == "node_modules" || name == "Library" {
			continue
		}
		if !e.IsDir() {
			continue
		}
		full := filepath.Join(absPath, name)
		_, gitErr := os.Stat(filepath.Join(full, ".git"))
		dirs = append(dirs, dirEntryView{
			Name:  name,
			Path:  full,
			IsGit: gitErr == nil,
		})
	}
	sort.Slice(dirs, func(i, j int) bool {
		if dirs[i].IsGit != dirs[j].IsGit {
			return dirs[i].IsGit
		}
		return strings.ToLower(dirs[i].Name) < strings.ToLower(dirs[j].Name)
	})
	if len(dirs) > 150 {
		dirs = dirs[:150]
	}

	parent := filepath.Dir(absPath)
	if parent == absPath {
		parent = ""
	}
	_, curGitErr := os.Stat(filepath.Join(absPath, ".git"))
	writeJSON(w, http.StatusOK, map[string]any{
		"current": absPath,
		"parent":  parent,
		"home":    home,
		"isGit":   curGitErr == nil,
		"dirs":    dirs,
	})
}
