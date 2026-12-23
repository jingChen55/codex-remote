#!/usr/bin/env bash
set -euo pipefail

if [[ $# -lt 1 ]]; then
  echo "Usage: $0 <project-name>" >&2
  exit 1
fi

project_name="$1"
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$script_dir/.." && pwd)"

cd "$repo_root"

# Replace {{PROJECT_NAME}} placeholder in top-level docs and lessons
for file in README.md AGENTS.md DESIGN.md ARCHITECTURE.md DEPLOYMENT.md docs/LESSONS.md; do
  if [[ -f "$file" ]]; then
    python3 -c '
import pathlib, sys
p = pathlib.Path(sys.argv[1])
p.write_text(p.read_text(encoding="utf-8").replace("{{PROJECT_NAME}}", sys.argv[2]), encoding="utf-8")
' "$file" "$project_name"
  fi
done

chmod +x .githooks/pre-commit

if [[ ! -d .git ]]; then
  git init
fi
git config core.hooksPath .githooks

echo "Initialized project '$project_name' with core.hooksPath=.githooks"
echo "Next steps:"
echo "  1. Fill in DESIGN.md, ARCHITECTURE.md, and DEPLOYMENT.md"
echo "  2. Copy backend/.env.example -> backend/.env (never commit .env)"
