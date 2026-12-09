/**
 * Laboratório 1: troca a quente do slot FICTÍCIO e leitura por `claude auth status` (processo novo a cada leitura).
 *
 * Uso: pnpm tsx docs/lab/swap/lab-auth-status.ts
 * Binário sob teste: variável CCA_LAB_CLAUDE_BIN (padrão: o `claude` do PATH). O vigia (`cca guard check`) usa isto.
 *
 * Segurança: o `claude` roda com CLAUDE_CONFIG_DIR e HOME em pasta temporária criada aqui, credenciais fictícias
 * em `.credentials.json`, sem Keychain real e sem rede. Nada toca ~/.claude, ~/.claude.json, ~/.claude-accounts,
 * ~/.claude-accounts nem o Keychain. Só `claude auth status` (que não chama a API).
 */
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePaths } from "../../../src/core/paths.js";
import { systemClock } from "../../../src/core/types.js";
import { labClaudeBinary } from "../../../src/guard/lab-contract.js";
import { FileKeychain } from "../../../src/keychain/file-keychain.js";
import { SLOT_SERVICE } from "../../../src/swap/constants.js";
import { HotSwapper } from "../../../src/swap/swapper.js";
import { DotCredentialsKeychain } from "./dot-credentials-keychain.js";

const KEYCHAIN_ACCOUNT = "usuario-lab";

interface LabAccount {
  readonly tag: string;
  readonly plan: string;
  readonly org: string;
  readonly oauthAccount: Record<string, unknown>;
  credential(generation: number): string;
}

function labAccount(tag: string, plan: string, org: string): LabAccount {
  return {
    tag,
    plan,
    org,
    oauthAccount: {
      accountUuid: `0000aaaa-0000-4000-8000-${tag.padEnd(12, "0")}`,
      emailAddress: `ficticio-${tag}@example.invalid`,
      organizationUuid: `0000bbbb-0000-4000-8000-${tag.padEnd(12, "0")}`,
      organizationName: org,
      organizationType: "claude_team",
      displayName: `Ficticio ${tag}`,
    },
    credential: (generation) =>
      JSON.stringify({
        claudeAiOauth: {
          accessToken: `FICT-ACESSO-${tag}-${generation}`,
          refreshToken: `FICT-RENOVACAO-${tag}-${generation}`,
          expiresAt: 4102444800000,
          scopes: ["user:inference"],
          subscriptionType: plan,
        },
      }),
  };
}

function run(
  file: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });
}

async function authStatus(env: NodeJS.ProcessEnv): Promise<Record<string, unknown>> {
  const result = await run(labClaudeBinary(process.env), ["auth", "status", "--json"], env);
  try {
    return JSON.parse(result.stdout) as Record<string, unknown>;
  } catch {
    return {
      parseError: true,
      code: result.code,
      stdout: result.stdout.slice(0, 300),
      stderr: result.stderr.slice(0, 300),
    };
  }
}

async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "cca-lab-swap-"));
  const configDir = join(root, "slot");
  const fakeHome = join(root, "home");
  await mkdir(configDir, { recursive: true });
  await mkdir(fakeHome, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: fakeHome,
    CLAUDE_CONFIG_DIR: configDir,
    DISABLE_AUTOUPDATER: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  };
  try {
    const paths = resolvePaths({
      CCA_HOME: join(root, "cca"),
      CCA_USER_HOME: fakeHome,
      CCA_KEYCHAIN_BACKEND: "file",
    });
    const keychain = new DotCredentialsKeychain(
      configDir,
      SLOT_SERVICE,
      new FileKeychain(paths.labKeychainDir),
    );
    const swapper = new HotSwapper({
      paths,
      keychain,
      keychainAccount: KEYCHAIN_ACCOUNT,
      clock: systemClock,
      slotClaudeJson: join(configDir, ".claude.json"),
      recentWriteWindowMs: 0,
    });
    const a = labAccount("a", "pro", "Org Ficticia A");
    const b = labAccount("b", "max", "Org Ficticia B");

    // Slot com a conta A; resto do .claude.json com chaves próprias do CLI (caches) para provar que sobrevivem.
    await writeFile(join(configDir, ".credentials.json"), a.credential(1), { mode: 0o600 });
    await writeFile(
      join(configDir, ".claude.json"),
      `${JSON.stringify({ oauthAccount: a.oauthAccount, numStartups: 7, cachedFeatureFlags: { x: true } }, null, 2)}\n`,
    );
    await swapper.vault.import("a", { kind: "slot" }, null);
    // B: pasta de origem separada com credencial fictícia.
    const folderB = join(root, "pasta-b");
    await mkdir(folderB, { recursive: true });
    await writeFile(join(folderB, ".credentials.json"), b.credential(1));
    await writeFile(join(folderB, ".claude.json"), JSON.stringify({ oauthAccount: b.oauthAccount }));
    // Laboratório: a pasta fictícia some no fim, então um dono compartilhado é aceito de propósito.
    await swapper.vault.import("b", { kind: "folder", path: folderB }, null, { allowSharedOwner: true });

    const summarize = (status: Record<string, unknown>): string =>
      JSON.stringify({
        loggedIn: status.loggedIn,
        email: status.email,
        orgName: status.orgName,
        subscriptionType: status.subscriptionType,
        authMethod: status.authMethod,
        parseError: status.parseError,
        stderr: status.stderr,
      });

    console.log("antes (esperado conta A, plano pro):", summarize(await authStatus(env)));
    let allCoherent = true;
    for (let round = 1; round <= 5; round += 1) {
      for (const target of [b, a]) {
        const report = await swapper.swap(target.tag);
        const status = await authStatus(env);
        const coherent =
          report.outcome === "committed" &&
          status.email === target.oauthAccount.emailAddress &&
          status.orgName === target.org &&
          status.subscriptionType === target.plan;
        allCoherent = allCoherent && coherent;
        console.log(`rodada ${round} -> ${target.tag}: ${report.outcome}; coerente=${coherent}`);
      }
    }
    console.log("depois das 10 trocas (esperado conta A):", summarize(await authStatus(env)));
    console.log(`TODAS COERENTES: ${allCoherent}`);
    process.exitCode = allCoherent ? 0 : 1;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

await main();
