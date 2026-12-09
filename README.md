# cca: contas do Claude Code sem ficar trocando de conta na mão

O `cca` cuida das suas contas do Claude Code (as duas da Maitha e a pessoal). Ele sabe quanto cada uma já gastou, escolhe a que tem folga, abre o `claude` na conta certa e, com você presente, troca a conta ativa do computador sem pedir novo login.

## Dá para usar o Claude Code normalmente?

Sim, no terminal e no VS Code. A troca mexe na conta do "slot padrão", que é a conta que qualquer `claude` aberto sem configuração especial usa (terminal, painel e terminal do VS Code). Depois da troca, esses `claude` passam a enxergar a conta nova (em laboratório, um `claude` já aberto usou a conta nova na mensagem seguinte e a conversa seguiu no mesmo arquivo; no seu computador real o primeiro uso confirma). Já os `claude` que o assistente do WhatsApp abre, cada um com a pasta própria dele, não são afetados.

Você ainda vai ter um comando a digitar, de propósito: trocar a conta do computador real exige você presente (`--live` mais a palavra `confirmo`). Nenhuma rotina troca sozinha.

## Comandos principais

| Comando                                                  | Para que serve                                                                                                                                                               |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cca status`                                             | Mostra cada conta: uso, folga, quem está ativa no slot e quem está guardada no cofre. `--live` mede agora.                                                                   |
| `cca accounts list`                                      | Lista as contas registradas.                                                                                                                                                 |
| `cca accounts set-class <conta> work\|personal`          | Define se a conta é de trabalho ou pessoal (a política de pastas usa isso).                                                                                                  |
| `cca policy init`                                        | Grava a política padrão: pastas `Trabalho/` e `Maitha` só aceitam contas de trabalho. Não sobrescreve sem `--force`.                                                         |
| `cca policy show` / `cca policy check <pasta> <conta>`   | Mostra a política e diz se uma conta pode usar uma pasta.                                                                                                                    |
| `cca choose <pasta>`                                     | Diz qual conta usar para a pasta e por que as outras ficaram de fora.                                                                                                        |
| `cca run --auto -- claude`                               | Abre o `claude` na melhor conta que já abre agora (sem trocar o slot). `--account <id>` escolhe a conta.                                                                     |
| `cca vault login <conta> --live`                         | Faz um login novo e independente e guarda a conta no cofre.                                                                                                                  |
| `cca vault import <conta> --from slot --live`            | Guarda no cofre a conta que está logada hoje no slot padrão.                                                                                                                 |
| `cca vault list`                                         | Mostra o cofre: qual está ativa e quais estão guardadas.                                                                                                                     |
| `cca swap <conta> --dry-run`                             | Mostra o plano da troca sem tocar em nada.                                                                                                                                   |
| `cca swap <conta> --live`                                | Troca a conta ativa do slot (pede confirmação). `cca swap --undo --live` desfaz a última.                                                                                    |
| `cca auto`                                               | Decide se a conta ativa deve ser trocada (padrão: passou de 90% na janela de 5 h, ou está bloqueada, e há outra com folga). Só mostra o plano.                               |
| `cca auto --apply --live`                                | Executa a troca proposta (mesma confirmação do `swap`).                                                                                                                      |
| `cca auto enable [--threshold N] [--notify-to <numero>]` | Autoriza a troca automática sem você presente (grava o `auto.json`; aceita também os parâmetros da troca inteligente). `cca auto disable` desliga; `cca auto config` mostra. |
| `cca auto simulate [--json]`                             | Mostra o que a troca automática faria agora e por quê, sem medir, trocar nem gravar nada.                                                                                    |
| `cca auto install-schedule [--every 300]`                | Agenda no launchd a rotina `cca auto --apply --unattended`. `cca auto uninstall-schedule` remove.                                                                            |
| `cca reserve <conta>` / `cca release <conta>`            | Reserva uma conta por um tempo para outro processo não tirar de você.                                                                                                        |
| `cca accounts add-grok`                                  | Registra o Grok Build como conta (`grok`). Ver a seção "Grok Build como conta".                                                                                              |
| `cca run --account grok -- claude`                       | Abre o Claude Code ligado ao Grok (sessão nova). `cca grok status\|start\|stop\|config\|install-schedule` cuida do serviço local.                                            |

Exemplo de uma decisão automática:

```
$ cca auto
A conta ativa (maitha-a) passou de 90% na janela de 5 h (95%). Proponho trocar o slot para pessoal, que tem folga.
  1. pegar a trava exclusiva do cca e conferir que não há escrita recente no slot
  ...
