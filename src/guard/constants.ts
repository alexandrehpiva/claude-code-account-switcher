/** Marca literal de programa procurada nos bytes do binário do Claude Code, com o motivo de a troca depender dela. */
export interface StaticMark {
  /** Identificador estável (inglês) para eventos e relatórios. */
  readonly id: string;
  /** Texto exato procurado nos bytes. Nunca linguagem natural interpretada: é o literal que o programa carrega. */
  readonly literal: string;
  /** Por que a troca depende disto (português; vai para o aviso e para o prompt da autocorreção). */
  readonly reason: string;
}

/**
 * Marcas fixadas em 08/12/2026 depois de conferir cada uma nos bytes do `claude` 2.1.332 (PATH) e do 2.1.339.
 *
 * Retiradas: `Claude Code-credentials` e o sufixo `"-credentials"`. O Claude Code monta o nome do item em tempo de
 * execução (`Claude Code` + sufixo + hash da pasta) e, a partir do 2.1.339, o sufixo deixou de existir como literal
 * (o texto fica fundido na cauda de outras strings). Quem confere o nome agora é o laboratório `lab-keychain-name`,
 * que roda o binário e vê o nome que ele realmente consulta (provado igual no 2.1.332 e no 2.1.339).
 */
export const STATIC_MARKS: readonly StaticMark[] = [
  {
    id: "find-generic-password",
    literal: "find-generic-password",
    reason: "o Claude Code lê a credencial pelo comando security find-generic-password",
  },
  {
    id: "add-generic-password",
    literal: 'add-generic-password -U -a "',
    reason: "o Claude Code grava a credencial por security -i com este comando; o cca grava no mesmo formato",
  },
  {
    id: "argv-overflow-message",
    literal: "exceed the security -i stdin limit; using argv",
    reason: "caminho de transbordo: credencial grande vai por argv em vez de stdin",
  },
  {
    id: "storage-write-lock",
    literal: ".storage-write",
    reason: "trava de escrita do armazenamento seguro; a troca precisa não pisar nela",
  },
  {
    id: "oauth-refresh-lock",
    literal: ".oauth_refresh.lock",
    reason: "trava da renovação do token; a troca recusa escrever durante uma renovação",
  },
  {
    id: "oauth-account-key",
    literal: "oauthAccount",
    reason: "chave do .claude.json com a identidade da conta; a troca regrava só essa chave",
  },
  {
    id: "config-dir-env",
    literal: "CLAUDE_CONFIG_DIR",
    reason: "variável que separa a pasta de cada conta (launcher e laboratórios)",
  },
  {
    id: "keychain-overflow",
    literal: "keychainOverflow",
    reason: "marca do formato de transbordo do Keychain (partes -overflow-a/b) que o cca recusa mexer",
  },
];

/** Resultado da verificação de uma versão. */
export const CheckFailure = {
  /** Alguma marca estática sumiu do binário. */
  MarkMissing: "mark-missing",
  /** O laboratório com o binário novo não fechou coerente. */
  LabFailed: "lab-failed",
  /** Não deu para ler o binário. */
  Unreadable: "unreadable",
} as const;
export type CheckFailure = (typeof CheckFailure)[keyof typeof CheckFailure];

/** Motivo de uma pausa (as falhas do check, mais o que o ciclo da troca automática vê). */
export const PauseReason = {
  ...CheckFailure,
  /** O slot tem credencial sem identidade (ou o contrário): o que o Claude Code grava não bate com o esperado. */
  IncoherentSlot: "incoherent-slot",
} as const;
export type PauseReason = (typeof PauseReason)[keyof typeof PauseReason];

export const BinarySource = { Path: "path", Extension: "extension" } as const;
export type BinarySource = (typeof BinarySource)[keyof typeof BinarySource];

export const GuardEventType = {
  Check: "guard.check",
  Pause: "guard.pause",
  Resume: "guard.resume",
  Heal: "guard.heal",
  Notify: "guard.notify",
} as const;
export type GuardEventType = (typeof GuardEventType)[keyof typeof GuardEventType];

export const GUARD_LAUNCH_AGENT_LABEL = "com.claude-accounts.guard";
export const GUARD_INTERVAL_SECONDS = 3600;
export const EXTENSION_FOLDER_PREFIX = "anthropic.claude-code-";
export const EXTENSION_BINARY_PARTS: readonly string[] = ["resources", "native-binary", "claude"];
export const HEAL_BRANCH_PREFIX = "guard/fix-";
export const MAX_DIAGNOSTIC_CHARS = 1500;
/** Espera mínima entre duas consultas por conta com folga para a autocorreção (a consulta mede o uso ao vivo). */
export const HEAL_RETRY_INTERVAL_MS = 60 * 60_000;

/** Ferramentas da sessão de autocorreção: o mínimo para ler, editar e rodar git/pnpm/node. Sem WebFetch, sem Agent. */
export const HEAL_ALLOWED_TOOLS: readonly string[] = [
  "Read",
  "Edit",
  "Write",
  "Glob",
  "Grep",
  "Bash(git:*)",
  "Bash(pnpm:*)",
  "Bash(node:*)",
  "Bash(strings:*)",
  "Bash(ls:*)",
];

/** Negadas explicitamente na sessão de autocorreção (nunca faz push nem publica). */
export const HEAL_DENIED_TOOLS: readonly string[] = ["Bash(git push:*)", "Bash(pnpm publish:*)"];
