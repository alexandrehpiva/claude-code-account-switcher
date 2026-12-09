# Laboratório da troca a quente: resultados (07/12/2026)

Convenção (a do tech lead): **observado** (rodei e li a saída), **derivado** (leitura de código), **inferido** (hipótese), **não verificado**.
Tudo abaixo rodou em pasta temporária, com contas fictícias, `claude` 2.1.332 (o do PATH), `CLAUDE_CONFIG_DIR` e `HOME` temporários, credencial em `.credentials.json`, sem Keychain real e sem rede real. Nada tocou `~/.claude`, `~/.claude.json`, `~/.claude-accounts`, `~/.claude-accounts` nem itens `Claude Code-credentials*`.

## Como repetir

- `pnpm tsx docs/lab/swap/lab-auth-status.ts`: 10 trocas A, B, A... e `claude auth status --json` (processo novo) depois de cada uma.
- `pnpm tsx docs/lab/swap/lab-live-process.ts`: processo `claude` vivo (stream-json) contra um servidor local em 127.0.0.1 que só registra qual conta fictícia (rótulo, nunca o token) chegou no cabeçalho de autorização. Leva cerca de 1 minuto (espera 35 s).
- `docs/lab/swap/dot-credentials-keychain.ts`: adaptador só de laboratório que põe o slot fictício em `<pasta>/.credentials.json` (plano B em arquivo do CLI, E09/E14).
- Teste de contrato com o Keychain real: **desligado por padrão**. Só roda com `CCA_RUN_REAL_KEYCHAIN_CONTRACT=1`, e usa serviço `cca-contract-test-<aleatório>`, nunca `Claude Code-credentials*`. Quem liga é o dono, não um agente.

## Observado

1. **`claude auth status` coerente depois de cada troca (E14 estendido).** 10 trocas A, B, A... (5 rodadas): em todas, `email`, `orgName` e `subscriptionType` informados pelo CLI eram os da conta de entrada (plano vem da credencial, identidade vem do `oauthAccount`). Final: conta A, como no começo. Saída lida: `TODAS COERENTES: true`.
2. **Processo vivo relê a credencial trocada (backend de arquivo).** Um único processo `claude` (mesmo PID) mandou a mensagem 1 com a conta A; o slot foi trocado para B; a mensagem 2, enviada 1 s depois, chegou ao servidor local com a conta **B**, e a mensagem 3, 35 s depois, também com B. Não houve espera de 30 s nesse backend. O mesmo arquivo `.jsonl` de sessão (1 arquivo, 38 linhas ao final) continuou recebendo as linhas dos 3 turnos: a conversa seguiu na mesma transcrição.
3. **O `.claude.json` do slot não é regravado inteiro.** Testes automáticos provam que, depois da troca, as outras chaves, a ordem, a indentação, a quebra final e o modo 0600 ficam iguais; só `oauthAccount` muda.
4. **Testes automáticos (`pnpm test`).** 20 trocas A, B, A com o "CLI" renovando o token da conta ativa entre elas: nenhuma credencial perdida, cada conta termina com o token mais novo dela. Falha injetada antes e depois de cada passo (2 a 7): estado anterior restaurado byte a byte e trava liberada. Cofre que falha também na restauração: `restore_failed` + `cca swap --restore <diário>` recupera. Varredura de segredos fictícios em diário, estado, arquivos de apoio, mensagens e saída do CLI: nada vaza.

## Inferido (não observado)

- **Keychain real com TTL de 30 s (E09):** com o backend do Keychain a próxima requisição pode levar até 30 s para enxergar a troca (cache), ao contrário do que vi no arquivo. Não foi medido, porque é proibido tocar o Keychain real aqui.
- **Extensão do VS Code** acompanha a troca por vigiar o `.claude.json` (E07): derivado do código, não observado.
- **Formato de transbordo `-overflow-a/b`:** a partição que o cca usa (pedaços de 1800 bytes em itens `<serviço>-overflow-a` e `-b`) é inferida dos nomes vistos no binário (E09). Credencial do CLI maior que um pedaço pode ter outro formato.
- **`security -i` sem diálogo do macOS** ao escrever num item criado pelo CLI: inferido (risco 7 do tech lead).
- **Formato da data `mdat`** da saída de `find-generic-password` (sem `-w`): escrito de memória, testado só com emulador. Se não for reconhecido, a checagem de escrita recente usa só o `mtime` do `.claude.json`.
- Efeito de cache de prompt ao trocar de organização (primeira requisição mais cara).

## Limites do laboratório

- Sem rede real: o servidor local responde uma mensagem mínima; não valida renovação de token (tokens fictícios com validade longa, então nunca houve renovação).
- O CLI 2.1.337 embutido na extensão não foi executado (só o 2.1.332 do PATH).
- Um processo do CLI renovando a credencial exatamente durante a troca não foi reproduzido.

## Riscos residuais

1. **Corrida com renovação do CLI.** O caminho da trava de renovação do CLI é desconhecido (E10), então o cca usa trava própria (`swap.lock`), recusa se houver escrita recente no slot (padrão 10 s), grava por arquivo temporário + `rename` e relê para verificar. Ainda existe uma janela de microssegundos entre a conferência do `.claude.json` e o `rename` e, no Keychain, entre o backup e a gravação, em que uma renovação do CLI pode ser sobrescrita. Efeito do pior caso: o CLI vê a credencial da conta nova; a renovação perdida só obriga o token a ser renovado de novo.
2. **Dois donos vivos de uma conta.** Importar de uma pasta (ex.: do assistente) deixa a credencial viva também lá. O cca avisa, mas não impede: usar a conta só em um lugar por vez.
3. **Cópia do cofre obsoleta.** A conta ativa tem no cofre só um backup, que pode ficar velho; é substituído na devolução. Se a conta ativa for trocada por fora (login), a cópia que estava no cofre da conta anterior pode estar velha.
4. **Precisão de números grandes** no `.claude.json`: lido por `JSON.parse` e regravado por `JSON.stringify`; inteiros acima de 2^53 perderiam precisão (não há na forma conhecida do arquivo).
