#!/bin/sh
# Installs cca from source on a machine that has nothing of it yet (macOS or WSL2): clone, build, put `cca` on the
# PATH, link the skill for Claude Code. It never logs in, registers accounts, installs schedules or touches the
# Keychain or ~/.claude.json: those steps need the human and are listed at the end.
#
#   sh install.sh                # or: curl -fsSL <raw url of this file> | sh
#
# Settings (all optional): CCA_REPO_URL (a fork installs itself), CCA_INSTALL_DIR, CCA_BIN_DIR, CCA_SKILLS_DIR,
# CCA_PNPM, CCA_PLATFORM (macos or wsl2, skips the detection). Flag: --no-skill.
set -eu

REPO_URL="${CCA_REPO_URL:-https://github.com/alexandrehpiva/claude-code-account-switcher.git}"
INSTALL_DIR="${CCA_INSTALL_DIR:-$HOME/.local/share/claude-code-account-switcher}"
BIN_DIR="${CCA_BIN_DIR:-$HOME/.local/bin}"
SKILLS_DIR="${CCA_SKILLS_DIR:-$HOME/.claude/skills}"
PNPM="${CCA_PNPM:-pnpm}"
MIN_NODE_MAJOR=24
WITH_SKILL=1
for flag in "$@"; do
  case "$flag" in
    --no-skill) WITH_SKILL=0 ;;
    *) echo "unknown option: $flag" >&2; exit 2 ;;
  esac
done

die() { echo "cca install: $*" >&2; exit 1; }

platform="${CCA_PLATFORM:-}"
if [ -z "$platform" ]; then
  case "$(uname -s)" in
    Darwin) platform=macos ;;
    Linux)
      if [ -n "${WSL_DISTRO_NAME:-}" ] || grep -qi microsoft /proc/version 2>/dev/null; then platform=wsl2; fi ;;
  esac
fi
case "$platform" in
  macos | wsl2) ;;
  *) die "only macOS and WSL2 are supported (this is $(uname -s)). Do not force it: see docs/WSL.md, or fork the project and port it (skills/claude-accounts/references/contribute-fix.md)." ;;
esac

command -v git >/dev/null 2>&1 || die "git is missing (macOS: xcode-select --install; WSL2: sudo apt install git)."
command -v node >/dev/null 2>&1 || die "Node.js $MIN_NODE_MAJOR or newer is missing (macOS: brew install node; WSL2: see docs/WSL.md)."
node_major=$(node -p 'process.versions.node.split(".")[0]')
[ "$node_major" -ge "$MIN_NODE_MAJOR" ] || die "Node.js $MIN_NODE_MAJOR or newer is needed (found $node_major)."
command -v "$PNPM" >/dev/null 2>&1 || die "pnpm is missing (corepack enable, or: npm i -g pnpm@11)."
if [ "$platform" = wsl2 ] && [ "${PWD#/mnt/}" != "$PWD" ]; then
  die "run this from the Linux file system, not from /mnt/<drive>: permissions of 0600 are not honoured there."
fi

if [ -d "$INSTALL_DIR/.git" ]; then
  echo "Already cloned in $INSTALL_DIR (update it later with: cca update apply)."
else
  [ ! -e "$INSTALL_DIR" ] || die "$INSTALL_DIR exists and is not a git checkout; choose another CCA_INSTALL_DIR."
  mkdir -p "$(dirname "$INSTALL_DIR")"
  git clone "$REPO_URL" "$INSTALL_DIR"
fi

cd "$INSTALL_DIR"
"$PNPM" install --frozen-lockfile
"$PNPM" build

mkdir -p "$BIN_DIR"
ln -sfn "$INSTALL_DIR/dist/cli/main.js" "$BIN_DIR/cca"
echo "Linked $BIN_DIR/cca"
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *) echo "Add $BIN_DIR to your PATH (for example in ~/.profile), then open a new terminal." ;;
esac

if [ "$WITH_SKILL" = 1 ]; then
  mkdir -p "$SKILLS_DIR"
  target="$SKILLS_DIR/claude-accounts"
  if [ -e "$target" ] && [ ! -L "$target" ]; then
    echo "Left $target alone: it is a copy, not a link. Move it away and run this again to link the skill."
  else
    ln -sfn "$INSTALL_DIR/skills/claude-accounts" "$target"
    echo "Linked the skill: $target (it follows every update of the checkout)."
  fi
fi

command -v claude >/dev/null 2>&1 || echo "Note: Claude Code (claude) is not on the PATH yet; cca needs it to measure usage."
cat <<MSG

Installed cca $(node -p "require('./package.json').version" 2>/dev/null || echo "?") in $INSTALL_DIR.
Next, with the human present (nothing below can be done for them):
  1. claude mcp add cca -s user -- cca mcp
  2. register the accounts: cca vault import / cca vault login (the sign-in happens in the browser)
  3. cca policy init, then optionally cca auto enable, cca auto install-schedule, cca guard install-schedule
See skills/claude-accounts/references/install.md.
MSG
