# claude-accounts (`cca`): especificação das ondas

Fonte dos fatos: `~/Projects/wa-agent-kit-reviews/2026-12-07/troca-de-conta/TECH-LEAD.md` (leia seções 1, 2, 4, 5 e o Apêndice A). Tudo ali marcado "derivado" ou "inferido" continua assim até ser testado em laboratório; não promova a "observado" sem teste.

## Objetivo

Distribuir o uso entre as contas do Claude Code do dono (3 contas reais hoje: A e B da organização Maitha Team, C pessoal Pro) para ele não precisar trocar de conta na mão, valendo para sessões do VS Code, CLI no terminal, headless/agendado e para o assistente do WhatsApp (wa-agent-kit).

## Peças

- **E. Registro e decisão** (`src/registry`, `src/meter`, `src/policy`): registro de contas sem segredo, medidor de uso, política de pastas, reservas, escolha de conta.
- **A. Launcher** (`src/launcher`): abre `claude` na conta escolhida (CLAUDE_CONFIG_DIR por conta) e gera a configuração por pasta de trabalho para o VS Code.
- **B. Troca a quente** (`src/swap`, `src/keychain`): cofre próprio no Keychain por conta e troca atômica do slot padrão (`Claude Code-credentials` + chave `oauthAccount` do `~/.claude.json`), com devolução da conta de saída, diário e desfazer.

## Regras duras (valem para todo agente que mexer aqui)

1. **Nenhum segredo em tipo, log, arquivo do registro, mensagem de erro, saída de teste ou commit.** Tokens e e-mail completo nunca. Em log só `accountHash` (6 hex) e ids.
2. **Segredo nunca em argv de processo** (`ps` mostra). Escrita no Keychain real usa `/usr/bin/security -i` lendo o comando pelo stdin, como o próprio Claude Code faz.
3. **Proibido tocar em estado real durante desenvolvimento e testes:** não ler nem escrever o Keychain real (`Claude Code-credentials*`), não ler `~/.claude.json`, não rodar `claude` apontando para `~/.claude`, `~/.wa-agent/*` ou o slot padrão, não escrever em `~/.claude-accounts`. Todo teste usa `CCA_HOME` temporário (`mkdtemp`), `CCA_USER_HOME` temporário, `CCA_KEYCHAIN_BACKEND=file` e contas fictícias. O wa-agent-kit só pode ser **lido** como fonte de formato.
4. **Troca real no Keychain só com o dono presente.** O comando real exige `--live` e confirmação interativa do dono; nenhum agente, rotina ou teste automatizado roda troca `--live`. O dono ainda fará o teste do roteiro 2.4 antes do primeiro uso real.
5. **Sem regex nem listas de palavras para interpretar linguagem natural.** Parsing de saída de programa estruturada (JSON, cabeçalhos) é ok; saída de texto livre do `/usage` deve ser lida pela mesma lógica que o wa-agent-kit já usa (`~/Projects/wa-agent-kit/src/agent/usage-probe.ts`, só leitura): reaproveite o formato, cite o arquivo.
6. **Nomes de código em inglês; textos para o dono, prompts, comentários e commits na língua do projeto (português).** Valores repetidos como texto viram enumeradores/constantes.
7. **Nada de recurso removido** do que existe; este repositório só acrescenta.
8. Commits convencionais (`feat(registry): ...`), pequenos, com o trailer `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`. `pnpm check` (lint, typecheck, testes) verde antes de cada commit. Testes em Given-When-Then (nomes `dado ..., quando ..., então ...` ou comentários GWT), determinísticos, com relógio injetado (`ClockPort`).
9. Imports com extensão `.js`; `strict`; sem `any`; sem asserção não nula.

## Estado, caminhos e testes

`src/core/paths.ts` resolve tudo a partir de `CCA_HOME`, `CCA_USER_HOME`, `CCA_KEYCHAIN_BACKEND`, `CCA_LAB_KEYCHAIN_DIR`; é o único lugar que lê `process.env`. Contratos compartilhados em `src/core/types.ts` (não renomeie campos; se precisar de campo novo, acrescente opcional e documente no commit).

## Onda 1 (E): registro, medidor, política, escolha, CLI de leitura

Dono dos arquivos: `src/registry/*`, `src/meter/*`, `src/policy/*`, `src/cli/registry-commands.ts`, testes `tests/registry*`, `tests/meter*`, `tests/policy*`.

