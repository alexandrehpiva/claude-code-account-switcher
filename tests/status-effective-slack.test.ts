import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { account, runRegistry, seedRegistry, seedSwapState, seedUsage } from "./integration-support.js";
import { FakeClock, makeSandbox, NOW, type Sandbox } from "./registry-support.js";

/** `usage.effectiveSlack` in `cca status --json`: the headroom the automatic swap itself ranks accounts by. */
let box: Sandbox;
let clock: FakeClock;
beforeEach(async () => {
  box = await makeSandbox();
  clock = new FakeClock(NOW);
});
afterEach(async () => {
  await box.cleanup();
});

interface SlackReport {
  readonly accounts: readonly {
    readonly id: string;
    readonly usage: {
      readonly effectiveSlack: { percent: number; points: number; bottleneck: string } | null;
    };
  }[];
}

async function statusWith(usage: Record<string, [number, number] | null>): Promise<SlackReport> {
  const ids = Object.keys(usage);
  await seedRegistry(
    box,
    ids.map((id, index) => account(id, index === 0 ? {} : { configDir: `/x/folder-${id}` })),
  );
  await seedSwapState(
    box,
    ids[0] ?? "a",
    Object.fromEntries(ids.map((id, index) => [id, { state: index === 0 ? "active" : "parked" }])),
  );
  for (const [id, pair] of Object.entries(usage)) {
    if (pair !== null) await seedUsage(box, id, pair[0], pair[1]);
  }
  const result = await runRegistry(box, clock, ["status", "--json"]);
  expect(result.code).toBe(0);
  return JSON.parse(result.out) as SlackReport;
}

function slackOf(report: SlackReport, id: string) {
  return report.accounts.find((entry) => entry.id === id)?.usage.effectiveSlack;
}

describe("cca status --json: effective headroom of each account", () => {
  it("given the 5 h window free and the week at 99%, when reading the status, then about 1% is left and the week binds", async () => {
    // Given / When
    const report = await statusWith({ a: [0, 99] });
    // Then: 1 week point is worth 1 / 0.15 = 6.7 points of the 5 h window
    const slack = slackOf(report, "a");
    expect(slack?.percent).toBeCloseTo(1, 5);
    expect(slack?.points).toBeCloseTo(6.67, 1);
    expect(slack?.bottleneck).toBe("week");
  });

  it("given the week used up, when reading the status, then nothing is left", async () => {
    const report = await statusWith({ a: [10, 100] });
    expect(slackOf(report, "a")?.percent).toBe(0);
  });

  it("given the 5 h window used up, when reading the status, then nothing is left", async () => {
    const report = await statusWith({ a: [100, 10] });
    expect(slackOf(report, "a")?.percent).toBe(0);
  });

  it("given both windows with room, when reading the status, then what is left is the 5 h window, the tighter one", async () => {
    const report = await statusWith({ a: [20, 10] });
    const slack = slackOf(report, "a");
    expect(slack?.percent).toBeCloseTo(80, 5);
    expect(slack?.bottleneck).toBe("five-hour");
  });

  it("given an account with no measurement, when reading the status, then the headroom is null, not a number", async () => {
    const report = await statusWith({ a: [20, 10], b: null });
    expect(slackOf(report, "b")).toBeNull();
    expect(slackOf(report, "a")).not.toBeNull();
  });
});
