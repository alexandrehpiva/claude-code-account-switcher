import { mkdir, open, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { CommandRunner } from "../auto/command-runner.js";
import type { CcaPaths } from "../core/paths.js";
import type { ClockPort } from "../core/types.js";
import type { AccountChooser } from "../launcher/ports.js";
import {
  GuardEventType,
  HEAL_ALLOWED_TOOLS,
  HEAL_BRANCH_PREFIX,
  HEAL_DENIED_TOOLS,
  HEAL_RETRY_INTERVAL_MS,
} from "./constants.js";
import type { GuardService } from "./guard-service.js";
import type { GuardPause } from "./guard-state.js";

/** Lança um processo em segundo plano, solto do pai, com a saída num arquivo. Nos testes, um fake. */
export interface DetachedLauncher {
  launch(request: {
    readonly command: string;
    readonly args: readonly string[];
    readonly cwd: string;
    readonly logFile: string;
  }): Promise<{ readonly pid: number | null }>;
}

export const realDetachedLauncher: DetachedLauncher = {
  async launch(request) {
    const { spawn } = await import("node:child_process");
    await mkdir(join(request.logFile, ".."), { recursive: true, mode: 0o700 });
    const log = await open(request.logFile, "a", 0o600);
    try {
      const child = spawn(request.command, [...request.args], {
        cwd: request.cwd,
        detached: true,
        stdio: ["ignore", log.fd, log.fd],
      });
      child.on("error", () => undefined);
      child.unref();
      return { pid: child.pid ?? null };
    } finally {
      await log.close();
    }
  },
};

export interface HealDeps {
  readonly paths: CcaPaths;
  readonly clock: ClockPort;
  readonly service: GuardService;
  /** Roda `git` (worktree). Nos testes, um fake. */
  readonly commands: CommandRunner;
  readonly launcher: DetachedLauncher;
  /** Mesma escolha de conta do `cca run --auto`: sem conta com folga, a sessão nasceria e morreria na hora. */
  readonly chooser: AccountChooser;
  /** Repositório do cca (onde está a `main` e o `dist/`). */
  readonly repoRoot: string;
  /** Pasta que recebe o worktree da correção. */
  readonly worktreeRoot: string;
  readonly nodePath: string;
  /** `dist/cli/main.js` do repositório principal (o launcher `cca run` e o `guard check`). */
  readonly mainScript: string;
  readonly log: (line: string) => void;
}

export interface HealResult {
  readonly started: boolean;
  readonly message: string;
}

const SKILL_FILES: readonly (readonly string[])[] = [
  [".claude", "skills", "claude-accounts", "SKILL.md"],
  [".claude", "skills", "claude-accounts", "references", "self-heal.md"],
  [".claude", "skills", "claude-accounts", "references", "claude-internals.md"],
  [".claude", "skills", "claude-accounts", "references", "diagnose.md"],
];

async function readSkillText(repoRoot: string): Promise<string> {
  const parts: string[] = [];
  for (const segments of SKILL_FILES) {
    try {
      parts.push(await readFile(join(repoRoot, ...segments), "utf8"));
    } catch {
      // arquivo da skill ausente: o prompt segue só com as regras fixas
    }
  }
  return parts.join("\n\n---\n\n");
}

export interface HealPromptInput {
  readonly version: string;
  readonly pause: GuardPause;
  readonly repoRoot: string;
  readonly worktree: string;
  readonly branch: string;
  readonly mainScript: string;
  readonly nodePath: string;
  readonly skillText: string;
}

/** Prompt da sessão de autocorreção, em português. Sem segredo: versão, motivo, diagnóstico dos checks e a skill. */
export function buildHealPrompt(input: HealPromptInput): string {
  const cca = `${input.nodePath} ${input.mainScript}`;
  return `Você é o autocorretor do vigia do cca (claude-accounts). O Claude Code ${input.version} mudou algo de que a troca de conta depende e o vigia pausou a troca automática.

MOTIVO DA PAUSA: ${input.pause.reason}
DIAGNÓSTICO DO CHECK (saída do vigia):
${input.pause.detail}

DADOS
- Repositório principal (main, com dist/): ${input.repoRoot}
- Seu worktree (você já está nele): ${input.worktree}, na branch ${input.branch}
- cca do repositório principal: ${cca}

O QUE FAZER (nesta ordem)
1. Leia a skill abaixo (funcionamento interno, invariantes, diagnóstico, roteiro). Descubra o que mudou no binário ${input.version} (strings, marcas, comportamento nos laboratórios de docs/lab/swap).
2. Corrija o código do cca no seu worktree para voltar a bater com o Claude Code ${input.version} (marcas em src/guard/constants.ts, formato de item do Keychain em src/keychain, regravação em src/swap), sem remover recurso existente e respeitando as regras duras de docs/SPEC.md.
3. No worktree: "pnpm install --frozen-lockfile --prefer-offline" (o worktree nasce sem node_modules), faça a correção, rode "pnpm check" até ficar verde, depois "pnpm build" e "${input.nodePath} ${input.worktree}/dist/cli/main.js guard check --force --no-heal" contra o binário novo até passar. Faça commit na branch.
4. Se tudo passou: faça o merge da branch ${input.branch} na main do repositório principal (git -C ${input.repoRoot} merge --no-ff ${input.branch}), rode "pnpm -C ${input.repoRoot} build", depois "${cca} guard check --force --no-heal" e "${cca} guard resume", e envie o resumo do que mudou com "${cca} guard notify --text '<resumo curto em português>'".
5. Se NÃO conseguiu: não faça merge, deixe pausado e envie o diagnóstico (o que mudou, o que tentou, o que falta) com "${cca} guard notify --text '<diagnóstico curto em português>'".

LIMITES (valem sempre)
- NUNCA rode troca real (cca swap, cca auto --apply), login, nem toque Keychain real, ~/.claude.json, ~/.claude ou ~/.claude-accounts reais fora do que o próprio cca já faz nos comandos acima. Laboratórios usam contas fictícias.
- NUNCA faça push, nunca mexa em outros repositórios, nunca peça segredo, nunca registre segredo em log, commit ou texto.
- Commits convencionais em português, terminando com a linha: Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>
- Código em inglês, textos em português. Sem regex nem lista de palavras para interpretar linguagem natural.
- Ferramentas liberadas para você: ${HEAL_ALLOWED_TOOLS.join(", ")}. Negadas: ${HEAL_DENIED_TOOLS.join(", ")}. Nada além disso.

SKILL claude-accounts
${input.skillText === "" ? "(skill não encontrada no repositório; siga só as regras acima e docs/SPEC.md)" : input.skillText}
`;
}

/**
 * Autocorreção: só com a troca pausada e só uma vez por versão. A versão é marcada ANTES de lançar (uma falha ao
 * lançar não vira laço de tentativas). Cria o worktree `guard/fix-<versão>` e dispara, em segundo plano, uma sessão
 * headless do Claude pelo launcher (`cca run --auto`), na conta com folga. Nunca roda troca real nem faz push.
 */
export async function healOnce(deps: HealDeps): Promise<HealResult> {
  const { service } = deps;
  const state = await service.store.load();
  if (state.paused === null) {
    return { started: false, message: "A troca não está pausada; a autocorreção só roda pausada." };
  }
  const pause = state.paused;
  if (pause.version === null) {
    return {
      started: false,
      message: "A pausa não tem versão do Claude Code ligada; rode cca guard check --force antes.",
    };
  }
  const version = pause.version;
  if (state.healed.includes(version)) {
    return {
      started: false,
      message: `Já tentei a autocorreção para o Claude Code ${version}; não tento de novo (uma vez por versão).`,
    };
  }
  const branch = `${HEAL_BRANCH_PREFIX}${version}`;
  const worktree = join(deps.worktreeRoot, `guard-fix-${version}`);

  // Sem conta Claude com folga a sessão não abre: espera, sem gastar a tentativa da versão (no máximo 1 consulta por hora).
  const deferred = state.healDeferred?.[version];
  if (
    deferred !== undefined &&
    deps.clock.now().getTime() - Date.parse(deferred.at) < HEAL_RETRY_INTERVAL_MS
  ) {
    return {
      started: false,
      message: `Autocorreção do Claude Code ${version} aguarda conta com folga; nova consulta depois de 1 hora da última (${deferred.at}).`,
    };
  }
  const choice = await deps.chooser.choose(worktree, "background");
  if (choice.accountId === null) {
    await service.store.save({
      ...state,
      healDeferred: {
        ...state.healDeferred,
        [version]: { at: deps.clock.now().toISOString(), reason: "no-account" },
      },
    });
    await service.record({
      type: GuardEventType.Heal,
      action: "deferred",
      reason: pause.reason,
      claudeVersion: version,
      message: "autocorreção adiada: nenhuma conta Claude com folga agora; tento de novo em até 1 hora",
    });
    return {
      started: false,
      message: `Nenhuma conta Claude com folga agora; a autocorreção do ${version} fica para a próxima consulta (a tentativa não foi gasta).`,
    };
  }
  const { [version]: _cleared, ...stillDeferred } = state.healDeferred ?? {};
  await service.store.save({ ...state, healed: [...state.healed, version], healDeferred: stillDeferred });
  try {
    await deps.commands.run("git", ["-C", deps.repoRoot, "worktree", "add", worktree, "-b", branch, "main"]);
  } catch {
    await service.record({
      type: GuardEventType.Heal,
      action: "failed",
      reason: pause.reason,
      claudeVersion: version,
      message: "não consegui criar o worktree da autocorreção",
    });
    await service.notify(
      `Vigia do cca: não consegui nem começar a autocorreção para o Claude Code ${version} (o worktree não abriu). A troca segue pausada; veja: cca guard status.`,
    );
    return { started: false, message: "Não consegui criar o worktree da autocorreção." };
  }

  const prompt = buildHealPrompt({
    version,
    pause,
    repoRoot: deps.repoRoot,
    worktree,
    branch,
    mainScript: deps.mainScript,
    nodePath: deps.nodePath,
    skillText: await readSkillText(deps.repoRoot),
  });
  const logFile = join(deps.paths.guardHealDir, `heal-${version}.log`);
  const args = [
    deps.mainScript,
    "run",
    "--auto",
    "--urgency",
    "background",
    "--quiet",
    "--folder",
    worktree,
    "--",
    "claude",
    "-p",
    prompt,
    "--permission-mode",
    "acceptEdits",
    "--allowedTools",
    HEAL_ALLOWED_TOOLS.join(" "),
    "--disallowedTools",
    HEAL_DENIED_TOOLS.join(" "),
  ];
  const { pid } = await deps.launcher.launch({ command: deps.nodePath, args, cwd: worktree, logFile });
  await service.record({
    type: GuardEventType.Heal,
    action: "started",
    reason: pause.reason,
    claudeVersion: version,
    message: `autocorreção iniciada em segundo plano (branch ${branch}${pid === null ? "" : `, pid ${pid}`}); log em ${logFile}`,
  });
  deps.log(`vigia: autocorreção iniciada para o Claude Code ${version} (log: ${logFile}).`);
  return { started: true, message: `Autocorreção iniciada em segundo plano para o Claude Code ${version}.` };
}
