import { constants, readFileSync } from "node:fs";
import { access } from "node:fs/promises";
import { delimiter, join } from "node:path";
import type { ExecutableResolver } from "./notifier.js";
import type { OsChannelDeps } from "./os-channel.js";
import { realOsCommandRunner } from "./os-command.js";
import { detectOsPlatform } from "./os-platform.js";

function readProcVersion(): string | null {
  try {
    return readFileSync("/proc/version", "utf8");
  } catch {
    return null;
  }
}

async function fileExists(file: string): Promise<boolean> {
  try {
    await access(file, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

/** Looks for a program by name in the PATH folders (a missing PATH finds nothing). */
export function pathResolver(env: Readonly<Record<string, string | undefined>>): ExecutableResolver {
  const dirs = (env.PATH ?? "").split(delimiter).filter((dir) => dir !== "");
  return async (name) => {
    for (const dir of dirs) {
      const candidate = join(dir, name);
      try {
        await access(candidate, constants.X_OK);
        return candidate;
      } catch {
        // next folder
      }
    }
    return null;
  };
}

/**
 * The real desktop channel of this machine: platform from the process and `/proc/version`, programs from the
 * PATH, real processes. The resolver is the same one used for `wa` when the caller has it.
 */
export function realOsChannelDeps(
  env: Readonly<Record<string, string | undefined>> = process.env,
  resolveExecutable?: ExecutableResolver,
): OsChannelDeps {
  return {
    platform: detectOsPlatform({ platform: process.platform, env, procVersion: readProcVersion() }),
    runner: realOsCommandRunner,
    resolveExecutable: resolveExecutable ?? pathResolver(env),
    env,
    fileExists,
  };
}

/** Setting this to `off` turns the desktop channel off for the process (CI, tests, a machine without a desktop). */
export const OS_CHANNEL_ENV = "CCA_NOTIFY_OS";

/**
 * The desktop channel a command should use. `null` = switched off by the caller (tests); absent = the real channel of
 * this machine, unless `CCA_NOTIFY_OS=off`.
 */
export function osChannelFor(
  option: OsChannelDeps | null | undefined,
  env: Readonly<Record<string, string | undefined>>,
  resolveExecutable?: ExecutableResolver,
): OsChannelDeps | undefined {
  if (option === null) return undefined;
  if (option !== undefined) return option;
  if (env[OS_CHANNEL_ENV]?.toLowerCase() === "off") return undefined;
  return realOsChannelDeps(env, resolveExecutable);
}
