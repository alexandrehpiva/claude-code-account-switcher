#!/bin/zsh
# Claude Code StopFailure hook: when a response fails (e.g. usage limit), immediately starts a run of auto-swap
# with a fresh measurement, in the background, without holding Claude Code up. The run ignores the adaptive
# wait of the schedule and the minimum interval between swaps; the swap rule is otherwise the same as the
# scheduled one (it only swaps if the active account is past its exit, projected to overflow, or blocked).
#
# Many sessions fail at the same moment when an account reaches its limit, and each one fires this hook. Starting a
# process per failure would only pile up waiters, so launches within CCA_HOOK_DEBOUNCE_SECONDS (default 3) of the
# previous one are skipped: the run already under way measures fresh and swaps. This is only an optimisation; the
# single-flight run lock inside `cca auto` is what guarantees that one swap is delivered at a time.
cat >/dev/null # discards the event JSON: cca measures on its own
zmodload zsh/datetime zsh/stat 2>/dev/null
dir="${0:A:h:h}"
home="${CCA_HOME:-$HOME/.claude-accounts}"
log="$home/auto.log"
node_bin="${CCA_NODE:-$(command -v node)}"
debounce="${CCA_HOOK_DEBOUNCE_SECONDS:-3}"
marker="$home/limit-hook.launching"
mkdir -p "$home" 2>/dev/null
if ! mkdir "$marker" 2>/dev/null; then
  born=$(zstat +mtime "$marker" 2>/dev/null)
  if [[ -n "$born" ]] && (( EPOCHSECONDS - born < debounce )); then
    exit 0 # a run was just started by another failure: it covers this one
  fi
  rmdir "$marker" 2>/dev/null
  mkdir "$marker" 2>/dev/null || exit 0
fi
nohup "$node_bin" "$dir/dist/cli/main.js" auto --apply --unattended --limit-hit >>"$log" 2>&1 </dev/null &!
exit 0
