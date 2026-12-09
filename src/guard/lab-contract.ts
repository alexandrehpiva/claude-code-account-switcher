/**
 * Contrato entre o vigia (`cca guard check`) e os dois laboratórios de `docs/lab/swap/`: o binário sob teste vem
 * por variável de ambiente e o veredito sai em uma linha fixa (marca de programa, não linguagem natural) mais o
 * código de saída. Os laboratórios usam contas fictícias e servidor local: nada de conta real nem de LLM.
 */

/** Caminho do binário do `claude` que o laboratório deve executar. Ausente = o `claude` do PATH. */
export const LAB_CLAUDE_BIN_ENV = "CCA_LAB_CLAUDE_BIN";

/** Linha final do laboratório 1 (`claude auth status` coerente depois de cada troca). */
export const LAB_AUTH_VERDICT_OK = "TODAS COERENTES: true";

/** Linha final do laboratório 2 (processo vivo relê a credencial trocada). */
export const LAB_LIVE_VERDICT_PREFIX = "TROCA VISTA PELO PROCESSO VIVO: ";
export const LAB_LIVE_VERDICT_OK = `${LAB_LIVE_VERDICT_PREFIX}true`;

/** Linha final do laboratório 3 (o binário consulta o nome de item do Keychain que o cca grava). */
export const LAB_KEYCHAIN_NAME_VERDICT_PREFIX = "NOME DO ITEM DO KEYCHAIN: ";
export const LAB_KEYCHAIN_NAME_VERDICT_OK = `${LAB_KEYCHAIN_NAME_VERDICT_PREFIX}true`;

export function labClaudeBinary(env: Readonly<Record<string, string | undefined>>): string {
  const value = env[LAB_CLAUDE_BIN_ENV];
  return value === undefined || value === "" ? "claude" : value;
}