- **Registro** (`accounts.json`, modo 0600, escrita atômica por arquivo temporário + rename, validado por zod): `discover` varre pastas candidatas (lista passada por argumento ou lida do `~/.wa-agent/config.json` campo `assistant.backends` **somente se o caminho for informado**; no teste, fixture) e lê **apenas** `oauthAccount` de `<pasta>/.claude.json` (pasta nula = `<userHome>/.claude.json`): deriva `accountHash`, `orgName`, `orgType`, `emailMasked`, `hasExtraUsage`; nunca copia UUID nem e-mail completo. Pasta sem `oauthAccount` = "sem login" (status, sem criar item nenhum). Contas com o mesmo `accountHash` são **duplicadas**: `status` as agrupa e o registro marca o grupo.
- **Medidor** (`src/meter`): porta `UsageSource` com implementações (a) `UsageCommandSource` que executa `claude -p /usage` com `CLAUDE_CONFIG_DIR` da conta via porta injetável de processo (no teste, fake), (b) leitura de cabeçalhos `anthropic-ratelimit-unified-*`/`rate_limit_event` a partir de um arquivo/stream de entrada (fixture), (c) leitura do cache da statusline do `session-limit-guard` (`~/.claude/limit-guard/<sessão>.json`, caminho injetável). Produz `UsageSample`. Cache curto em memória/arquivo com TTL (padrão 5 min) para não spawnar processo toda hora. Falha de fonte = amostra "não medido", nunca exceção que derruba o `status`.
- **Política** (`policy.json`, zod): `folderRules` (glob de pasta de trabalho → classes/ids permitidos), `defaultAllowed`. Proposta padrão **aguardando decisão do dono**: pastas sob `Trabalho/` e `Maitha` só aceitam contas de classe `work`; demais pastas aceitam qualquer conta. Mecanismo sem regex de linguagem natural; glob de caminho é ok.
- **Reservas** (`reservations.json`, atômico): `reserve`, `release`, `list`, expiração por relógio injetado; reserva vencida some sozinha.
- **Escolha** (`choose(folder, urgency)`): exclui bloqueadas até o reset, fora da política, duplicadas da mesma conta real (conta do grupo conta uma vez), reservadas por outro titular (se `urgency` = "background"; urgência alta ignora reserva só com aviso); ordena por folga (menor uso na janela mais apertada), desempata por reset mais próximo. Devolve `Choice` com texto em português explicando cada exclusão.
- **CLI**: `cca status [--json] [--live]` (sem `--live` usa só cache/fixtures e nunca spawna `claude`), `cca discover`, `cca accounts list`, `cca choose <pasta> [--urgency background|interactive]`, `cca reserve/release`, `cca policy show/check <pasta> <conta>`. Saída humana em português curta; `--json` estável.
- **Pronto quando:** testes GWT cobrem pasta sem login (nenhum item criado), duas pastas com o mesmo `accountHash` agrupadas, conta bloqueada pulada, política respeitada, reserva respeitada e expirada, falha de fonte tolerada, nenhum segredo/e-mail completo em saída ou arquivo (teste que varre a saída e o `accounts.json` procurando os valores fictícios plantados).

## Onda 2 (A): launcher

Dono: `src/launcher/*`, `src/cli/launcher-commands.ts`, `tests/launcher*`. Depende dos tipos da onda 1 (não do código).

- `cca run [--account X | --auto] [--folder P] -- <comando...>`: resolve a conta (por id ou pela escolha da onda 1 quando disponível via interface `AccountChooser` injetável), exporta `CLAUDE_CONFIG_DIR` (omite a variável para a conta de slot padrão) e executa o comando com stdio herdado; propaga o código de saída. `cca env <conta>` imprime `export CLAUDE_CONFIG_DIR=...`.
- `cca vscode-setting <conta> [--folder P]`: **imprime** (não grava) o trecho `claudeCode.environmentVariables` para `.vscode/settings.json` da pasta; gravar só com `--write` e confirmação. Avisar que a extensão só segue a mudança após recarregar a **janela** (E07/E20).
- Laboratório de `--resume` entre pastas com `projects` compartilhado por link simbólico: script de laboratório em `docs/lab/` (contas fictícias, `claude` real em pasta temporária) com resultado registrado em `docs/lab/RESULTADOS.md` como observado/descartado; não afirmar sem rodar.
- **Pronto quando:** dado conta B, `cca run --account B -- env` mostra a pasta certa sem vazar segredo; conta de slot padrão não define a variável; código de saída propagado; trecho do VS Code correto e sem gravar sem `--write`.

## Onda 3 (B): troca a quente

Dono: `src/keychain/*`, `src/swap/*`, `src/cli/swap-commands.ts`, `tests/keychain*`, `tests/swap*`, `docs/lab/swap/*`.

