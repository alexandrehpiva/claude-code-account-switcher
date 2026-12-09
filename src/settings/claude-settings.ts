import { chmod, copyFile, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { CcaPaths } from "../core/paths.js";
import { withFileLock } from "../registry/atomic-file.js";
import { UserFacingError } from "../registry/user-error.js";

const JSON_INDENT = 2;
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;

export type JsonObject = Record<string, unknown>;

export function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `~/.claude/settings.json` do usuário (o do slot padrão). */
export function claudeSettingsFile(paths: CcaPaths): string {
  return join(paths.userHome, ".claude", "settings.json");
}

/**
 * Trava única de todo ler-modificar-gravar do `settings.json` feito pelo cca (`cca use`): serializa as escritas
 * no mesmo bloco `env`. Fica na pasta do cca, nunca em `~/.claude`.
 */
export function withSettingsLock<T>(paths: CcaPaths, work: () => Promise<T>): Promise<T> {
  return withFileLock(join(paths.home, "claude-settings"), work);
}

/** Lê o `settings.json`. Ausente = null. JSON inválido ou que não é objeto: recusa sem gravar. */
export async function readJsonObject(file: string): Promise<JsonObject | null> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new UserFacingError(
      `O arquivo ${file} não é um JSON válido; não mexi nele. Corrija o arquivo e rode o comando de novo.`,
    );
  }
  if (!isObject(parsed)) throw new UserFacingError(`O arquivo ${file} não é um objeto JSON; não mexi nele.`);
  return parsed;
}

/** Grava por arquivo temporário + rename, mantendo o modo do arquivo original (ou 0600 se novo). */
export async function writeJsonAtomic(file: string, value: JsonObject, mode: number): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const temp = `${file}.cca-${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify(value, null, JSON_INDENT)}\n`, { mode });
  await chmod(temp, mode);
  await rename(temp, file);
}

export async function fileMode(file: string): Promise<number> {
  try {
    return (await stat(file)).mode & 0o777;
  } catch {
    return FILE_MODE;
  }
}

/** Cópia do `settings.json` em `<cca>/backups/claude-settings.json.<instante>` (0600). */
export async function backupSettings(paths: CcaPaths, now: Date): Promise<string> {
  const dir = join(paths.home, "backups");
  await mkdir(dir, { recursive: true, mode: DIR_MODE });
  const stamp = now.toISOString().replaceAll(":", "-");
  const file = join(dir, `claude-settings.json.${stamp}`);
  await copyFile(claudeSettingsFile(paths), file);
  await chmod(file, FILE_MODE);
  return file;
}
