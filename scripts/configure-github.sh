#!/usr/bin/env bash
# Configure a GitHub repository for this project: branches, protection, merge settings and security features.
# Usage: scripts/configure-github.sh [--dry-run] OWNER/REPO
# Requires the GitHub CLI (`gh`) authenticated with admin rights on the repository.
# With --dry-run the `gh api` calls are printed and nothing is executed (no network access).
set -euo pipefail

DRY_RUN=0
REPO=""
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    -h | --help)
      sed -n '2,5p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    */*) REPO="$arg" ;;
    *)
      echo "Unknown argument: $arg" >&2
      exit 2
      ;;
  esac
done
if [ -z "$REPO" ]; then
  echo "Usage: $0 [--dry-run] OWNER/REPO" >&2
  exit 2
fi
if [ "$DRY_RUN" -eq 0 ]; then
  command -v gh >/dev/null || { echo "gh (GitHub CLI) is required" >&2; exit 1; }
fi

# Job names from .github/workflows/ci.yml that must pass before merging.
REQUIRED_CHECKS=("lint" "typecheck" "test (ubuntu-latest)" "build" "gitleaks" "audit" "commitlint" "pr-message")
BRANCHES=("main" "develop")

# Runs `gh api "$@"` or, in dry-run mode, prints it. A JSON body, if any, is read from stdin.
api() {
  if [ "$DRY_RUN" -eq 1 ]; then
    local body="" arg
    for arg in "$@"; do
      if [ "$arg" = "-" ]; then body="$(cat)"; fi
    done
    printf '+ gh api'
    printf ' %q' "$@"
    printf '\n'
    if [ -n "$body" ]; then printf '%s\n' "$body"; fi
  else
    gh api "$@"
  fi
}

checks_json() {
  local first=1 out="["
  for c in "${REQUIRED_CHECKS[@]}"; do
    if [ "$first" -eq 0 ]; then out+=","; fi
    out+="\"$c\""
    first=0
  done
  printf '%s]' "$out"
}

echo "== Repository: $REPO (dry-run: $DRY_RUN)"

echo "== Merge settings: squash only, delete branch on merge, secret scanning and push protection"
api -X PATCH "repos/$REPO" --input - <<'JSON'
{
  "allow_squash_merge": true,
  "allow_merge_commit": false,
  "allow_rebase_merge": false,
  "squash_merge_commit_title": "PR_TITLE",
  "squash_merge_commit_message": "PR_BODY",
  "delete_branch_on_merge": true,
  "security_and_analysis": {
    "secret_scanning": { "status": "enabled" },
    "secret_scanning_push_protection": { "status": "enabled" }
  }
}
JSON

echo "== Vulnerability alerts (Dependabot alerts)"
api -X PUT "repos/$REPO/vulnerability-alerts"

echo "== Private vulnerability reporting"
api -X PUT "repos/$REPO/private-vulnerability-reporting"

echo "== Workflows from fork pull requests: approval required for first-time contributors"
api -X PUT "repos/$REPO/actions/permissions/fork-pr-contributor-approval" -f approval_policy=first_time_contributors

echo "== Ensure the develop branch exists"
if [ "$DRY_RUN" -eq 1 ]; then
  echo "+ gh api repos/$REPO/git/ref/heads/develop   (if missing: create it from the default branch head)"
  api -X POST "repos/$REPO/git/refs" -f ref=refs/heads/develop -f sha="<default-branch-head-sha>"
elif ! gh api "repos/$REPO/git/ref/heads/develop" >/dev/null 2>&1; then
  default_branch="$(gh api "repos/$REPO" --jq .default_branch)"
  sha="$(gh api "repos/$REPO/git/ref/heads/$default_branch" --jq .object.sha)"
  gh api -X POST "repos/$REPO/git/refs" -f ref=refs/heads/develop -f sha="$sha" >/dev/null
  echo "Created develop from $default_branch ($sha)"
else
  echo "develop already exists"
fi

for branch in "${BRANCHES[@]}"; do
  echo "== Protect $branch"
  api -X PUT "repos/$REPO/branches/$branch/protection" --input - <<JSON
{
  "required_status_checks": { "strict": true, "contexts": $(checks_json) },
  "enforce_admins": false,
  "required_pull_request_reviews": {
    "required_approving_review_count": 1,
    "dismiss_stale_reviews": true,
    "require_code_owner_reviews": false
  },
  "restrictions": null,
  "required_linear_history": true,
  "allow_force_pushes": false,
  "allow_deletions": false,
  "required_conversation_resolution": true
}
JSON
done

echo "== Done"
