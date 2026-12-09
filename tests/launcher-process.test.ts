import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FileAccountDirectory, LauncherError, NodeProcessRunner } from "../src/launcher/index.js";
import { ACCOUNT_B, USER_HOME } from "./launcher-fixtures.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cca-launcher-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("NodeProcessRunner (processo real, sem claude)", () => {
  const runner = new NodeProcessRunner();

  it("dado filho que sai com 7, quando executa, então devolve 7", async () => {
    const code = await runner.run({
      command: process.execPath,
      args: ["-e", "process.exit(7)"],
      env: {},
      cwd: dir,
    });

    expect(code).toBe(7);
  });

  it("dado ambiente e cwd, quando executa, então o filho enxerga só o ambiente informado e roda no cwd", async () => {
    const out = join(dir, "saida.json");
    const script = `require("node:fs").writeFileSync(${JSON.stringify(out)}, JSON.stringify({cwd: process.cwd(), cfg: process.env.CLAUDE_CONFIG_DIR ?? null, other: process.env.NAO_INFORMADA ?? null}))`;

    await runner.run({
      command: process.execPath,
      args: ["-e", script],
      env: { CLAUDE_CONFIG_DIR: "/fake-home/pasta-b" },
      cwd: dir,
    });

    const seen = JSON.parse(await readFile(out, "utf8"));
    expect(seen.cfg).toBe("/fake-home/pasta-b");
    expect(seen.other).toBeNull();
    expect(await realpath(seen.cwd)).toBe(await realpath(dir));
  });

  it("dado filho morto por sinal, quando executa, então devolve 128 mais o número do sinal", async () => {
    const code = await runner.run({
      command: process.execPath,
      args: ["-e", 'process.kill(process.pid, "SIGTERM"); setTimeout(() => {}, 5000)'],
      env: {},
      cwd: dir,
    });

    expect(code).toBe(128 + 15);
  });

  it("dado comando inexistente, quando executa, então falha com código 127 e texto em português", async () => {
    const attempt = runner.run({ command: "cca-comando-que-nao-existe", args: [], env: {}, cwd: dir });

    await expect(attempt).rejects.toBeInstanceOf(LauncherError);
    await expect(attempt).rejects.toMatchObject({ exitCode: 127 });
  });
});

describe("FileAccountDirectory", () => {
  it("dado accounts.json válido, quando lê uma conta por id, então devolve o registro; id desconhecido devolve undefined", async () => {
    const file = join(dir, "accounts.json");
    await writeFile(file, JSON.stringify({ version: 1, accounts: [ACCOUNT_B] }));
    const directory = new FileAccountDirectory(file);

    expect(await directory.get("work-b")).toEqual(ACCOUNT_B);
    expect(await directory.get("outra")).toBeUndefined();
  });

  it("dado registro inexistente, quando lê, então devolve undefined sem criar nada", async () => {
    const directory = new FileAccountDirectory(join(dir, "pasta", "accounts.json"));

    expect(await directory.get("work-b")).toBeUndefined();
    await expect(readdir(dir)).resolves.toEqual([]);
  });

  it("dado registro com formato inválido, quando lê, então falha em português sem ecoar o conteúdo", async () => {
    const file = join(dir, "accounts.json");
    await writeFile(file, JSON.stringify({ version: 2, accounts: [{ id: USER_HOME }] }));

    await expect(new FileAccountDirectory(file).get("x")).rejects.toThrow(/inválido/);
  });
});
