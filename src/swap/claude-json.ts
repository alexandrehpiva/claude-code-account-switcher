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
    throw new ClaudeJsonError("the .claude.json is not valid JSON; nothing was changed");
  }
  if (!isRecord(parsed)) {
    throw new ClaudeJsonError("the .claude.json is not a JSON object; nothing was changed");
  }
  return parsed;
}

/** Reads only the `oauthAccount` key. Never returns the rest of the file. */
export async function readOauthAccount(path: string): Promise<ClaudeJsonSnapshot> {
  const text = await readText(path);
  if (text === undefined) {
    return { exists: false, oauthAccount: undefined };
  }
  const value = parseObject(text)[OAUTH_KEY];
  return { exists: true, oauthAccount: isRecord(value) ? value : undefined };
}

/** Indentation of the original file (the CLI writes 2 spaces); a single-line file stays single-line. */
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
  return text === undefined ? "absent" : createHash("sha256").update(text).digest("hex");
}

function serialize(data: Record<string, unknown>, original: string | undefined): string {
  const indent = original === undefined ? DEFAULT_INDENT : detectIndent(original);
  const body = JSON.stringify(data, null, indent);
  return original?.endsWith("\n") === true ? `${body}\n` : body;
}

/**
 * Replaces only the file's `oauthAccount` key (undefined removes the key): read, apply, write to a temporary
 * file, check the file did not change since it was read, atomic `rename`, then read back to verify.
 * If the CLI rewrites the file in the meantime, it retries (up to 5 times). Residual limit: a CLI write landing
 * between the check and the `rename` would still be lost (a microsecond window, with no shared lock).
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
      throw new ClaudeJsonError("the .claude.json readback does not match the oauthAccount that was written");
    }
    return;
  }
  throw new ClaudeJsonError("the .claude.json kept changing during the write; nothing was swapped");
}

/** Removes the file if no key is left after dropping oauthAccount (a file created only by the swap). */
export async function removeIfEmpty(path: string): Promise<void> {
  const text = await readText(path);
  if (text !== undefined && Object.keys(parseObject(text)).length === 0) {
    await rm(path, { force: true });
  }
}
