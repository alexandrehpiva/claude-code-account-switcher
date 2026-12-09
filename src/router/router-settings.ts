import { z } from "zod";
import type { CcaPaths } from "../core/paths.js";
import { readJsonIfExists, writeJsonAtomic as writeStateAtomic } from "../registry/atomic-file.js";
import { UserFacingError } from "../registry/user-error.js";
import {
  backupSettings,
  claudeSettingsFile,
  fileMode,
  isObject,
  type JsonObject,
  readJsonObject,
  withSettingsLock,
  writeJsonAtomic,
} from "./claude-settings.js";
import { RouterEnv } from "./constants.js";

const MANAGED_ENV_NAMES = [RouterEnv.BaseUrl, RouterEnv.AssumeFirstParty] as const;
const ASSUME_FIRST_PARTY_VALUE = "1";

/** How the managed keys were before `cca router install` (null = they did not exist). */
const installStateSchema = z.object({
  version: z.literal(1),
  installedAt: z.string(),
  settingsFile: z.string(),
  backupFile: z.string().nullable(),
  port: z.number().int(),
  previous: z.object({
    envBlockExisted: z.boolean(),
    env: z.record(z.string(), z.string().nullable()),
  }),
  applied: z.object({ env: z.record(z.string(), z.string()) }),
});
type InstallState = z.infer<typeof installStateSchema>;

export interface SettingsResult {
  readonly lines: string[];
}

export interface RouterSettingsStatus {
  readonly installed: boolean;
  readonly port: number | null;
  /** Does `settings.json` still hold the router address? (false when it was edited after the install.) */
  readonly baseUrlInPlace: boolean;
}

export function routerBaseUrl(port: number): string {
  return `http://127.0.0.1:${port}`;
}

/**
 * Points NEW Claude Code sessions at the router, through `~/.claude/settings.json` only (the `env` block): it writes
 * the router address (ANTHROPIC_BASE_URL) and `_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL=1`, so the client treats the
 * address as Anthropic itself (without it the client drops `anthropic-beta` headers and body fields; see
 * docs/lab/router). One lock, a backup, a state file, and a restore that only touches what is still cca's.
 */
export class RouterSettings {
  constructor(private readonly paths: CcaPaths) {}

  private get settingsFile(): string {
    return claudeSettingsFile(this.paths);
  }

  private async loadState(): Promise<InstallState | null> {
    let raw: unknown;
    try {
      raw = await readJsonIfExists(this.paths.routerInstallStateFile);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      throw new UserFacingError(
        `${this.paths.routerInstallStateFile} is not valid JSON; I changed nothing. It records how to undo the router install: fix it (or delete it if you are sure the router is already uninstalled) and run the command again.`,
      );
    }
    if (raw === undefined || (isObject(raw) && Object.keys(raw).length === 0)) return null;
    const parsed = installStateSchema.safeParse(raw);
    if (!parsed.success) {
      throw new UserFacingError(
        `${this.paths.routerInstallStateFile} has an unexpected format; I changed nothing. Fix it (or delete it if you are sure the router is already uninstalled) and run the command again.`,
      );
    }
    return parsed.data;
  }

  private async saveState(state: InstallState | null): Promise<void> {
    await writeStateAtomic(this.paths.routerInstallStateFile, state ?? {});
  }

  async status(): Promise<RouterSettingsStatus> {
    const state = await this.loadState();
    if (state === null) return { installed: false, port: null, baseUrlInPlace: false };
    const settings = (await readJsonObject(this.settingsFile)) ?? {};
    const envBlock = isObject(settings.env) ? settings.env : {};
    return {
      installed: true,
      port: state.port,
      baseUrlInPlace: envBlock[RouterEnv.BaseUrl] === state.applied.env[RouterEnv.BaseUrl],
    };
  }

  /** Writes (or moves to another port) the variables. The router must already be up (the caller makes sure). */
  async install(port: number, now: Date): Promise<SettingsResult> {
    return withSettingsLock(this.paths, async () => {
      const settings = (await readJsonObject(this.settingsFile)) ?? {};
      const existing = await this.loadState();
      const envBlock = isObject(settings.env) ? settings.env : null;
      const desiredEnv: Record<string, string> = {
        [RouterEnv.BaseUrl]: routerBaseUrl(port),
        [RouterEnv.AssumeFirstParty]: ASSUME_FIRST_PARTY_VALUE,
      };
      // The "before" is the one from before the FIRST install; reinstalling (for example on another port) keeps it.
      const previous =
        existing?.previous ??
        ({
          envBlockExisted: envBlock !== null,
          env: Object.fromEntries(
            MANAGED_ENV_NAMES.map((name) => [
              name,
              envBlock !== null && typeof envBlock[name] === "string" ? (envBlock[name] as string) : null,
            ]),
          ),
        } satisfies InstallState["previous"]);
      const replaced = existing === null ? previous.env[RouterEnv.BaseUrl] : null;

      let backupFile = existing?.backupFile ?? null;
      if (existing === null && Object.keys(settings).length > 0)
        backupFile = await backupSettings(this.paths, now);

      const next: JsonObject = { ...settings, env: { ...(envBlock ?? {}), ...desiredEnv } };
      await writeJsonAtomic(this.settingsFile, next, await fileMode(this.settingsFile));
      await this.saveState({
        version: 1,
        installedAt: now.toISOString(),
        settingsFile: this.settingsFile,
        backupFile,
        port,
        previous,
        applied: { env: desiredEnv },
      });
      return {
        lines: [
          `NEW Claude Code sessions (terminal and VS Code) now start pointing at the router (${routerBaseUrl(port)}).`,
          "Sessions that were already open BEFORE this install do not get the router: reopen each one once.",
          "To undo: cca router uninstall",
          ...(replaced !== null && replaced !== routerBaseUrl(port)
            ? [
                `Note: your settings.json already had ANTHROPIC_BASE_URL=${replaced}; the router forwards to Anthropic, not to that address. The uninstall gives yours back.`,
              ]
            : []),
          ...(backupFile !== null ? [`Backup of settings.json: ${backupFile}`] : []),
        ],
      };
    });
  }

  /** Restores `settings.json`: only the keys that are still the ones cca wrote. */
  async uninstall(): Promise<SettingsResult> {
    return withSettingsLock(this.paths, async () => {
      const state = await this.loadState();
      if (state === null) {
        return { lines: ["The router is not installed in settings.json. Nothing to restore."] };
      }
      const settings = (await readJsonObject(this.settingsFile)) ?? {};
      const envBlock = isObject(settings.env) ? { ...settings.env } : {};
      const kept: string[] = [];
      for (const name of MANAGED_ENV_NAMES) {
        const applied = state.applied.env[name];
        if (envBlock[name] !== applied) {
          kept.push(name);
          continue;
        }
        const before = state.previous.env[name] ?? null;
        if (before === null) delete envBlock[name];
        else envBlock[name] = before;
      }
      const next: JsonObject = { ...settings };
      if (Object.keys(envBlock).length === 0 && !state.previous.envBlockExisted) delete next.env;
      else next.env = envBlock;
      await writeJsonAtomic(this.settingsFile, next, await fileMode(this.settingsFile));
      await this.saveState(null);
      return {
        lines: [
          "settings.json restored: new sessions talk to Anthropic directly again.",
          "Sessions that already started pointing at the router keep pointing at it; they only talk to Anthropic directly after they are reopened.",
          ...(kept.length > 0
            ? [`Left as they were (you changed them after the install): ${kept.join(", ")}.`]
            : []),
        ],
      };
    });
  }
}