Nada foi trocado. Para executar, rode de novo com --apply (e --live, com você presente).
```

Cada decisão fica registrada em `~/.claude-accounts/events.jsonl` (uma linha por evento, sem senha nem token), para o assistente do WhatsApp ler depois.

## Troca automática

Desde 08/12/2026 o dono autorizou a troca do slot real sem ele presente, com aviso de cada troca no WhatsApp. É opt-in: nada acontece até `cca auto enable` e `cca auto install-schedule`.

**Ligar**

```
cca auto enable --notify-to <numero> [--threshold 90] [--authorized-by "texto"]
cca auto install-schedule            # a cada 300 s; --every muda
cca auto config                      # mostra a autorização e os parâmetros
```

O `enable` grava `~/.claude-accounts/auto.json` (modo 0600): `enabled`, `unattended`, `authorizedBy`, `authorizedAt`, `thresholdPercent` (90), `minMinutesBetweenSwaps` (30), `preferClass` (`work`), `returnMarginPercent` (20) e `notify.command` (o aviso sai por `wa send text <numero> -`, texto pelo stdin). Os outros parâmetros se ajustam editando o arquivo. O agendamento grava `~/Library/LaunchAgents/com.claude-accounts.auto.plist` (com o `node`, o `dist/cli/main.js` e o PATH que inclui as pastas do `wa` e do `claude`) e o carrega com `launchctl bootstrap gui/<uid>`. Rode `pnpm build` antes: o agendamento usa `dist/`.

**Quando troca** (a cada execução: sincroniza com o slot, mede ao vivo respeitando o cache de 5 min e decide)

1. Sai da ativa quando ela está bloqueada; quando a pior janela dela (a maior entre 5 h e semana) chega ao limiar com o reset longe; quando chega ao teto (98%) com o reset perto; ou quando a projeção do ritmo de consumo diz que ela estoura antes da próxima rodada. Detalhes em "Troca inteligente".
2. Candidata: conta guardada no cofre, medida, não bloqueada, com folga de pelo menos 5%, permitida pela política para todas as pastas das sessões `claude` abertas agora (sem sessões, vale só a regra padrão) e sem reserva de outro titular. Ordem: colheita (semana resetando logo com sobra), depois abaixo do limiar, depois acima do limiar e mais leve que a ativa; dentro de cada nível, a folga que expira antes primeiro, depois mais folga, depois a classe preferida. Conta não medida nunca é candidata.
3. Volta para a classe preferida quando a ativa não é dela, uma conta dela está com a pior janela em `limiar - margem` ou menos (padrão 70%) e a folga dela não expira depois da folga da ativa.
4. Intervalo mínimo de 30 min entre trocas (qualquer troca, inclusive a manual e o `--undo`), exceto com a ativa bloqueada.
5. Sem candidata: não troca e avisa uma vez por situação, dizendo quando a primeira conta volta.
6. Troca recusada porque algo escreveu no slot há pouco (sessões abertas renovam a credencial a cada ~25 s e a trava de 10 s recusa): repete na mesma execução, até 4 tentativas com 15 s entre elas, e cada tentativa fica no `events.jsonl`. Se as 4 forem recusadas, nada é trocado e a próxima execução repete a decisão; depois de 2 execuções seguidas assim, o aviso no WhatsApp sai uma vez ("recusada por segurança em N rodadas"). Troca que falha e restaura (ou não restaura) também é avisada, uma vez por par de contas.

Cada troca vem com um aviso curto no WhatsApp (rótulo da conta, sem e-mail), por exemplo: "Troquei a conta do Claude Code: saiu Maitha A (gmail), 91% da semana usada; entrou Pessoal (Pro), 0% usado. As conversas abertas seguem; a próxima mensagem já sai pela conta nova. Para voltar: cca swap --undo." Se o aviso falhar, a troca fica e a falha vai para o `events.jsonl`.

**Desligar**

```
cca auto disable             # a rotina continua agendada, mas não troca nada
cca auto uninstall-schedule  # tira a rotina do launchd e apaga o plist
```

**Desfazer a última troca:** `cca swap --undo --live` (com você presente).

**Ver o log**

- `~/.claude-accounts/auto.log`: saída de cada execução agendada (uma linha por decisão e por troca).
- `~/.claude-accounts/events.jsonl`: eventos `auto.decision`, `auto.swap` e `auto.notify` (sem senha, token nem e-mail).
- `cca swap-log`: diário de cada troca.
- Ensaio sem trocar: `cca auto simulate` (ver "Troca inteligente") mostra o que a regra faria agora e por quê; `cca auto --unattended` roda o ciclo sem `--apply`.
- `~/.claude-accounts/usage-history.json`: histórico curto de medições por conta (6 h, no máximo 100 pontos por conta, modo 0600; só ids, horários e percentuais), gravado a cada execução com `--apply` e usado na projeção de consumo.

## Troca inteligente

Regra em linguagem do dono (decisão e motivos em `docs/TROCA-INTELIGENTE.md`): aproveitar ao máximo o limite de cada conta.

- Com o reset da janela que prende a conta perto, usa a conta até perto do fim (padrão 98%) em vez de gastar a folga de outra que não ia expirar.
- Com o reset longe, sai no limiar (90%) para manter folga em mais de uma conta; sem ninguém abaixo do limiar, usa as contas até estourar todas.
- Se no ritmo das últimas medições a conta estoura antes da próxima rodada, sai antes.
- Conta com sobra da semana que reseta logo (padrão: em até 12 h e pelo menos 5% de sobra) é usada antes, e depois do reset volta para a conta de origem (a "colheita").
- Entre os destinos, a folga que expira antes vem primeiro.

Parâmetros (todos em `auto.json`, com padrão; `cca auto enable` ajusta, sem a opção mantém o valor atual):

| Opção do `enable`           | Campo                       | Padrão |
| --------------------------- | --------------------------- | ------ |
| `--threshold`               | `thresholdPercent`          | 90     |
| `--near-reset-5h-min`       | `nearResetFiveHourMinutes`  | 45     |
| `--near-reset-week-h`       | `nearResetWeekHours`        | 12     |
| `--near-reset-ceiling`      | `nearResetCeilingPercent`   | 98     |
| `--min-candidate-slack`     | `minCandidateSlackPercent`  | 5      |
| `--projection-horizon-min`  | `projectionHorizonMinutes`  | 10     |
| `--projection-lookback-min` | `projectionLookbackMinutes` | 30     |
| `--harvest-week-h`          | `harvestWeekHours`          | 12     |
| `--harvest-min-slack`       | `harvestMinSlackPercent`    | 5      |

```
cca auto simulate [--json]   # o que faria agora, e por quê; nada é trocado
```

`cca auto simulate` é só leitura: usa a última medição guardada (com a idade de cada uma), não mede, não chama o `claude`, não troca e não grava nada (nem evento, nem histórico, nem estado). Mostra ação e motivo, a frase da decisão, o plano de saída (janela que prende, reset, perto ou longe, percentual de saída, projeção), o ranking de destinos (nível, pior janela, folga, quando expira) e as contas excluídas com o motivo.

## Vigia do Claude Code (`cca guard`)

A troca de conta depende de detalhes internos do Claude Code (nome do item do Keychain, formato de gravação,
travas, a chave `oauthAccount`), e ele se atualiza com frequência. O vigia confere cada versão nova antes de a
troca confiar nela e, se algo quebrou, **pausa a troca automática** e tenta se corrigir sozinho.

**Não é daemon.** É uma tarefa agendada que roda em segundos e sai. Dispara quando o binário do `claude` do PATH ou a
pasta `~/.vscode/extensions` mudam (`WatchPaths`), de hora em hora (`StartInterval 3600`) e ao entrar no Mac
(`RunAtLoad`). **A checagem normal não usa LLM**; só a autocorreção usa, e só quando algo quebra.

```
cca guard check [--force] [--no-heal] [--json]   # confere; versão já verificada sai rápido
cca guard status                                  # versões verificadas, pausa, motivo, último check
cca guard resume                                  # religa a troca; só se o último check passou
cca guard heal                                    # dispara a autocorreção (só pausado, uma vez por versão)
cca guard install-schedule | uninstall-schedule   # LaunchAgent com.claude-accounts.guard
```

**O que o check faz** (`src/guard/`)

1. Acha os binários: o `claude` do PATH (versão por `claude --version`) e os da extensão do VS Code
   (`~/.vscode/extensions/anthropic.claude-code-*/resources/native-binary/claude`, versão pelo nome da pasta).
2. Compara com `~/.claude-accounts/guard.json`. Versão já verificada com sucesso: sai sem ler o binário.
3. Versão nova: procura marcas literais nos bytes (`STATIC_MARKS` em `src/guard/constants.ts`, cada uma com o motivo)
   e, só se todas existirem, roda os dois laboratórios de `docs/lab/swap/` com o binário novo (contas fictícias,
   servidor local, nada de conta real nem de LLM). Exige `TODAS COERENTES: true` e
   `TROCA VISTA PELO PROCESSO VIVO: true`.
4. Grava o resultado em `guard.json` e `events.jsonl` (`guard.*`, sem segredo).

**Modo seguro.** Falha nas marcas ou no laboratório, ou recusa da troca automática por slot incoerente
(credencial sem identidade ou o contrário), grava `paused` com o motivo. Pausado, `cca auto --apply --unattended` não
troca e registra "pausado pelo vigia"; a autorização do dono em `auto.json` fica intacta. Só `cca guard resume` religa,
e só se o último check passou. O aviso sai no WhatsApp pelo mesmo `notify.command` do `auto.json`, uma vez por
versão e motivo.

**Autocorreção** (decisão de 08/12/2026: o dono quer que o vigia se corrija sozinho). Só pausado e só uma vez por
versão, o `cca guard check` (ou `cca guard heal`) abre um worktree `guard/fix-<versão>` e dispara em segundo plano uma
sessão headless do Claude, na conta com folga, pelo launcher (`cca run --auto --folder <worktree> -- claude -p ...`).
O prompt vem da skill `claude-accounts` (`.claude/skills/claude-accounts/`), da versão nova, do motivo e da saída das
checagens. A sessão corrige, roda `pnpm check` e `cca guard check` contra o binário novo; se tudo passa: merge na
`main`, `pnpm build`, `cca guard resume` e aviso com o resumo; se não: segue pausado e avisa com o diagnóstico.

- **Pode:** ler e editar o worktree; `git` (menos `push`), `pnpm`, `node`, `strings`, `ls`; ler o binário novo; os
  comandos `cca guard check/resume/notify`. Ferramentas liberadas: Read, Edit, Write, Glob, Grep e Bash restrito.
- **Não pode:** troca real, login, Keychain real, `~/.claude.json` real, push, outros repositórios, pedir segredo.
- **Limite honesto:** é freio de permissão (`--allowedTools`, `--disallowedTools`) mais instrução, não sandbox:
  `Bash(node:*)` e `Bash(pnpm:*)` podem rodar código arbitrário. Por isso o merge fica numa branch nomeada e visível
  (`git log guard/fix-<versão>`) e o worktree só é removido por você.
- Para não disparar de novo: `guard.json` guarda as versões já tentadas (`healed`); log em
  `~/.claude-accounts/guard-heal/heal-<versão>.log`. `--no-heal` desliga a autocorreção no `check`.

**Não verificado até hoje:** `launchctl` real (o agendamento só foi testado com fakes), se o `WatchPaths` do launchd
reage ao link simbólico do `claude` e à instalação de nova versão, a sessão de autocorreção real (só testada com um
lançador fake) e o `wa send text` real do aviso.

## Grok Build como conta

Quando os tokens da Anthropic acabam, dá para abrir o Claude Code falando com o Grok Build. Ele passa por um serviço local (tradutor do `wa-agent-kit`, escuta só em `127.0.0.1:20991`). O `cca` trata o Grok como uma conta de outro tipo (`kind: "grok-build"`): **não** tem credencial Anthropic, **não** entra no cofre, na troca, na troca automática, na escolha nem na medição de cota.

```
cca accounts add-grok                         # registra a conta "grok" (classe pessoal)
cca grok config --gateway-script <script>     # onde está o script do serviço (grok.json)
cca grok start                                # sobe pelo launchd (com.claude-accounts.grok-gateway)
cca run --account grok -- claude              # sessão nova ligada ao Grok
eval "$(cca env grok)"                        # ou as variáveis no shell atual
cca vscode-setting grok --folder <pasta>      # trecho do VS Code (sem o token)
cca grok status                               # serviço, porta, modelo, contrato e cota (se o serviço informar)
cca grok install-schedule                     # KeepAlive + RunAtLoad; uninstall-schedule remove
```

Limitações do Grok dentro do Claude Code: cerca de 14 mil tokens extras por pedido, sem imagens, uma ferramenta por vez, sem busca na web nem ferramentas de servidor da Anthropic, e o modelo não é Claude (qualidade menor para código pesado). **Só vale para sessões novas**: o `claude` lê o endereço do serviço ao abrir, então não dá para trocar uma conversa já aberta.

Cuidados:

- A conta Grok roda em qualquer pasta, inclusive `Trabalho/` e `Maitha`: não há bloqueio por política de pastas. O que for escrito nessas sessões vai para o Grok, um provedor externo.
- O token do Grok Build fica no Keychain do Cursor e o `cca` nunca o lê. O `cca` usa só o token do serviço local (`~/.claude-accounts/grok-gateway-token`, 0600): ele vai no ambiente do processo, nunca em argv, log, plist ou `settings.json`.
- No VS Code o token não vai no trecho (o VS Code não expande `$(cat)`). A pasta `~/.claude-accounts/grok-config` recebe um `apiKeyHelper` que lê o arquivo do token. **Não verificado ao vivo no VS Code**; se pedir login, use o terminal.
- O vigia (`cca guard`) confere o serviço do Grok (`/healthz?deep=1`) se houver conta Grok; falhar só aparece em `cca guard status` e **não pausa** a troca das contas Claude.

`cca use grok` aponta toda sessão nova para o serviço local (`cca use claude` desfaz). A tela de usage da extensão continua mostrando a conta Claude logada.

## Roteador local (Grok automático, sem reabrir a sessão)

O `claude` lê o endereço da API só ao nascer. O roteador (`cca router`) é um processo local sempre ligado, em `127.0.0.1:20992`, que fica nesse endereço (`ANTHROPIC_BASE_URL` em `~/.claude/settings.json`) e repassa tudo à Anthropic sem mexer em nada (SSE sem buffer, cabeçalhos e credencial OAuth intactos; ele não guarda nem registra credencial). Quando o limite de **plano** da Anthropic estoura (429 com `anthropic-ratelimit-unified-representative-claim` `five_hour` ou `seven_day`) **e** o estado do `cca` não tem nenhuma conta Claude com folga, ele serve a mesma requisição pelo serviço local do Grok. A cada 5 s em modo Grok reavalia e volta sozinho à Anthropic quando houver folga. O processo `claude` não é recriado: agentes e subagentes vivos seguem, na mesma transcrição.

```
cca router install [--port N]   # grava ANTHROPIC_BASE_URL (+ _CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL) e o launchd com.claude-accounts.router
cca router status [--json]      # no ar?, modo, última decisão e a regra de precedência
cca router start | stop         # liga/desliga o serviço
cca router uninstall            # tira as linhas do settings.json e o launchd (saída de emergência)
```

Regras: se há conta Claude com folga, o 429 passa intacto (a troca automática resolve); só `/v1/messages` e `/v1/messages/count_tokens` podem ir ao Grok; falha do Grok em modo Grok vira erro claro, sem laço; um aviso no WhatsApp ao entrar e um ao sair; `router.log` guarda só evento (hora, rota, motivo). Segurança: escuta só loopback, recusa `Origin` e `Host` que não sejam o próprio endereço, destino da Anthropic fixo.

Precedência com `cca use grok`: o `use grok` **força** o Grok (aponta direto para o serviço); o roteador se recusa a instalar enquanto ele estiver ligado. Rode `cca use claude` antes de `cca router install`.

Limites e riscos:

- Sessões abertas **antes** do `install` continuam no endereço antigo; reabra cada uma uma vez. Se a extensão do VS Code relê o `settings.json` ao abrir conversa nova: **não verificado**.
- Se o roteador cair, toda sessão nova falha ao conectar (o launchd o religa por KeepAlive; `cca guard status` mostra a saúde dele, sem pausar a troca). Saída: `cca router uninstall`.
- Prova de laboratório (`docs/lab/router/lab-router-live.ts`, com `claude` real, Anthropic e Grok falsos em `127.0.0.1`): um mesmo processo atravessa Anthropic, Grok e volta, com ferramenta e subagente. O comportamento real da Anthropic no 429 de plano foi derivado do binário, **não observado ao vivo**.

## O que é seguro

- Nenhum token, senha ou e-mail completo vai para arquivo de registro, diário, evento ou tela. O cofre do `cca` fica no Keychain do macOS.
- A troca grava um diário antes de cada passo, faz backup do que estava no slot e restaura sozinha se algo falhar. `cca swap --undo --live` volta para a conta anterior.
- `cca auto` sem `--apply`, `cca status`, `cca choose`, `cca swap --dry-run` e `cca policy check` não alteram nada.
- Importar a credencial de uma pasta do assistente é recusado por padrão. Copiar a credencial deixaria o mesmo token de renovação em dois lugares vivos, e a primeira renovação de um lado derrubaria o outro e pediria login de novo. Por isso o caminho é `cca vault login`, que faz um login independente. Só `--allow-shared-owner` força, com aviso.
- A troca recusa se algo escreveu no slot nos últimos 10 segundos (um Claude Code pode estar renovando a credencial); espere e repita.

## O que exige você presente

- `cca vault login`, `cca vault import`, `cca swap` e `cca auto --apply` no computador real pedem `--live`, terminal interativo e a palavra `confirmo`.
- O login de cada conta acontece no navegador, por você.
- A troca automática sem você (seção abaixo) só existe depois de você rodar `cca auto enable` e `cca auto install-schedule`. Sem isso nada roda sozinho.

## Primeiro uso real, passo a passo

Antes: deixe o Claude Code ocioso (sem resposta em andamento) e saiba qual conta está logada hoje no computador.

1. Guarde a conta que está logada agora no slot (troque `maitha-a` pelo nome que quiser):
   `cca vault import maitha-a --from slot --live`
2. Faça o login independente de cada uma das outras contas. Abre o login do `claude` numa pasta temporária; entre no navegador com a conta certa:
   `cca vault login maitha-b --live`
   `cca vault login pessoal --live`
3. Marque a classe e grave a política:
   `cca accounts set-class pessoal personal`
   `cca policy init`
4. Confira: `cca vault list` e `cca status --live`. A conta ativa no slot e as guardadas devem aparecer certas.
5. Ensaio, sem tocar em nada: `cca swap maitha-b --dry-run`
6. Troca ao vivo, a primeira vez com você olhando:
   `cca swap maitha-b --live` (digite `confirmo`), depois `claude auth status` para ver a conta nova, e `cca swap --undo --live` para voltar.
7. Rotina do dia a dia: `cca auto` para ver o que ele sugere e `cca auto --apply --live` quando concordar.

## Antes de confiar cegamente

Estes pontos só um uso real confirma, e o passo a passo acima já os exercita: o `vault login` gravar a credencial na pasta temporária que o `cca` espera, a troca no Keychain real (a próxima requisição pode levar até 30 s para enxergar a conta nova) e o painel do VS Code acompanhar a troca. Se algum falhar, `cca swap --undo --live` e o diário (`cca swap-log`) mostram o que aconteceu.

## Para desenvolver

`pnpm install`, `pnpm check` (lint, tipos e testes). Os testes só usam pastas temporárias e o cofre de arquivo (`CCA_KEYCHAIN_BACKEND=file`); nada toca o Keychain nem as pastas reais.

### Troca imediata quando o limite aparece

Além da rodada de 5 em 5 minutos, o Claude Code chama `scripts/on-limit-hook.sh` (hook `StopFailure` em
`~/.claude/settings.json`) sempre que uma resposta falha, por exemplo ao bater o limite de uso. O script volta na
hora e, em segundo plano, roda `cca auto --apply --unattended --fresh`, que mede de novo sem usar o cache. A regra é a
mesma da rodada agendada: só troca se a conta ativa passou do limiar ou está bloqueada. Para desligar, remova esse
hook do `settings.json`.
