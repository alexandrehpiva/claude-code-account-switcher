import type { Command } from "commander";
import { failCommand } from "../app/errors.js";
import { resolvePaths } from "../core/paths.js";
import { systemClock } from "../core/types.js";
import { UserFacingError } from "../registry/user-error.js";
import { ApplyStatus, applyUpdate, describeBlocker, inspectInstall } from "../update/apply.js";
import {
  CheckSource,
  checkForUpdate,
  installedVersion,
  installRoot,
  resolveRepository,
  type UpdateCheck,
  UpdateStatus,
  updateCacheFile,
} from "../update/check.js";
import { type ExecPort, realExecPort } from "../update/exec-port.js";
import { SKILL_NAME, SkillKind, skillStatus } from "../update/skill-status.js";
import {
  DEFAULT_CHECK_INTERVAL_HOURS,
  isAcceptableRepository,
  UpdateConfigStore,
  updateConfigFile,
} from "../update/update-config.js";
import { createSwapRuntime, type SwapCliDeps } from "./swap-commands.js";

const JSON_INDENT = 2;

export interface UpdateCliDeps extends SwapCliDeps {
  /** Tests only: replaces `git` and `pnpm`. */
  readonly exec?: ExecPort;
  /** Tests only: the folder of the installed package. Default: the one this file runs from. */
  readonly root?: string;
}

interface CheckOptions {
  json?: boolean;
  force?: boolean;
}

interface ApplyOptions {
  json?: boolean;
  dryRun?: boolean;
}

interface ConfigOptions {
  repository?: string;
  clearRepository?: boolean;
  intervalHours?: string;
  enable?: boolean;
  disable?: boolean;
}

function humanLine(check: UpdateCheck): string {
  switch (check.status) {
    case UpdateStatus.UpdateAvailable:
      return `A newer cca is available: ${check.latest} (installed ${check.installed}). Update with: cca update apply`;
    case UpdateStatus.UpToDate:
      return `cca ${check.installed} is up to date.`;
    case UpdateStatus.Disabled:
      return `Update checks are turned off. Installed: ${check.installed}.`;
    default:
      return `Could not tell whether cca ${check.installed} is up to date (${check.reason ?? "no answer"}). It will be tried again later.`;
  }
}

/**
 * `cca update`: looks for a newer release in the public repository (or the fork this checkout came from), cached and
 * silent when offline, and, only when asked, applies it to a clean git checkout. Nothing here updates by itself.
 */
