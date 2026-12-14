import { describe, expect, it } from "vitest";
import { systemClock } from "../src/core/types.js";
import {
  Admission,
  type Alerter,
  type HoldBook,
  Interceptor,
  type InterceptorEvent,
  PlanLimitVerdict,
  type SwapAttempt,
} from "../src/router/interceptor.js";
import { INTERCEPTOR_DEFAULTS, type InterceptorConfig } from "../src/router/router-config.js";

function make(options: {
  config?: Partial<InterceptorConfig>;
  attempt?: SwapAttempt;
  delayMs?: number;
  heldByRegistry?: boolean;
  active?: () => string;
}) {
  const events: InterceptorEvent[] = [];
  const texts: string[] = [];
  let runs = 0;
  let active = "a";
  const holds: HoldBook = {
    record: async () => undefined,
    isHeld: async (id) => options.heldByRegistry === true && id === "a",
  };
  const alert: Alerter = { once: async (_key, text) => void texts.push(text) };
  const gate = new Interceptor({
    clock: systemClock,
    config: { ...INTERCEPTOR_DEFAULTS, releaseSpacingMs: 0, ...options.config },
    swap: {
      async run() {
        runs += 1;
        await new Promise((resolve) => setTimeout(resolve, options.delayMs ?? 0));
        const attempt = options.attempt ?? { outcome: "committed", journalId: "j", detail: "swap" };
        if (attempt.outcome === "committed") active = "b";
        return attempt;
      },
    },
    holds,
    alert,
    activeAccount: async () => (options.active === undefined ? active : options.active()),
    invalidate: () => undefined,
    log: (event) => events.push(event),
  });
  return { gate, events, texts, runs: () => runs };
}

const live = new AbortController().signal;
const FUTURE = new Date(Date.now() + 3_600_000);

describe("Interceptor", () => {
  it("does nothing when disabled", async () => {
    const { gate, runs } = make({ config: { enabled: false } });
    expect(gate.covers("a", "a")).toBe(false);
    expect(await gate.admit("a", Date.now(), live)).toBe(Admission.Go);
    expect(await gate.onPlanLimit("a", "week", FUTURE, Date.now(), live)).toBe(PlanLimitVerdict.GiveUp);
    gate.onUtilization("a", 1);
    expect(runs()).toBe(0);
  });

  it("covers the active account, an unknown owner and an account just refused, but not a stranger", async () => {
    const { gate } = make({});
    expect(gate.covers(null, "a")).toBe(true);
    expect(gate.covers("a", "a")).toBe(true);
    expect(gate.covers("z", "a")).toBe(false);
    await gate.onPlanLimit("z", "five-hour", FUTURE, Date.now(), live);
    expect(gate.covers("z", "b")).toBe(true);
  });

  it("an unknown reset still holds for a few minutes and the swap runs once", async () => {
    const { gate, runs } = make({});
    expect(await gate.onPlanLimit("a", "week", null, Date.now(), live)).toBe(PlanLimitVerdict.Retry);
    expect(runs()).toBe(1);
  });

  it("a request on an account the registry holds starts the swap and is released with a new credential", async () => {
    const { gate, runs } = make({ heldByRegistry: true });
    expect(await gate.admit("a", Date.now(), live)).toBe(Admission.GoWithNewCredential);
    expect(runs()).toBe(1);
  });

  it("a held request whose slot already moved goes with the new credential and starts no swap", async () => {
    const { gate, runs } = make({ heldByRegistry: true, active: () => "b" });
    expect(await gate.admit("a", Date.now(), live)).toBe(Admission.GoWithNewCredential);
    expect(runs()).toBe(0);
  });

  it("a 429 whose slot already moved is repeated without a new swap", async () => {
    const { gate, runs } = make({ active: () => "b" });
    expect(await gate.onPlanLimit("a", "five-hour", FUTURE, Date.now(), live)).toBe(PlanLimitVerdict.Retry);
    expect(runs()).toBe(0);
  });

  it("only the requests of the account being swapped wait", async () => {
    const { gate } = make({ delayMs: 200 });
    const first = gate.onPlanLimit("a", "five-hour", FUTURE, Date.now(), live);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const started = Date.now();
    expect(await gate.admit("other", started, live)).toBe(Admission.Go);
    expect(Date.now() - started).toBeLessThan(100);
    expect(await first).toBe(PlanLimitVerdict.Retry);
  });

  it("a client that goes away stops waiting", async () => {
    const { gate } = make({ delayMs: 300 });
    const controller = new AbortController();
    const waiting = gate.onPlanLimit("a", "five-hour", FUTURE, Date.now(), controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();
    expect(await waiting).toBe(PlanLimitVerdict.GiveUp);
    const already = new AbortController();
    already.abort();
    expect(await gate.admit("a", Date.now(), already.signal)).toBe(Admission.Go);
  });

  it("a full queue lets the request through", async () => {
    const { gate, events } = make({ delayMs: 200, config: { maxQueued: 1 } });
    const first = gate.onPlanLimit("a", "five-hour", FUTURE, Date.now(), live);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = gate.admit("a", Date.now(), live);
    const third = await gate.admit("a", Date.now(), live);
    expect(third).toBe(Admission.Go);
    expect(events.some((event) => event.kind === "queue-full")).toBe(true);
    await first;
    await second;
  });

  it("tells the owner with different words when the swap was attempted and failed", async () => {
    const { gate, texts } = make({ attempt: { outcome: "rolled_back", journalId: "j", detail: "swap" } });
    expect(await gate.onPlanLimit("a", "five-hour", FUTURE, Date.now(), live)).toBe(PlanLimitVerdict.GiveUp);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain("rolled_back");
  });

  it("preventive: below the threshold or inside the cooldown asks for nothing", async () => {
    const { gate, runs } = make({});
    gate.onUtilization("a", 0.5);
    gate.onUtilization("a", null);
    expect(runs()).toBe(0);
    gate.onUtilization("a", 0.995);
    gate.onUtilization("a", 0.996);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(runs()).toBe(1);
  });
});
