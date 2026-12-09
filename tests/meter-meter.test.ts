import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AccountRecord, UsageSample } from "../src/core/types.js";
import { UsageCache } from "../src/meter/usage-cache.js";
import { UsageMeter } from "../src/meter/usage-meter.js";
import { type UsageSource, UsageSourceError } from "../src/meter/usage-source.js";
import { FakeClock, makeAccount, makeSandbox, NOW, type Sandbox } from "./registry-support.js";

const MINUTE = 60_000;

function sampleFor(account: AccountRecord, percent: number, source: UsageSample["source"]): UsageSample {
  return {
    accountId: account.id,
    measuredAt: NOW.toISOString(),
    source,
    fiveHourPercent: percent,
    fiveHourResetsAt: "2026-12-07T18:00:00.000Z",
    weeklyPercent: null,
    weeklyResetsAt: null,
    blocked: false,
  };
}

class ScriptedSource implements UsageSource {
  calls = 0;
  constructor(
    readonly kind: UsageSample["source"],
    readonly spawnsProcess: boolean,
    private readonly behavior: (account: AccountRecord) => UsageSample | null | Error,
  ) {}
  async read(account: AccountRecord): Promise<UsageSample | null> {
    this.calls += 1;
    const result = this.behavior(account);
    if (result instanceof Error) throw result;
    return result;
  }
}

