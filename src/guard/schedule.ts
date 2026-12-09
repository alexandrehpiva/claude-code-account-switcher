import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { BASE_PATH_DIRS, escapeXml, type ScheduleContext } from "../auto/schedule.js";
import { GUARD_INTERVAL_SECONDS, GUARD_LAUNCH_AGENT_LABEL } from "./constants.js";

const PLIST_MODE = 0o644;

export interface GuardPlistInput {
  readonly nodePath: string;
  readonly mainScript: string;
  readonly logFile: string;
  readonly pathDirs: readonly string[];
  readonly extraEnv: Readonly<Record<string, string>>;
  /** Binário do `claude` do PATH (resolvido) e pasta das extensões do VS Code: mudou, roda. */
  readonly watchPaths: readonly string[];
  readonly intervalSeconds: number;
}

/** Texto do `.plist` do vigia: WatchPaths + StartInterval + RunAtLoad. Só caminhos e números: nenhum segredo. */
export function buildGuardPlist(input: GuardPlistInput): string {
  const environment = { PATH: input.pathDirs.join(":"), ...input.extraEnv };
  const environmentXml = Object.entries(environment)
    .map(([key, value]) => `    <key>${escapeXml(key)}</key>\n    <string>${escapeXml(value)}</string>`)
    .join("\n");
  const args = [input.nodePath, input.mainScript, "guard", "check"]
    .map((arg) => `    <string>${escapeXml(arg)}</string>`)
    .join("\n");
  const watch = input.watchPaths.map((path) => `    <string>${escapeXml(path)}</string>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${GUARD_LAUNCH_AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>WatchPaths</key>
  <array>
${watch}
  </array>
  <key>StartInterval</key>
  <integer>${input.intervalSeconds}</integer>
  <key>RunAtLoad</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${escapeXml(input.logFile)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(input.logFile)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${environmentXml}
  </dict>
</dict>
</plist>
`;
}

export interface GuardScheduleContext extends ScheduleContext {
  /** `~/.vscode/extensions`. */
  readonly extensionsDir: string;
  /** Resolve link simbólico (o `claude` do PATH costuma ser um link para `versions/<v>`). */
  readonly resolvePath: (file: string) => Promise<string>;
}

export interface GuardScheduleResult {
  readonly ok: boolean;
  readonly messages: readonly string[];
}

export async function installGuardSchedule(
  context: GuardScheduleContext,
  options: { claudeProgram: string; notifyProgram: string | null },
): Promise<GuardScheduleResult> {
  const messages: string[] = [];
  if (!(await context.fileExists(context.mainScript))) {
    return { ok: false, messages: [`Não achei ${context.mainScript}; rode "pnpm build" antes de agendar.`] };
  }
  const watchPaths: string[] = [];
  const pathDirs: string[] = [];
  const claudeOnPath = await context.resolveExecutable(options.claudeProgram);
  if (claudeOnPath === null) {
    messages.push(
      `Aviso: não achei "${options.claudeProgram}" no PATH; o vigia só vigiaria a pasta das extensões.`,
    );
  } else {
    const resolved = await context.resolvePath(claudeOnPath).catch(() => claudeOnPath);
    // A pasta das versões muda quando uma versão nova é instalada; o binário antigo em si não muda.
    watchPaths.push(...new Set([dirname(resolved), resolved, claudeOnPath]));
    pathDirs.push(dirname(claudeOnPath));
  }
  watchPaths.push(context.extensionsDir);
  if (options.notifyProgram !== null) {
    const notify = await context.resolveExecutable(options.notifyProgram);
    if (notify === null) {
      messages.push(`Aviso: não achei "${options.notifyProgram}" no PATH; o vigia precisa dele para avisar.`);
    } else {
      pathDirs.push(dirname(notify));
    }
  }
  const plist = buildGuardPlist({
    nodePath: context.nodePath,
    mainScript: context.mainScript,
    logFile: context.logFile,
    pathDirs: [...new Set([...pathDirs, dirname(context.nodePath), ...BASE_PATH_DIRS])],
    extraEnv: context.extraEnv,
    watchPaths,
    intervalSeconds: GUARD_INTERVAL_SECONDS,
  });
  await mkdir(dirname(context.plistFile), { recursive: true });
  await mkdir(dirname(context.logFile), { recursive: true, mode: 0o700 });
  await writeFile(context.plistFile, plist, { mode: PLIST_MODE });
  await chmod(context.plistFile, PLIST_MODE);
  const domain = `gui/${context.uid}`;
  try {
    await context.commands
      .run("launchctl", ["bootout", `${domain}/${GUARD_LAUNCH_AGENT_LABEL}`])
      .catch(() => "");
    await context.commands.run("launchctl", ["bootstrap", domain, context.plistFile]);
  } catch {
    return {
      ok: false,
      messages: [
        ...messages,
        `Gravei ${context.plistFile}, mas o launchctl recusou carregar. Tente: launchctl bootstrap ${domain} ${context.plistFile}`,
      ],
    };
  }
  messages.push(
    `Vigia agendado: roda "guard check" ao entrar no Mac, a cada ${GUARD_INTERVAL_SECONDS} s e quando mudar ${watchPaths.join(" ou ")}. Log em ${context.logFile}.`,
  );
  return { ok: true, messages };
}

export async function uninstallGuardSchedule(context: GuardScheduleContext): Promise<GuardScheduleResult> {
  const messages: string[] = [];
  const domain = `gui/${context.uid}`;
  let unloaded = true;
  try {
    await context.commands.run("launchctl", ["bootout", `${domain}/${GUARD_LAUNCH_AGENT_LABEL}`]);
  } catch {
    unloaded = false;
    messages.push("O launchctl não tinha o vigia carregado (ou recusou descarregar).");
  }
  const existed = await context.fileExists(context.plistFile);
  await rm(context.plistFile, { force: true });
  messages.push(
    existed ? `Removi ${context.plistFile}.` : `Não havia ${context.plistFile}; nada a remover.`,
    unloaded ? "Vigia descarregado." : `Confira com: launchctl print ${domain}/${GUARD_LAUNCH_AGENT_LABEL}`,
  );
  return { ok: true, messages };
}
