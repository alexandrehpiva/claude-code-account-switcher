import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isRecord, type OAuthAccount } from "./identity.js";

const OAUTH_KEY = "oauthAccount";
const DEFAULT_MODE = 0o600;
const DEFAULT_INDENT = 2;
const MAX_ATTEMPTS = 5;

export interface ClaudeJsonSnapshot {
  readonly exists: boolean;
  readonly oauthAccount: OAuthAccount | undefined;
}

export class ClaudeJsonError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClaudeJsonError";
  }
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: string }).code === "ENOENT";
}

async function readText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (isMissing(error)) {
      return undefined;
    }
    throw error;
  }
}

function parseObject(text: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ClaudeJsonError("o .claude.json não é um JSON válido; nada foi alterado");
  }
  if (!isRecord(parsed)) {
    throw new ClaudeJsonError("o .claude.json não é um objeto JSON; nada foi alterado");
  }
  return parsed;
}

/** Lê só a chave `oauthAccount`. Nunca devolve o resto do arquivo. */
export async function readOauthAccount(path: string): Promise<ClaudeJsonSnapshot> {
  const text = await readText(path);
  if (text === undefined) {
    return { exists: false, oauthAccount: undefined };
  }
  const value = parseObject(text)[OAUTH_KEY];
  return { exists: true, oauthAccount: isRecord(value) ? value : undefined };
}

/** Indentação do arquivo original (o CLI grava com 2 espaços); arquivo em linha única fica em linha única. */
function detectIndent(text: string): number | string {
  const lines = text.split("\n");
  if (lines.length < 2) {
    return 0;
  }
  for (const line of lines.slice(1)) {
    let count = 0;
    while (line.charAt(count) === " ") {
      count += 1;
    }
    if (count > 0) {
      return count;
    }
    if (line.charAt(0) === "\t") {
      return "\t";
    }
  }
  return DEFAULT_INDENT;
}

function digest(text: string | undefined): string {
  return text === undefined ? "ausente" : createHash("sha256").update(text).digest("hex");
}

function serialize(data: Record<string, unknown>, original: string | undefined): string {
  const indent = original === undefined ? DEFAULT_INDENT : detectIndent(original);
  const body = JSON.stringify(data, null, indent);
  return original?.endsWith("\n") === true ? `${body}\n` : body;
}

/**
 * Troca só a chave `oauthAccount` do arquivo (undefined remove a chave): ler, aplicar, gravar em arquivo
 * temporário, conferir que o arquivo não mudou desde a leitura, `rename` atômico e releitura de verificação.
 * Se o CLI reescrever o arquivo no meio, tenta de novo (até 5 vezes). Limite residual: uma escrita do CLI
 * entre a conferência e o `rename` ainda perderia a escrita dele (janela de microssegundos, sem trava comum).
 */
export async function replaceOauthAccount(path: string, next: OAuthAccount | undefined): Promise<void> {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const before = await readText(path);
    if (before === undefined && next === undefined) {
      return;
    }
    const data = before === undefined ? {} : parseObject(before);
    if (next === undefined) {
      delete data[OAUTH_KEY];
    } else {
      data[OAUTH_KEY] = next;
    }
    let mode = DEFAULT_MODE;
    if (before !== undefined) {
      mode = (await stat(path)).mode & 0o777;
    }
    await mkdir(dirname(path), { recursive: true });
    const temporary = join(dirname(path), `.${basename(path)}.cca-${process.pid}-${attempt}.tmp`);
    await writeFile(temporary, serialize(data, before), { mode });
    await chmod(temporary, mode);
    if (digest(await readText(path)) !== digest(before)) {
      await rm(temporary, { force: true });
      continue;
    }
    await rename(temporary, path);
    const verification = await readOauthAccount(path);
    if (!isDeepStrictEqual(verification.oauthAccount, next)) {
      throw new ClaudeJsonError("a releitura do .claude.json não confere com o oauthAccount gravado");
    }
    return;
  }
  throw new ClaudeJsonError("o .claude.json continuou mudando durante a gravação; nada foi trocado");
}

/** Remove o arquivo se, depois de tirar o oauthAccount, não sobrou nenhuma chave (arquivo criado só pela troca). */
export async function removeIfEmpty(path: string): Promise<void> {
  const text = await readText(path);
  if (text !== undefined && Object.keys(parseObject(text)).length === 0) {
    await rm(path, { force: true });
  }
}
