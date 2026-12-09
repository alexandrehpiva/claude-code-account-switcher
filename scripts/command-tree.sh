#!/usr/bin/env bash
# Prints the recursive command tree of a cca CLI by reading `--help` only (nothing is executed besides help).
# Usage: scripts/command-tree.sh <cli-entry> [help-dir]
#   <cli-entry>  a command or script to run with node semantics: a .js file is run with `node`, anything else directly.
#   [help-dir]   optional folder where the raw `--help` text of every command is saved.
# Run it with HOME and CCA_HOME pointed at a temp folder so nothing real is read. Output: one line per command
# path, then one indented line per option of that command.
set -euo pipefail

entry="${1:?usage: command-tree.sh <cli-entry> [help-dir]}"
help_dir="${2:-}"
[[ -n "$help_dir" ]] && mkdir -p "$help_dir"

run_help() {
  if [[ "$entry" == *.js ]]; then node "$entry" "$@" --help; else "$entry" "$@" --help; fi
}

# Subcommand names from the "Commands:" section (two-space indent; wrapped description lines are indented deeper).
subcommands_of() {
  awk '
    /^Commands:/ { in_commands = 1; next }
    /^[A-Za-z]/ { in_commands = 0 }
    in_commands && /^  [^ ]/ { print $1 }
  ' | grep -vx 'help' || true
}

# Option specs from the "Options:" section (text up to the first run of two or more spaces).
options_of() {
  awk '
    /^Options:/ { in_options = 1; next }
    /^[A-Za-z]/ { in_options = 0 }
    in_options && /^  -/ {
      line = substr($0, 3)
      split(line, parts, /  +/)
      print parts[1]
    }
  '
}

walk() {
  local text path_label
  text="$(run_help "$@")"
  path_label="${*:-<root>}"
  printf '%s\n' "$path_label"
  while IFS= read -r option; do
    [[ -n "$option" ]] && printf '    option: %s\n' "$option"
  done < <(printf '%s\n' "$text" | options_of)
  if [[ -n "$help_dir" ]]; then
    local file="${path_label// /__}"
    printf '%s\n' "$text" >"$help_dir/${file//[<>]/}.txt"
  fi
  while IFS= read -r child; do
    [[ -n "$child" ]] && walk "$@" "$child"
  done < <(printf '%s\n' "$text" | subcommands_of)
}

walk