- **Backends de cofre:** `SecurityCliKeychain` (real, `/usr/bin/security`, escrita por `security -i` no stdin, leitura por `find-generic-password -w`, trata overflow `-overflow-a/b` ao ler/escrever, nunca loga o valor) e `FileKeychain` (laboratório, arquivos 0600 em `CCA_LAB_KEYCHAIN_DIR`). Um teste de contrato único roda nos dois quando possível (o real só com a variável `CCA_RUN_REAL_KEYCHAIN_CONTRACT=1` e com serviço de teste `cca-contract-test-<aleatório>`, nunca com `Claude Code-credentials*`).
- **Cofre próprio:** itens `claude-accounts.<id>` (conta = usuário do Mac). `cca vault import <id> --from <pasta|slot>` copia a credencial atual de uma conta para o cofre (leitura do item de origem: **somente comando do dono, nunca em teste real**). Cada conta tem estado `parked` (cópia viva no cofre) ou `active` (viva no slot; a cópia do cofre fica como backup marcado obsoleto até a próxima devolução). Invariante: **um dono vivo por conta**.
- **Troca** (`cca swap <id> [--dry-run] [--live]`), passos em um **diário** gravado antes de cada passo (`CCA_HOME/journal/<timestamp>.json`, sem segredo): (1) trava exclusiva do cca; (2) backup do item do slot e do bloco `oauthAccount` atual (backup em cofre, não em arquivo claro); (3) lê o slot ativo e **devolve** à conta de saída no cofre (token renovado pode ser mais novo); (4) grava no slot a credencial da conta de entrada; (5) grava `oauthAccount` da conta de entrada no `.claude.json` do slot **apenas essa chave**, por ler-aplicar-gravar com rename atômico e releitura de verificação (nunca regrava o arquivo todo; preservar o resto byte a byte semanticamente); (6) verificação de coerência (credencial e identidade da mesma conta; "híbrida" é falha); (7) atualiza estado e libera a trava. Qualquer falha em (3) a (6) executa **restauração** a partir dos backups e deixa o diário com o motivo. `cca swap --undo` reverte a última troca pelo diário.
- **Segurança operacional:** recusa trocar se detectar escrita recente no slot (janela configurável) ou outra troca em andamento; `--dry-run` mostra o plano sem tocar em nada; `--live` e confirmação interativa para o slot real; em laboratório (`CCA_KEYCHAIN_BACKEND=file`, `CCA_USER_HOME` temporário) roda sem `--live`.
- **Laboratório com processo vivo:** em `docs/lab/swap/`, script que sobe um `claude` real em pasta temporária com contas fictícias (como o tech lead fez para E14/E15), troca o slot fictício e mede se a próxima requisição/`claude auth status` enxerga a conta nova em até 30 s e se o `.jsonl` continua. **Se o CLI não permitir testar sem rede real, documente o limite e use só `claude auth status`.** Registrar em `docs/lab/swap/RESULTADOS.md` o que foi observado e o que ficou inferido.
- **Pronto quando:** 20 trocas A→B→A em laboratório sem perder credencial; falha injetada em cada passo (3 a 6) restaura o estado anterior; `--undo` funciona; teste de que o diário, backups em arquivo e saída não contêm os segredos fictícios plantados; `claude auth status` coerente no laboratório.

## Onda 4: política automática e integração com o assistente

1. Em `claude-accounts`: `cca auto` (decisão: dado o uso e a política, escolhe e, só se autorizado e em laboratório ou com `--live` + dono, aciona o launcher ou a troca); avisos para WhatsApp via arquivo de eventos que o wa-agent-kit lê (sem acoplar ao daemon).
2. Em `~/Projects/wa-agent-kit` (repositório separado, outra onda): leitura **somente leitura** do `accounts.json`, detecção de contas duplicadas na fila `assistant.backends`, reserva respeitada; testes e ADR. Só depois de a onda 1 estar na `main`.

## Entregas de cada agente

Relatório final curto em português: o que fez, comandos que rodou com resultado, o que **não** verificou, e decisões que precisam do dono. Nunca afirmar "funciona" sem ter rodado o comando e lido a saída.

## Onda 5: conta Grok Build

`kind: "grok-build"` (campo opcional do registro; ausente = Claude). Código em `src/grok/`, comandos em `src/cli/grok-commands.ts` e `cca accounts add-grok`. A conta fala com um serviço local (contrato: `GET /healthz`, `GET /healthz?deep=1` com Bearer, `GET /v1/models`; comando `node <script> --port --token-file --model --log`), fica fora do cofre, da troca, da escolha e da medição (`SlotRole.Gateway`), e o token do serviço só vai no ambiente do processo filho. O vigia checa o serviço de forma informativa e nunca pausa a troca por causa dele. Detalhes: `.claude/skills/claude-accounts/references/grok.md`.
