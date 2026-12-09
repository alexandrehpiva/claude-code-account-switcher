import { readFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { z } from "zod";
import type { AccountRecord } from "../core/types.js";
import { classifyOrganization, hashAccountUuid, maskEmail } from "./account-identity.js";
import { isNotFound } from "./atomic-file.js";
import { UserFacingError } from "./user-error.js";

export const DEFAULT_SLOT_ID = "padrao";

/** Pasta candidata a conta. `configDir` nulo = slot padrão (`<userHome>/.claude.json`). */
export interface Candidate {
  readonly id?: string;
  readonly label?: string;
  readonly configDir: string | null;
}

export const DiscoveryStatus = {
  LoggedIn: "logged-in",
  NoLogin: "no-login",
  Unreadable: "unreadable",
} as const;
export type DiscoveryStatus = (typeof DiscoveryStatus)[keyof typeof DiscoveryStatus];

export interface DiscoveryEntry {
  readonly candidate: Candidate;
  readonly status: DiscoveryStatus;
  /** Só existe quando `status` = logged-in. Nunca contém UUID nem e-mail completo. */
  readonly account?: AccountRecord;
}

export interface DiscoverOptions {
  /** Pasta "home" do usuário (de `resolvePaths`), usada para o `.claude.json` do slot padrão. */
  readonly userHome: string;
}

/** Só estes campos do `oauthAccount` são lidos; o resto do arquivo é ignorado. */
const oauthAccountSchema = z.object({
  accountUuid: z.string().min(1),
  emailAddress: z.string().optional(),
  organizationName: z.string().optional(),
  organizationType: z.string().optional(),
  hasExtraUsageEnabled: z.boolean().optional(),
});

/** Varre as pastas e lê APENAS a chave `oauthAccount` de cada `.claude.json`. */
export async function discoverAccounts(
  candidates: readonly Candidate[],
  options: DiscoverOptions,
): Promise<DiscoveryEntry[]> {
  const usedIds = new Set<string>();
  const entries: DiscoveryEntry[] = [];
  for (const candidate of candidates) {
    const file = claudeJsonPath(candidate.configDir, options.userHome);
    const identity = await readOauthIdentity(file);
    if (identity === "no-login" || identity === "unreadable") {
      entries.push({
        candidate,
        status: identity === "no-login" ? DiscoveryStatus.NoLogin : DiscoveryStatus.Unreadable,
      });
      continue;
    }
    const id = uniqueId(candidate.id ?? defaultIdFor(candidate.configDir), usedIds);
    usedIds.add(id);
    entries.push({
      candidate,
      status: DiscoveryStatus.LoggedIn,
      account: recordFromIdentity(id, candidate.label ?? id, candidate.configDir, identity),
    });
  }
  return entries;
}

/** Identidade lida de um `oauthAccount` (só os campos usados; nunca o e-mail completo nem o UUID no registro). */
export type OauthIdentity = z.infer<typeof oauthAccountSchema>;

/** Interpreta um bloco `oauthAccount` qualquer; undefined se faltar o `accountUuid`. */
export function parseOauthIdentity(oauthAccount: unknown): OauthIdentity | undefined {
  const parsed = oauthAccountSchema.safeParse(oauthAccount);
  return parsed.success ? parsed.data : undefined;
}

/** Monta o registro de uma conta a partir da identidade: só hash, organização e e-mail mascarado. */
export function recordFromIdentity(
  id: string,
  label: string,
  configDir: string | null,
  identity: OauthIdentity,
): AccountRecord {
  const orgType = identity.organizationType ?? null;
  return {
    id,
    label,
    configDir: configDir === null ? null : resolve(configDir),
    accountHash: hashAccountUuid(identity.accountUuid),
    orgName: identity.organizationName ?? null,
    orgType,
    plan: null,
    emailMasked: identity.emailAddress === undefined ? null : maskEmail(identity.emailAddress),
    hasExtraUsage: identity.hasExtraUsageEnabled ?? null,
    class: classifyOrganization(orgType),
    vaulted: false,
  };
}

export interface MergeResult {
  readonly accounts: readonly AccountRecord[];
  readonly added: readonly string[];
  readonly updated: readonly string[];
}

/**
 * Junta o que foi descoberto ao registro existente. Reconhece a conta pela pasta: preserva `id`, `label`, `class`,
 * `plan` e `vaulted` (decisões do dono) e atualiza só a identidade lida do `.claude.json`.
 * Pastas sem login nunca entram.
 */
export function mergeDiscovered(
  existing: readonly AccountRecord[],
  entries: readonly DiscoveryEntry[],
): MergeResult {
  const accounts = [...existing];
  const added: string[] = [];
  const updated: string[] = [];
  for (const entry of entries) {
    const found = entry.account;
    if (found === undefined) continue;
    const index = accounts.findIndex((account) => account.configDir === found.configDir);
    const current = accounts[index];
    if (current === undefined) {
      const id = uniqueId(found.id, new Set(accounts.map((account) => account.id)));
      accounts.push({ ...found, id, label: found.label === found.id ? id : found.label });
      added.push(id);
      continue;
    }
    accounts[index] = {
      ...current,
      accountHash: found.accountHash,
      orgName: found.orgName,
      orgType: found.orgType,
      emailMasked: found.emailMasked,
      hasExtraUsage: found.hasExtraUsage,
    };
    updated.push(current.id);
  }
  return { accounts, added, updated };
}

/** Candidatas da fila do assistente (`assistant.backends` do config do the assistant). Só leitura. */
export async function candidatesFromAssistantConfig(configFile: string): Promise<Candidate[]> {
  const text = await readFile(configFile, "utf8");
  const parsed = assistantConfigSchema.safeParse(JSON.parse(text));
  if (!parsed.success)
    throw new UserFacingError("O config do assistente não tem assistant.backends no formato esperado.");
  return parsed.data.assistant.backends
    .filter((backend) => backend.kind === "claude-cli")
    .map((backend) => ({ id: backend.id, configDir: backend.configDir }));
}

const assistantConfigSchema = z.object({
  assistant: z.object({
    backends: z.array(
      z.object({
        id: z.string().min(1),
        kind: z.string().default("claude-cli"),
        configDir: z.string().nullable().default(null),
      }),
    ),
  }),
});

function claudeJsonPath(configDir: string | null, userHome: string): string {
  return configDir === null ? join(userHome, ".claude.json") : join(configDir, ".claude.json");
}

async function readOauthIdentity(
  file: string,
): Promise<z.infer<typeof oauthAccountSchema> | "no-login" | "unreadable"> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    return isNotFound(error) ? "no-login" : "unreadable";
  }
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    return "unreadable";
  }
  if (typeof document !== "object" || document === null || !("oauthAccount" in document)) return "no-login";
  const identity = oauthAccountSchema.safeParse((document as { oauthAccount: unknown }).oauthAccount);
  return identity.success ? identity.data : "no-login";
}

function defaultIdFor(configDir: string | null): string {
  if (configDir === null) return DEFAULT_SLOT_ID;
  const slug = basename(resolve(configDir))
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug === "" ? "conta" : slug;
}

function uniqueId(base: string, used: ReadonlySet<string>): string {
  if (!used.has(base)) return base;
  for (let n = 2; ; n += 1) {
    const candidate = `${base}-${n}`;
    if (!used.has(candidate)) return candidate;
  }
}
