import { mkdir, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RateLimitSource } from "../src/meter/rate-limit-source.js";
import { StatuslineSource } from "../src/meter/statusline-source.js";
import { UsageCommandSource } from "../src/meter/usage-command-source.js";
import { type ProcessRequest, type ProcessRunner, UsageSourceError } from "../src/meter/usage-source.js";
import { FakeClock, makeAccount, makeSandbox, NOW, type Sandbox } from "./registry-support.js";

const EPOCH_NOW = Math.floor(NOW.getTime() / 1000);

class FakeRunner implements ProcessRunner {
  readonly requests: ProcessRequest[] = [];
  constructor(private readonly output: string | Error) {}
  async run(request: ProcessRequest): Promise<string> {
    this.requests.push(request);
    if (this.output instanceof Error) throw this.output;
    return this.output;
  }
}

describe("meter: fontes de uso", () => {
  let box: Sandbox;
  let clock: FakeClock;
  beforeEach(async () => {
    box = await makeSandbox();
    clock = new FakeClock(NOW);
  });
  afterEach(async () => {
    await box.cleanup();
  });

  describe("UsageCommandSource", () => {
    const output = "Current session: 55% used · resets Dec 7 at 6:00pm (America/Sao_Paulo)";

    it("dado conta com pasta, quando mede, então roda claude -p /usage com CLAUDE_CONFIG_DIR da conta e devolve a amostra", async () => {
      // Given
      const runner = new FakeRunner(output);
      const source = new UsageCommandSource({
        runner,
        clock,
        claudeCommand: "claude",
        probeDir: box.folder("probe"),
      });

      // When
      const sample = await source.read(makeAccount({ id: "b", configDir: "/fake/pasta-b" }));

      // Then
      expect(runner.requests).toHaveLength(1);
      expect(runner.requests[0]?.command).toBe("/usr/bin/env");
      expect(runner.requests[0]?.args).toEqual(["CLAUDE_CONFIG_DIR=/fake/pasta-b", "claude", "-p", "/usage"]);
      expect(runner.requests[0]?.cwd).toBe(join(box.folder("probe"), "b"));
      expect(sample).toMatchObject({ accountId: "b", source: "usage-command", fiveHourPercent: 55 });
    });

    it("dado conta do slot padrão, quando mede, então não define CLAUDE_CONFIG_DIR", async () => {
      // Given
      const runner = new FakeRunner(output);
      const source = new UsageCommandSource({
        runner,
        clock,
        claudeCommand: "claude",
        probeDir: box.folder("probe"),
      });

      // When
      await source.read(makeAccount({ id: "padrao", configDir: null }));

      // Then
      expect(runner.requests[0]?.args).toEqual(["claude", "-p", "/usage"]);
    });

    it("dado saída em formato desconhecido, quando mede, então falha com UsageSourceError seguro", async () => {
      // Given
      const source = new UsageCommandSource({
        runner: new FakeRunner("nada conhecido"),
        clock,
        claudeCommand: "claude",
        probeDir: box.folder("probe"),
      });

      // When / Then
      await expect(source.read(makeAccount({ id: "a" }))).rejects.toBeInstanceOf(UsageSourceError);
    });
  });

  describe("RateLimitSource", () => {
    const fileFor = (id: string) => join(box.folder("entrada"), `${id}.txt`);

    it("dado captura de cabeçalhos anthropic-ratelimit-unified-*, quando lê, então converte fração em percentual e epoch em ISO", async () => {
      // Given
      await mkdir(box.folder("entrada"), { recursive: true });
      await writeFile(
        fileFor("a"),
        [
          "HTTP/2 200",
          "anthropic-ratelimit-unified-status: allowed",
          "anthropic-ratelimit-unified-5h-utilization: 0.42",
          `anthropic-ratelimit-unified-5h-reset: ${EPOCH_NOW + 3600}`,
          "anthropic-ratelimit-unified-7d-utilization: 0.305",
          `anthropic-ratelimit-unified-7d-reset: ${EPOCH_NOW + 86400}`,
        ].join("\n"),
      );
      const source = new RateLimitSource({ clock, fileFor: (account) => fileFor(account.id) });

      // When
      const sample = await source.read(makeAccount({ id: "a" }));

      // Then
      expect(sample).toEqual({
        accountId: "a",
        measuredAt: NOW.toISOString(),
        source: "rate-limit-header",
        fiveHourPercent: 42,
        fiveHourResetsAt: "2026-12-07T16:00:00.000Z",
        weeklyPercent: 30.5,
        weeklyResetsAt: "2026-12-08T15:00:00.000Z",
        blocked: false,
      });
    });

    it("dado rate_limit_event rejeitado, quando lê, então a conta consta bloqueada até o resetsAt", async () => {
      // Given
      await mkdir(box.folder("entrada"), { recursive: true });
      const event = {
        type: "rate_limit_event",
        rate_limit_info: {
          status: "rejected",
          resetsAt: EPOCH_NOW + 7200,
          rateLimitType: "five_hour",
          utilization: 1,
        },
      };
      await writeFile(fileFor("a"), `${JSON.stringify(event)}\n`);
      const source = new RateLimitSource({ clock, fileFor: (account) => fileFor(account.id) });

      // When
      const sample = await source.read(makeAccount({ id: "a" }));

      // Then
      expect(sample).toMatchObject({
        blocked: true,
        fiveHourPercent: 100,
        fiveHourResetsAt: "2026-12-07T17:00:00.000Z",
      });
    });

    it("dado arquivo ausente ou sem nada reconhecido, quando lê, então devolve null (não é erro)", async () => {
      // Given
      await mkdir(box.folder("entrada"), { recursive: true });
      await writeFile(fileFor("vazia"), 'linha qualquer\n{"type":"outro"}\n');
      const source = new RateLimitSource({ clock, fileFor: (account) => fileFor(account.id) });

      // When / Then
      expect(await source.read(makeAccount({ id: "nao-existe" }))).toBeNull();
      expect(await source.read(makeAccount({ id: "vazia" }))).toBeNull();
    });
  });

  describe("StatuslineSource", () => {
    async function writeCache(name: string, ts: number, fivePercent: number): Promise<void> {
      const dir = join(box.userHome, ".claude", "limit-guard");
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, name),
        JSON.stringify({
          ts,
          rate_limits: {
            five_hour: { used_percentage: fivePercent, resets_at: EPOCH_NOW + 1800 },
            seven_day: { used_percentage: 20, resets_at: EPOCH_NOW + 86400 },
          },
        }),
      );
      await utimes(join(dir, name), new Date(), new Date());
    }
    const limitGuardDir = () => join(box.userHome, ".claude", "limit-guard");

    it("dado cache fresco da statusline, quando lê a conta do slot padrão, então devolve a amostra do mais recente", async () => {
      // Given
      await writeCache("sessao-velha.json", EPOCH_NOW - 120, 10);
      await writeCache("sessao-nova.json", EPOCH_NOW - 30, 64);
      const source = new StatuslineSource({ limitGuardDir: limitGuardDir(), clock });

      // When
      const sample = await source.read(makeAccount({ id: "padrao", configDir: null }));

      // Then
      expect(sample).toMatchObject({
        source: "statusline",
        fiveHourPercent: 64,
        weeklyPercent: 20,
        fiveHourResetsAt: "2026-12-07T15:30:00.000Z",
        blocked: false,
      });
    });

    it("dado cache velho (mais de 10 min), quando lê, então ignora", async () => {
      // Given
      await writeCache("sessao.json", EPOCH_NOW - 3600, 64);
      const source = new StatuslineSource({ limitGuardDir: limitGuardDir(), clock });

      // When / Then
      expect(await source.read(makeAccount({ id: "padrao", configDir: null }))).toBeNull();
    });

    it("dado conta com pasta própria, quando lê, então não atribui o dado da statusline a ela", async () => {
      // Given
      await writeCache("sessao.json", EPOCH_NOW - 30, 64);
      const source = new StatuslineSource({ limitGuardDir: limitGuardDir(), clock });

      // When / Then
      expect(await source.read(makeAccount({ id: "b", configDir: "/fake/b" }))).toBeNull();
    });

    it("dado pasta limit-guard inexistente, quando lê, então devolve null", async () => {
      // Given
      const source = new StatuslineSource({ limitGuardDir: limitGuardDir(), clock });

      // When / Then
      expect(await source.read(makeAccount({ id: "padrao", configDir: null }))).toBeNull();
    });
  });
});
