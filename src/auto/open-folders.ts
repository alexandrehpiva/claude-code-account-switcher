import { readdir, readFile, readlink } from "node:fs/promises";
import { basename, join } from "node:path";
import { Platform, type PlatformName } from "../core/platform.js";
import { CommandError, type CommandRunner } from "./command-runner.js";

export interface OpenFolders {
  /** Working folders (cwd) of the `claude` sessions open right now, without duplicates. */
  readonly folders: readonly string[];
  /** true = could not be determined (the decision cannot assume "no sessions"). */
  readonly unknown: boolean;
}

const CLAUDE_PROGRAM = "claude";
const DEFAULT_PROC_ROOT = "/proc";

/**
 * Linux and WSL2: the same discovery from `/proc`, with no `ps` or `lsof` (which a minimal install lacks). A process
 * is a `claude` session when its `comm` is `claude`; its working folder is the `cwd` link. A process that vanishes
 * midway, or belongs to another user (the link is unreadable), is skipped. An unreadable `/proc` is `unknown`.
 */
async function discoverOpenFoldersFromProc(procRoot: string): Promise<OpenFolders> {
  let entries: string[];
  try {
    entries = await readdir(procRoot);
  } catch {
    return { folders: [], unknown: true };
  }
  const folders = new Set<string>();
  for (const entry of entries) {
    if (!Number.isInteger(Number(entry))) continue;
    try {
      const program = (await readFile(join(procRoot, entry, "comm"), "utf8")).trim();
      if (basename(program) !== CLAUDE_PROGRAM) continue;
      folders.add(await readlink(join(procRoot, entry, "cwd")));
    } catch {
      // gone, or not ours to read
    }
  }
  return { folders: [...folders], unknown: false };
}

/**
 * Discovers the folders of the running `claude` sessions: `ps` lists pid and program (the program name is
 * `claude`), and `lsof -a -d cwd -p <pids> -Fn` returns each one's directory (`n<path>` lines).
 * A `ps`/`lsof` failure becomes `unknown`; an `lsof` that exits with code 1 but already printed something is used.
 */
export async function discoverOpenFolders(
  runner: CommandRunner,
  platform: PlatformName = Platform.Macos,
  procRoot = DEFAULT_PROC_ROOT,
): Promise<OpenFolders> {
  if (platform === Platform.Linux) return discoverOpenFoldersFromProc(procRoot);
  let listing: string;
  try {
    listing = await runner.run("ps", ["-axo", "pid=,comm="]);
  } catch {
    return { folders: [], unknown: true };
  }
  const pids = listing
    .split("\n")
    .map((line) => line.trim())
    .flatMap((line) => {
      const space = line.indexOf(" ");
      if (space < 0) return [];
      const pid = line.slice(0, space);
      const program = line.slice(space + 1).trim();
      return Number.isInteger(Number(pid)) && basename(program) === CLAUDE_PROGRAM ? [pid] : [];
    });
  if (pids.length === 0) return { folders: [], unknown: false };
  let output: string;
  try {
    output = await runner.run("lsof", ["-a", "-d", "cwd", "-p", pids.join(","), "-Fn"]);
  } catch (error) {
    if (error instanceof CommandError && error.stdout !== "") output = error.stdout;
    else return { folders: [], unknown: true };
  }
  const folders = output
    .split("\n")
    .filter((line) => line.startsWith("n") && line.length > 1)
    .map((line) => line.slice(1));
  return { folders: [...new Set(folders)], unknown: false };
}
