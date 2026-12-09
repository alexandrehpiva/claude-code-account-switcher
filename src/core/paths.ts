import { homedir } from "node:os";
import { join } from "node:path";

/** Variáveis de ambiente que redirecionam o estado para laboratório. Nenhum outro acesso a process.env fora daqui. */
export interface CcaEnv {
  /** Pasta de estado do cca (registro, política, reservas, cofre-arquivo, diário). Padrão ~/.claude-accounts. */
  CCA_HOME?: string;
  /** "keychain" (real, /usr/bin/security) ou "file" (laboratório). Padrão: keychain. */
  CCA_KEYCHAIN_BACKEND?: string;
  /** Pasta onde o backend "file" guarda os itens fictícios. Padrão <CCA_HOME>/lab-keychain. */
  CCA_LAB_KEYCHAIN_DIR?: string;
  /** Pasta "home" usada para achar ~/.claude.json do slot padrão. Padrão: homedir(). */
  CCA_USER_HOME?: string;
  /** Lista de pastas de executáveis (só leitura), para achar `wa` e `claude` ao agendar a troca automática. */
  PATH?: string;
}

export interface CcaPaths {
  readonly home: string;
  readonly userHome: string;
  readonly registryFile: string;
  readonly policyFile: string;
  readonly reservationsFile: string;
  /** Eventos das decisões automáticas (JSONL, sem segredo), para o assistente do WhatsApp ler. */
  readonly eventsFile: string;
  /** Autorização e parâmetros da troca automática sem o dono presente (`cca auto enable`). */
  readonly autoConfigFile: string;
  /** Memória da troca automática: última troca, aviso já dado, falha já avisada. */
  readonly autoStateFile: string;
  /** Histórico curto de medições por conta (6 h, só ids e percentuais), para o ritmo de consumo da troca automática. */
  readonly usageHistoryFile: string;
  /** Saída das execuções agendadas (stdout/stderr do launchd). */
  readonly autoLogFile: string;
  /** Agente de usuário do launchd que roda a troca automática. */
  readonly launchAgentFile: string;
  /** Estado do vigia: versões do Claude Code já verificadas, pausa, avisos e autocorreções já feitos. */
  readonly guardStateFile: string;
  /** Saída das execuções agendadas do vigia. */
  readonly guardLogFile: string;
  /** Agente de usuário do launchd que roda o vigia. */
  readonly guardLaunchAgentFile: string;
  /** Pasta com o log de cada autocorreção (`heal-<versão>.log`). */
  readonly guardHealDir: string;
  readonly journalDir: string;
  readonly backupDir: string;
  readonly labKeychainDir: string;
  /** ~/.claude.json do slot padrão (sem CLAUDE_CONFIG_DIR). */
  readonly defaultClaudeJson: string;
}

export function resolvePaths(env: CcaEnv = process.env as CcaEnv): CcaPaths {
  const userHome = env.CCA_USER_HOME ?? homedir();
  const home = env.CCA_HOME ?? join(userHome, ".claude-accounts");
  return {
    home,
    userHome,
    registryFile: join(home, "accounts.json"),
    policyFile: join(home, "policy.json"),
    reservationsFile: join(home, "reservations.json"),
    eventsFile: join(home, "events.jsonl"),
    autoConfigFile: join(home, "auto.json"),
    autoStateFile: join(home, "auto-state.json"),
    usageHistoryFile: join(home, "usage-history.json"),
    autoLogFile: join(home, "auto.log"),
    launchAgentFile: join(userHome, "Library", "LaunchAgents", "com.claude-accounts.auto.plist"),
    guardStateFile: join(home, "guard.json"),
    guardLogFile: join(home, "guard.log"),
    guardLaunchAgentFile: join(userHome, "Library", "LaunchAgents", "com.claude-accounts.guard.plist"),
    guardHealDir: join(home, "guard-heal"),
    journalDir: join(home, "journal"),
    backupDir: join(home, "backups"),
    labKeychainDir: env.CCA_LAB_KEYCHAIN_DIR ?? join(home, "lab-keychain"),
    defaultClaudeJson: join(userHome, ".claude.json"),
  };
}

export function keychainBackendName(env: CcaEnv = process.env as CcaEnv): "keychain" | "file" {
  return env.CCA_KEYCHAIN_BACKEND === "file" ? "file" : "keychain";
}

/** Pastas do PATH, na ordem. */
export function searchPathOf(env: CcaEnv = process.env as CcaEnv): readonly string[] {
  return (env.PATH ?? "").split(":").filter((entry) => entry !== "");
}
