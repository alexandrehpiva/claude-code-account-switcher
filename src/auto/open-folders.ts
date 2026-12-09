import { basename } from "node:path";
import { CommandError, type CommandRunner } from "./command-runner.js";

export interface OpenFolders {
  /** Working folders (cwd) of the `claude` sessions open right now, without duplicates. */
  readonly folders: readonly string[];
  /** true = could not be determined (the decision cannot assume "no sessions"). */
  readonly unknown: boolean;
}

const CLAUDE_PROGRAM = "claude";

/**
 * Discovers the folders of the running `claude` sessions: `ps` lists pid and program (the program name is
 * `claude`), and `lsof -a -d cwd -p <pids> -Fn` returns each one's directory (`n<path>` lines).
 * A `ps`/`lsof` failure becomes `unknown`; an `lsof` that exits with code 1 but already printed something is used.
 */
export async function discoverOpenFolders(runner: CommandRunner): Promise<OpenFolders> {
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
