package approval

import (
	"errors"
	"path/filepath"
	"regexp"
	"strings"
)

var ErrOutsideWorkspace = errors.New("target path is outside allowed workspaces")

// Verdict describes the policy decision for an agent action.
type Verdict struct {
	Risk            string // "low" | "medium" | "high"
	RequireApproval bool
	Blocked         bool
	Reason          string
}

// Policy evaluates commands and file writes against security boundaries.
type Policy struct {
	AllowedWorkspaces []string
	StrictMode        bool
}

var (
	highRiskPatterns = []*regexp.Regexp{
		regexp.MustCompile(`(?i)\brm\s+-[a-z]*r[a-z]*f\b`),
		regexp.MustCompile(`(?i)\bgit\s+push\b.*(--force|-f\b)`),
		regexp.MustCompile(`(?i)\bgit\s+reset\s+--hard\b`),
		regexp.MustCompile(`(?i)\bsudo\b`),
		regexp.MustCompile(`(?i)(curl|wget).*\|\s*(sh|bash|zsh)`),
		regexp.MustCompile(`(?i)\bmkfs\b|\bdd\s+if=`),
		regexp.MustCompile(`(?i)\bchmod\s+777\b`),
	}
	mediumRiskPatterns = []*regexp.Regexp{
		regexp.MustCompile(`(?i)\b(npm|pnpm|yarn|bun)\s+(install|add|i)\b`),
		regexp.MustCompile(`(?i)\bgit\s+push\b`),
		regexp.MustCompile(`(?i)\b(migrate|drop\s+table|delete\s+from)\b`),
		regexp.MustCompile(`(?i)\bbrew\s+install\b`),
	}
	// Exact safe read-only commands (only matched when no shell chaining/redirection metacharacters exist).
	safeReadOnlyExact = map[string]struct{}{
		"git status":    {},
		"git diff":      {},
		"git log":       {},
		"ls":            {},
		"ls -la":        {},
		"pwd":           {},
		"go test ./...": {},
		"go vet ./...":  {},
		"npm test":      {},
		"pnpm test":     {},
	}
	shellMetaSplitter = regexp.MustCompile(`(\|\||&&|[;|\n])`)
	shellDangerMeta   = regexp.MustCompile("([;|&`<>\\n]|\\$\\(|\\$\\{)")
)

// EvaluateCommand classifies a shell command safely by splitting compound segments.
func (p Policy) EvaluateCommand(cmd string) Verdict {
	trimmed := strings.TrimSpace(cmd)
	if trimmed == "" {
		return Verdict{Risk: "high", RequireApproval: true, Reason: "empty command requires explicit review"}
	}

	// Scan full string and every compound segment for high-risk patterns first.
	segments := shellMetaSplitter.Split(trimmed, -1)
	for _, seg := range append([]string{trimmed}, segments...) {
		s := strings.TrimSpace(seg)
		if s == "" {
			continue
		}
		for _, re := range highRiskPatterns {
			if re.MatchString(s) {
				return Verdict{
					Risk:            "high",
					RequireApproval: true,
					Reason:          "matched high-risk destructive or privileged command pattern",
				}
			}
		}
	}

	for _, seg := range append([]string{trimmed}, segments...) {
		s := strings.TrimSpace(seg)
		if s == "" {
			continue
		}
		for _, re := range mediumRiskPatterns {
			if re.MatchString(s) {
				return Verdict{
					Risk:            "medium",
					RequireApproval: p.StrictMode,
					Reason:          "matched external mutation or dependency installation pattern",
				}
			}
		}
	}

	// Never allow read-only fast-path if any shell chaining, piping, substitution, or redirection is present.
	if !shellDangerMeta.MatchString(trimmed) {
		normalized := strings.Join(strings.Fields(strings.ToLower(trimmed)), " ")
		if _, ok := safeReadOnlyExact[normalized]; ok {
			return Verdict{Risk: "low", RequireApproval: false, Reason: "safe read-only or test command"}
		}
	}

	// Fail-Closed in strict mode for unrecognized or chained shell commands.
	return Verdict{
		Risk:            "medium",
		RequireApproval: p.StrictMode,
		Reason:          "unclassified or compound command requires confirmation in strict mode",
	}
}

// resolveRealPath resolves symlinks for existing paths or the deepest existing ancestor.
func resolveRealPath(target string) (string, error) {
	abs, err := filepath.Abs(target)
	if err != nil {
		return "", err
	}
	abs = filepath.Clean(abs)
	if resolved, err := filepath.EvalSymlinks(abs); err == nil {
		return filepath.Clean(resolved), nil
	}

	// Walk up until an existing ancestor can be resolved, then re-append remaining segments.
	var suffix []string
	cur := abs
	for {
		parent := filepath.Dir(cur)
		if parent == cur {
			return abs, nil
		}
		suffix = append([]string{filepath.Base(cur)}, suffix...)
		cur = parent
		if resolved, err := filepath.EvalSymlinks(cur); err == nil {
			parts := append([]string{resolved}, suffix...)
			return filepath.Clean(filepath.Join(parts...)), nil
		}
	}
}

// EvaluateFileWrite validates workspace boundary (including symlink resolution) before allowing a file mutation.
func (p Policy) EvaluateFileWrite(targetPath string) (Verdict, error) {
	if strings.TrimSpace(targetPath) == "" {
		return Verdict{Risk: "high", Blocked: true, Reason: "empty target path"}, ErrOutsideWorkspace
	}
	realTarget, err := resolveRealPath(targetPath)
	if err != nil {
		return Verdict{Risk: "high", Blocked: true, Reason: "invalid target path"}, ErrOutsideWorkspace
	}

	for _, root := range p.AllowedWorkspaces {
		realRoot, err := resolveRealPath(root)
		if err != nil {
			continue
		}
		rel, err := filepath.Rel(realRoot, realTarget)
		if err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			return Verdict{
				Risk:            "medium",
				RequireApproval: p.StrictMode,
				Blocked:         false,
				Reason:          "file write inside allowed workspace",
			}, nil
		}
	}

	return Verdict{
		Risk:            "high",
		RequireApproval: true,
		Blocked:         true,
		Reason:          "target path is outside allowed workspaces",
	}, ErrOutsideWorkspace
}