export function registerUpdateCommands(program: Command, deps: UpdateCliDeps = {}): void {
  const { io, setExitCode } = createSwapRuntime(deps);
  const exec = deps.exec ?? realExecPort;
  const clock = deps.clock ?? systemClock;
  const root = deps.root ?? installRoot(import.meta.url);

  const update = program
    .command("update")
    .description("Looks for a newer release of cca and, when you ask, applies it to a clean git checkout.");

  update
    .command("check")
    .description(
      "Is there a newer release? Cached (once every 24 h by default), no telemetry, silent when offline.",
    )
    .option("--json", "print one JSON object")
    .option("--force", "ignore the cache and the quiet period after a failure")
    .action(async (options: CheckOptions) => {
      const paths = resolvePaths(deps.env);
      try {
        const config = await new UpdateConfigStore(updateConfigFile(paths.home)).load();
        const repository = await resolveRepository(config, exec, root);
        const check = await checkForUpdate({
          clock,
          config,
          exec,
          installed: installedVersion(root),
          repository,
          cacheFile: updateCacheFile(paths.home),
          force: options.force === true,
        });
        const skill = await skillStatus(paths.userHome, root);
        const inspection =
          check.status === UpdateStatus.UpdateAvailable ? await inspectInstall(exec, root, repository) : null;
        if (options.json === true) {
          io.out(
            JSON.stringify(
              {
                version: 1,
                ...check,
                skill,
                canApply: inspection === null ? null : inspection.blockers.length === 0,
                blockers: inspection?.blockers ?? [],
              },
              null,
              JSON_INDENT,
            ),
          );
          return;
        }
        io.out(humanLine(check));
        for (const blocker of inspection?.blockers ?? [])
          io.out(`  Cannot apply yet: ${describeBlocker(blocker)}.`);
        if (skill.kind === SkillKind.Copy && skill.current === false) {
          io.out(
            `  The installed skill (${skill.path}) is an older copy: copy skills/${SKILL_NAME} again, or link it.`,
          );
        }
        if (check.source === CheckSource.Network) io.out(`  Repository: ${check.repository}`);
      } catch (error) {
        // A check never breaks the caller: only a config problem is worth saying.
        if (error instanceof UserFacingError) {
          failCommand({ io, setExitCode }, options.json === true, error, error.message, 1);
        }
      }
    });

  update
    .command("apply")
    .description(
      "Moves this git checkout to the latest release: fetch, fast-forward only, pnpm install --frozen-lockfile, pnpm build. Restores everything if the build fails. Never discards local changes.",
    )
    .option("--dry-run", "say what would happen and change nothing")
    .option("--json", "print one JSON object")
    .action(async (options: ApplyOptions) => {
      const paths = resolvePaths(deps.env);
      try {
        const config = await new UpdateConfigStore(updateConfigFile(paths.home)).load();
        const repository = await resolveRepository(config, exec, root);
        const check = await checkForUpdate({
          clock,
          config: { ...config, enabled: true },
          exec,
          installed: installedVersion(root),
          repository,
          cacheFile: updateCacheFile(paths.home),
          force: true,
        });
        if (check.status !== UpdateStatus.UpdateAvailable || check.latestTag === null) {
          io.out(humanLine(check));
          return;
        }
        const outcome = await applyUpdate({
          exec,
          root,
          repository,
          tag: check.latestTag,
          dryRun: options.dryRun === true,
        });
        if (options.json === true) io.out(JSON.stringify({ version: 1, ...outcome }, null, JSON_INDENT));
        else for (const message of outcome.messages) io.out(message);
        const good: string[] = [ApplyStatus.Updated, ApplyStatus.AlreadyCurrent, ApplyStatus.DryRun];
        setExitCode(good.includes(outcome.status) ? 0 : 1);
      } catch (error) {
        failCommand({ io, setExitCode }, options.json === true, error, "the update could not run", 1);
      }
    });

  update
    .command("config")
    .description("Shows or changes where releases are looked up and how often (update.json in the cca home).")
    .option("--repository <url>", "repository to look for releases in (a fork points at itself)")
    .option("--clear-repository", "go back to this checkout's own origin, else the public repository")
    .option(
      "--interval-hours <hours>",
      `hours between two network checks (default ${DEFAULT_CHECK_INTERVAL_HOURS})`,
    )
    .option("--enable", "turn the checks on")
    .option("--disable", "turn the checks off (check --force still works)")
    .action(async (options: ConfigOptions) => {
      const paths = resolvePaths(deps.env);
      const store = new UpdateConfigStore(updateConfigFile(paths.home));
      try {
        let config = await store.load();
        const changing =
          options.repository !== undefined ||
          options.clearRepository === true ||
          options.intervalHours !== undefined ||
          options.enable === true ||
          options.disable === true;
        if (changing) {
          if (options.repository !== undefined && !isAcceptableRepository(options.repository)) {
            throw new UserFacingError(
              "the repository must be an https://, ssh://, file:// or user@host:path address, or an absolute path",
            );
          }
          const hours =
            options.intervalHours === undefined ? config.checkIntervalHours : Number(options.intervalHours);
          if (!Number.isFinite(hours) || hours < 1)
            throw new UserFacingError("--interval-hours must be 1 or more");
          config = {
            ...config,
            repository: options.clearRepository === true ? null : (options.repository ?? config.repository),
            checkIntervalHours: hours,
            enabled: options.disable === true ? false : options.enable === true ? true : config.enabled,
          };
          await store.save(config);
        }
        const effective = await resolveRepository(config, exec, root);
        io.out(
          `Checks: ${config.enabled ? "on" : "off"}, at most once every ${config.checkIntervalHours} h.`,
        );
        io.out(
          `Repository: ${effective}${config.repository === null ? " (from this checkout's origin, or the public default)" : ""}`,
        );
      } catch (error) {
        io.err(error instanceof UserFacingError ? error.message : "could not read update.json");
        setExitCode(1);
      }
    });
}
