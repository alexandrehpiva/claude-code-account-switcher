import { basename } from "node:path";
import { CommandError, type CommandRunner } from "./command-runner.js";

export interface OpenFolders {
  /** Pastas de trabalho (cwd) das sessões `claude` abertas agora, sem repetição. */
  readonly folders: readonly string[];
  /** true = não deu para descobrir (a decisão não pode supor "sem sessões"). */
  readonly unknown: boolean;
}

const CLAUDE_PROGRAM = "claude";

/**
 * Descobre as pastas das sessões `claude` em execução: `ps` lista pid e programa (o nome do programa é
 * `claude`), e `lsof -a -d cwd -p <pids> -Fn` devolve o diretório de cada um (linhas `n<caminho>`).
 * Falha de `ps`/`lsof` vira `unknown`; o `lsof` que sai com código 1 mas já imprimiu algo é aproveitado.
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