describe("meter: medidor", () => {
  let box: Sandbox;
  let clock: FakeClock;
  let cache: UsageCache;
  beforeEach(async () => {
    box = await makeSandbox();
    clock = new FakeClock(NOW);
    cache = new UsageCache(`${box.home}/usage-cache.json`, clock);
  });
  afterEach(async () => {
    await box.cleanup();
  });

  it("dado status sem --live, quando mede, então nunca usa fonte que roda processo", async () => {
    // Given
    const command = new ScriptedSource("usage-command", true, (account) =>
      sampleFor(account, 50, "usage-command"),
    );
    const meter = new UsageMeter({ sources: [command], cache, clock });

    // When
    const [reading] = await meter.measure([makeAccount({ id: "a" })], { live: false });

    // Then
    expect(command.calls).toBe(0);
    expect(reading?.measured).toBe(false);
    expect(reading?.sample.fiveHourPercent).toBeNull();
  });

  it("dado --live, quando mede, então usa a fonte de processo e grava no cache", async () => {
    // Given
    const command = new ScriptedSource("usage-command", true, (account) =>
      sampleFor(account, 50, "usage-command"),
    );
    const meter = new UsageMeter({ sources: [command], cache, clock });

    // When
    const [reading] = await meter.measure([makeAccount({ id: "a" })], { live: true });

    // Then
    expect(reading).toMatchObject({ measured: true, origin: "source" });
    expect(reading?.sample.fiveHourPercent).toBe(50);
    expect((await cache.fresh()).get("a")?.fiveHourPercent).toBe(50);
  });

  it("dado amostra em cache dentro do TTL, quando mede de novo, então não consulta a fonte; passado o TTL, consulta", async () => {
    // Given
    const command = new ScriptedSource("usage-command", true, (account) =>
      sampleFor(account, 50, "usage-command"),
    );
    const meter = new UsageMeter({ sources: [command], cache, clock });
    const accounts = [makeAccount({ id: "a" })];
    await meter.measure(accounts, { live: true });

    // When
    clock.advance(4 * MINUTE);
    const fromCache = await meter.measure(accounts, { live: true });
    clock.advance(2 * MINUTE);
    const afterTtl = await meter.measure(accounts, { live: true });

    // Then
    expect(fromCache[0]?.origin).toBe("cache");
    expect(afterTtl[0]?.origin).toBe("source");
    expect(command.calls).toBe(2);
  });

  it("dado amostra em cache dentro do TTL, quando mede com fresh (limite acabou de aparecer), então ignora o cache e consulta a fonte", async () => {
    // Given
    const command = new ScriptedSource("usage-command", true, (account) =>
      sampleFor(account, 50, "usage-command"),
    );
    const meter = new UsageMeter({ sources: [command], cache, clock });
    const accounts = [makeAccount({ id: "a" })];
    await meter.measure(accounts, { live: true });
    clock.advance(MINUTE);

    // When
    const fresh = await meter.measure(accounts, { live: true, fresh: true });

    // Then
    expect(fresh[0]?.origin).toBe("source");
    expect(command.calls).toBe(2);
  });

  it("dado fonte que falha, quando mede, então vira 'não medido' com motivo seguro e a próxima fonte é tentada", async () => {
    // Given
    const broken = new ScriptedSource(
      "statusline",
      false,
      () => new Error("ENOENT /home/someone/secret-in-path"),
    );
    const failing = new ScriptedSource(
      "usage-command",
      true,
      () => new UsageSourceError("o /usage respondeu num formato que não reconheço"),
    );
    const meter = new UsageMeter({ sources: [broken, failing], cache, clock });

    // When
    const [reading] = await meter.measure([makeAccount({ id: "a" })], { live: true });

    // Then
    expect(reading?.measured).toBe(false);
    expect(reading?.failures).toEqual([
      "statusline: falha ao ler a fonte",
      "usage-command: o /usage respondeu num formato que não reconheço",
    ]);
    expect(JSON.stringify(reading)).not.toContain("segredo-no-caminho");
  });

  it("dado uma fonte que falha e outra que responde, quando mede, então vale a que respondeu", async () => {
    // Given
    const broken = new ScriptedSource("statusline", false, () => new Error("boom"));
    const good = new ScriptedSource("rate-limit-header", false, (account) =>
      sampleFor(account, 20, "rate-limit-header"),
    );
    const meter = new UsageMeter({ sources: [broken, good], cache, clock });

    // When
    const [reading] = await meter.measure([makeAccount({ id: "a" })], { live: false });

    // Then
    expect(reading).toMatchObject({ measured: true });
    expect(reading?.sample.source).toBe("rate-limit-header");
  });

  it("dado conta só no cofre (sem pasta) e a gêmea com pasta de medição, quando mede, então mede pela pasta e vale para as duas", async () => {
    // Given
    const command = new ScriptedSource("usage-command", true, (account) =>
      account.configDir === null ? null : sampleFor(account, 100, "usage-command"),
    );
    const meter = new UsageMeter({ sources: [command], cache, clock });
    const accounts = [
      makeAccount({ id: "dev-a", accountHash: "81e430", configDir: null }),
      makeAccount({ id: "dev-b", accountHash: "81e430" }),
    ];

    // When
    const readings = await meter.measure(accounts, { live: true });

    // Then
    expect(
      readings.map((reading) => [reading.accountId, reading.measured, reading.sample.fiveHourPercent]),
    ).toEqual([
      ["dev-a", true, 100],
      ["dev-b", true, 100],
    ]);
    expect(command.calls).toBe(1);
  });

  it("dado duas contas com o mesmo accountHash, quando mede, então mede uma vez e a amostra vale para as duas", async () => {
    // Given
    const command = new ScriptedSource("usage-command", true, (account) =>
      sampleFor(account, 70, "usage-command"),
    );
    const meter = new UsageMeter({ sources: [command], cache, clock });
    const accounts = [
      makeAccount({ id: "claude-1", accountHash: "385d29" }),
      makeAccount({ id: "claude-3", accountHash: "385d29" }),
      makeAccount({ id: "claude-4", accountHash: "bd6560" }),
    ];

    // When
    const readings = await meter.measure(accounts, { live: true });

    // Then
    expect(command.calls).toBe(2);
    expect(
      readings.map((reading) => [
        reading.accountId,
        reading.sample.accountId,
        reading.sample.fiveHourPercent,
      ]),
    ).toEqual([
      ["claude-1", "claude-1", 70],
      ["claude-3", "claude-3", 70],
      ["claude-4", "claude-4", 70],
    ]);
  });
});
