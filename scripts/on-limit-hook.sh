#!/bin/sh
# Claude Code StopFailure hook: when a response fails (e.g. usage limit), immediately starts a run of auto-swap
# with a fresh measurement, in the background, without holding Claude Code up. The run ignores the adaptive
# wait of the schedule and the minimum interval between swaps; the swap rule is otherwise the same as the
# scheduled one (it only swaps if the active account is past its exit, projected to overflow, or blocked).
#
# Many sessions fail at the same moment when an account reaches its limit, and each one fires this hook. Starting a
# process per failure would only pile up waiters, so launches within CCA_HOOK_DEBOUNCE_SECONDS (default 3) of the
# previous one are skipped: the run already under way measures fresh and swaps. This is only an optimisation; the
# single-flight run lock inside `cca auto` is what guarantees that one swap is delivered at a time.
#
# The event JSON on stdin is also handed to `cca wake record`, which notes which session stopped (id, folder, the
# claude pid, the account active at that moment) so it can be woken after a swap. That is not debounced: every
# failing session is a different session. It runs in the background and the hook exits 0 whatever happens to it.
payload=$(cat 2>/dev/null) # the event JSON; cca measures on its own, so the swap run does not need it
hook_parent=$PPID
# The repository root is two levels above this script; resolve symlinks when the platform can.
self=$(readlink -f "$0" 2>/dev/null) || self="$0"
[ -n "$self" ] || self="$0"
dir=$(cd "$(dirname "$self")/.." 2>/dev/null && pwd) || exit 0
home="${CCA_HOME:-$HOME/.claude-accounts}"
log="$home/auto.log"
node_bin="${CCA_NODE:-$(command -v node)}"
debounce="${CCA_HOOK_DEBOUNCE_SECONDS:-3}"
marker="$home/limit-hook.launching"
mkdir -p "$home" 2>/dev/null
[ -n "$node_bin" ] || exit 0
if [ -n "$payload" ]; then
  { printf '%s\n' "$payload" | nohup "$node_bin" "$dir/dist/cli/main.js" wake record --pid "$hook_parent"; } >>"$log" 2>&1 </dev/null &
fi
if ! mkdir "$marker" 2>/dev/null; then
  # GNU stat first (Linux), then BSD stat (macOS).
  born=$(stat -c %Y "$marker" 2>/dev/null || stat -f %m "$marker" 2>/dev/null)
  now=$(date +%s)
  case "$born" in
    '' | *[!0-9]*) ;;
    *)
      if [ $((now - born)) -lt "$debounce" ]; then
        exit 0 # a run was just started by another failure: it covers this one
      fi
      ;;
  esac
  rmdir "$marker" 2>/dev/null
  mkdir "$marker" 2>/dev/null || exit 0
fi
nohup "$node_bin" "$dir/dist/cli/main.js" auto --apply --unattended --limit-hit >>"$log" 2>&1 </dev/null &
exit 0
