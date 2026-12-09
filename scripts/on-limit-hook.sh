#!/bin/zsh
# Claude Code StopFailure hook: when a response fails (e.g. usage limit), immediately starts a run of auto-swap
# with a fresh measurement, in the background, without holding Claude Code up. The run ignores the adaptive
# wait of the schedule and the minimum interval between swaps; the swap rule is otherwise the same as the
# scheduled one (it only swaps if the active account is past its exit, projected to overflow, or blocked).
cat >/dev/null # discards the event JSON: cca measures on its own
dir="${0:A:h:h}"
log="${CCA_HOME:-$HOME/.claude-accounts}/auto.log"
node_bin="${CCA_NODE:-$(command -v node)}"
nohup "$node_bin" "$dir/dist/cli/main.js" auto --apply --unattended --limit-hit >>"$log" 2>&1 </dev/null &!
exit 0
