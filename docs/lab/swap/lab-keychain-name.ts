/**
 * Laboratório 3: o nome do item do Keychain que o binário consulta é o que o cca grava?
 *
 * Uso: pnpm tsx docs/lab/swap/lab-keychain-name.ts   (binário por CCA_LAB_CLAUDE_BIN, padrão: `claude` do PATH)
 * Veredito: a linha final "NOME DO ITEM DO KEYCHAIN: true|false" e o código de saída.
 *
 * `security` de mentira no PATH, HOME e CLAUDE_CONFIG_DIR temporários, sem login e sem rede. Não toca o Keychain real.
 */

import { probeKeychainServiceNames } from "../../../src/guard/keychain-name-probe.js";
import { LAB_KEYCHAIN_NAME_VERDICT_PREFIX, labClaudeBinary } from "../../../src/guard/lab-contract.js";

async function main(): Promise<void> {
  const result = await probeKeychainServiceNames(labClaudeBinary(process.env));
  console.log(`nome esperado pelo cca: ${result.expected}`);
  console.log(`nomes consultados pelo binário: ${result.observed.join(" | ") || "(nenhum)"}`);
  console.log(`${LAB_KEYCHAIN_NAME_VERDICT_PREFIX}${result.ok}`);
  process.exitCode = result.ok ? 0 : 1;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
