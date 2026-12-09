import { access, chmod, constants, mkdir, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { CommandRunner } from "./command-runner.js";

export const LAUNCH_AGENT_LABEL = "com.claude-accounts.auto";
export const DEFAULT_INTERVAL_SECONDS = 300;
export const MIN_INTERVAL_SECONDS = 60;
export const BASE_PATH_DIRS: readonly string[] = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];
const PLIST_MODE = 0o644;

export interface PlistInput {
  readonly nodePath: string;
  readonly mainScript: string;
  readonly intervalSeconds: number;
  readonly logFile: string;
  readonly pathDirs: readonly string[];
  /** Variáveis do cca repassadas ao agente (só as que o dono tinha definido). */
  readonly extraEnv: Readonly<Record<string, string>>;
}

export function escapeXml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/** Texto do `.plist` do launchd. Só caminhos e números: nenhum segredo. */
export function buildPlist(input: PlistInput): string {
  const environment = {
    PATH: input.pathDirs.join(":"),
    ...input.extraEnv,
  };
  const environmentXml = Object.entries(environment)
    .map(([key, value]) => `    <key>${escapeXml(key)}</key>\n    <string>${escapeXml(value)}</string>`)
    .join("\n");
  const args = [input.nodePath, input.mainScript, "auto", "--apply", "--unattended"]
    .map((arg) => `    <string>${escapeXml(arg)}</string>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCH_AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>StartInterval</key>
  <integer>${input.intervalSeconds}</integer>
  <key>RunAtLoad</key>
  <false/>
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

export interface ScheduleContext {
  readonly commands: CommandRunner;
  readonly plistFile: string;
  readonly nodePath: string;
  readonly mainScript: string;
  readonly logFile: string;
  readonly uid: number;
  readonly extraEnv: Readonly<Record<string, string>>;
  /** Acha um programa pelo nome no PATH; null = não achou. */
  readonly resolveExecutable: (name: string) => Promise<string | null>;
  readonly fileExists: (file: string) => Promise<boolean>;
}

export interface ScheduleResult {
  readonly ok: boolean;
  readonly messages: readonly string[];
}

export async function installSchedule(
  context: ScheduleContext,
  options: { intervalSeconds: number; notifyProgram: string | null; claudeProgram: string },
): Promise<ScheduleResult> {
  const messages: string[] = [];
  if (!(await context.fileExists(context.mainScript))) {
    return {
      ok: false,
      messages: [`Não achei ${context.mainScript}; rode "pnpm build" antes de agendar.`],
    };
  }
  const found: string[] = [];
  for (const [name, why] of [
    [options.claudeProgram, "medir o uso"],
    ...(options.notifyProgram === null ? [] : [[options.notifyProgram, "avisar no WhatsApp"] as const]),
  ] as const) {
    const resolved = await context.resolveExecutable(name);
    if (resolved === null) {
      messages.push(`Aviso: não achei "${name}" no PATH; o agendamento precisa dele para ${why}.`);
    } else {
      found.push(dirname(resolved));
    }
  }
  const pathDirs = [...new Set([...found, dirname(context.nodePath), ...BASE_PATH_DIRS])];
  const plist = buildPlist({
    nodePath: context.nodePath,
    mainScript: context.mainScript,
    intervalSeconds: options.intervalSeconds,
    logFile: context.logFile,
    pathDirs,
    extraEnv: context.extraEnv,
  });
  await mkdir(dirname(context.plistFile), { recursive: true });
  await mkdir(dirname(context.logFile), { recursive: true, mode: 0o700 });
  await writeFile(context.plistFile, plist, { mode: PLIST_MODE });
  await chmod(context.plistFile, PLIST_MODE);
  const domain = `gui/${context.uid}`;
  try {
    // Reinstalar: descarrega a versão anterior, se houver (falhar aqui é normal quando não estava carregada).
    await context.commands.run("launchctl", ["bootout", `${domain}/${LAUNCH_AGENT_LABEL}`]).catch(() => "");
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
    `Agendado: a cada ${options.intervalSeconds} s o cca roda "auto --apply --unattended" (${context.plistFile}). Log em ${context.logFile}.`,
  );
  return { ok: true, messages };
}

export async function uninstallSchedule(context: ScheduleContext): Promise<ScheduleResult> {
  const messages: string[] = [];
  const domain = `gui/${context.uid}`;
  let unloaded = true;
  try {
    await context.commands.run("launchctl", ["bootout", `${domain}/${LAUNCH_AGENT_LABEL}`]);
  } catch {
    unloaded = false;
    messages.push("O launchctl não tinha o agendamento carregado (ou recusou descarregar).");
  }
  const existed = await context.fileExists(context.plistFile);
  await rm(context.plistFile, { force: true });
  messages.push(
    existed ? `Removi ${context.plistFile}.` : `Não havia ${context.plistFile}; nada a remover.`,
    unloaded ? "Agendamento descarregado." : `Confira com: launchctl print ${domain}/${LAUNCH_AGENT_LABEL}`,
  );
  return { ok: true, messages };
}

/** Procura o programa nas pastas do PATH (caminho absoluto vale como está, se for executável). */
export function executableFinder(searchDirs: readonly string[]): (name: string) => Promise<string | null> {
  return async (name) => {
    const candidates = name.includes("/") ? [name] : searchDirs.map((dir) => join(dir, basename(name)));
    for (const candidate of candidates) {
      try {
        await access(candidate, constants.X_OK);
        return candidate;
      } catch {
        // próxima pasta
      }
    }
    return null;
  };
}

export async function fileExistsAt(file: string): Promise<boolean> {
  try {
    await access(file, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}
