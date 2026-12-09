#!/bin/zsh
# Hook StopFailure do Claude Code: quando uma resposta falha (ex.: limite de uso), dispara na hora uma rodada da
# troca automática com medição nova, em segundo plano, sem segurar o Claude Code. A regra da troca é a mesma do
# agendamento (só troca se a conta ativa passou do limiar ou está bloqueada); se não houver motivo, não faz nada.
cat >/dev/null # descarta o JSON do evento: o cca mede por conta própria
dir="${0:A:h:h}"
log="${CCA_HOME:-$HOME/.claude-accounts}/auto.log"
node_bin="${CCA_NODE:-$(command -v node)}"
nohup "$node_bin" "$dir/dist/cli/main.js" auto --apply --unattended --fresh >>"$log" 2>&1 </dev/null &!
exit 0
