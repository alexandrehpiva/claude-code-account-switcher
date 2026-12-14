import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  EventStream,
  type LineResult,
  type LineSource,
  lineSourceFrom,
  plainText,
} from "../src/app/channel.js";
import { AppConfirmer, NotConfirmedReason } from "../src/app/confirmation.js";
import { AppError } from "../src/app/errors.js";
import { MutableClock } from "./swap-helpers.js";

interface Emitted {
  event: string;
  nonce?: string;
  method?: string;
  action?: string;
  summary?: string;
  expiresAt?: string;
  timeoutSeconds?: number;
  version?: number;
  at?: string;
}

/** The app side of the conversation: reads what `cca` printed and decides what to send back. */
class ScriptedApp implements LineSource {
  readonly printed: Emitted[] = [];
  drained = 0;
  constructor(
    private readonly clock: MutableClock,
    private readonly reply: (question: Emitted, app: ScriptedApp) => LineResult,
  ) {}
  write = (line: string): void => {
    this.printed.push(JSON.parse(line) as Emitted);
  };
  next(): Promise<LineResult> {
    const question = [...this.printed].reverse().find((entry) => entry.event === "confirm-required");
    if (question === undefined) throw new Error("the question was not printed before reading the answer");
    return Promise.resolve(this.reply(question, this));
  }
  drain(): void {
    this.drained += 1;
  }
  close(): void {}
  advance(ms: number): void {
    this.clock.advance(ms);
  }
}

const answer = (nonce: string | undefined, decision = "approve", method = "button"): LineResult => ({
  kind: "line",
  line: JSON.stringify({ event: "confirm", nonce, method, decision }),
});

function setup(reply: (question: Emitted, app: ScriptedApp) => LineResult, timeoutMs = 60_000) {
  const clock = new MutableClock(new Date("2026-12-07T12:00:00.000Z"));
  const app = new ScriptedApp(clock, reply);
  const confirmer = new AppConfirmer({
    stream: new EventStream(app.write, clock),
    lines: app,
    clock,
    timeoutMs,
  });
  return { app, confirmer };
}

const REQUEST = { action: "swap", summary: "Switch to the account Work B" } as const;

async function refusalOf(promise: Promise<unknown>): Promise<AppError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AppError) return error;
    throw error;
  }
  throw new Error("expected the confirmation to be refused");
}

describe("app confirmation: the question", () => {
  it("given a request, when asked, then confirm-required carries the nonce, the method, the action, the plain summary and the expiry", async () => {
    // Given
    const { app, confirmer } = setup((question) => answer(question.nonce));
    // When
    await confirmer.confirm(REQUEST);
    // Then
    const question = app.printed[0] as Emitted;
    expect(question).toMatchObject({
      version: 1,
      event: "confirm-required",
      method: "button",
      action: "swap",
      summary: "Switch to the account Work B",
      timeoutSeconds: 60,
      expiresAt: "2026-12-07T12:01:00.000Z",
      at: "2026-12-07T12:00:00.000Z",
    });
    expect(question.nonce?.length).toBeGreaterThanOrEqual(21);
  });

  it("given two questions, when asked, then each has its own random nonce", async () => {
    // Given
    const { app, confirmer } = setup((question) => answer(question.nonce));
    // When
    await confirmer.confirm(REQUEST);
    await confirmer.confirm(REQUEST);
    // Then
    const nonces = app.printed.filter((entry) => entry.event === "confirm-required").map((e) => e.nonce);
    expect(new Set(nonces).size).toBe(2);
  });

  it("given a summary with control characters, when asked, then the window text is plain", async () => {
    // Given
    const { app, confirmer } = setup((question) => answer(question.nonce));
    // When
    await confirmer.confirm({ action: "swap", summary: "Switch\u0000 to\n the\u001b[31m account" });
    // Then
    expect(app.printed[0]?.summary).toBe("Switch to the[31m account");
    expect(plainText("a".repeat(500)).length).toBe(200);
  });

  it("given answers that arrived before the question, when asked, then they are thrown away first", async () => {
    // Given
    const { app, confirmer } = setup((question) => answer(question.nonce));
    // When
    await confirmer.confirm(REQUEST);
    // Then
    expect(app.drained).toBe(1);
  });
});

describe("app confirmation: the answer", () => {
  it("given the right nonce with approve, when answered in time, then it is confirmed with the method and a confirmed event follows", async () => {
    // Given
    const { app, confirmer } = setup((question) => answer(question.nonce));
    // When
    const record = await confirmer.confirm(REQUEST);
    // Then
    expect(record).toEqual({ method: "button" });
    expect(app.printed.map((entry) => entry.event)).toEqual(["confirm-required", "confirmed"]);
    expect(JSON.stringify(record)).not.toContain(String(app.printed[0]?.nonce));
  });

  it("given the owner says no, when answered, then it refuses with not-confirmed and reason denied", async () => {
    // Given
    const { confirmer } = setup((question) => answer(question.nonce, "deny"));
    // When
    const error = await refusalOf(confirmer.confirm(REQUEST));
    // Then
    expect(error.code).toBe("not-confirmed");
    expect(error.detail).toEqual({ reason: NotConfirmedReason.Denied });
  });

  it("given a wrong nonce, when answered, then it refuses with reason wrong-nonce", async () => {
    // Given
    const { confirmer } = setup(() => answer("not-the-nonce"));
    // When
    const error = await refusalOf(confirmer.confirm(REQUEST));
    // Then
    expect(error.detail).toEqual({ reason: NotConfirmedReason.WrongNonce });
  });

  it("given an answer for a nonce that was already used, when the next question is answered with it, then it refuses (no replay)", async () => {
    // Given
    let first: string | undefined;
    const { confirmer } = setup((question) => {
      first ??= question.nonce;
      return answer(first);
    });
    await confirmer.confirm(REQUEST);
    // When
    const error = await refusalOf(confirmer.confirm(REQUEST));
    // Then
    expect(error.detail).toEqual({ reason: NotConfirmedReason.WrongNonce });
  });

  it("given an answer that arrives after the expiry, when answered, then it refuses with reason expired", async () => {
    // Given
    const { confirmer } = setup((question, app) => {
      app.advance(60_001);
      return answer(question.nonce);
    });
    // When
    const error = await refusalOf(confirmer.confirm(REQUEST));
    // Then
    expect(error.detail).toEqual({ reason: NotConfirmedReason.Expired });
  });

  it("given an answer exactly at the expiry instant, when answered, then it still counts", async () => {
    // Given
    const { confirmer } = setup((question, app) => {
      app.advance(60_000);
      return answer(question.nonce);
    });
    // When / Then
    await expect(confirmer.confirm(REQUEST)).resolves.toEqual({ method: "button" });
  });

  it("given no answer in time, when the wait ends, then it refuses with reason timeout", async () => {
    // Given
    const { confirmer } = setup(() => ({ kind: "timeout" }));
    // When
    const error = await refusalOf(confirmer.confirm(REQUEST));
    // Then
    expect(error.detail).toEqual({ reason: NotConfirmedReason.Timeout });
  });

  it("given standard input closes, when waiting, then it refuses with reason no-answer", async () => {
    // Given
    const { confirmer } = setup(() => ({ kind: "closed" }));
    // When
    const error = await refusalOf(confirmer.confirm(REQUEST));
    // Then
    expect(error.detail).toEqual({ reason: NotConfirmedReason.NoAnswer });
  });

  it.each([
    ["a method this version does not accept", (nonce?: string) => answer(nonce, "approve", "face-id")],
    ["not JSON", () => ({ kind: "line", line: "yes" }) as LineResult],
    [
      "another event",
      (nonce?: string) => ({ kind: "line", line: JSON.stringify({ event: "code", nonce }) }) as LineResult,
    ],
    ["a JSON value that is not an object", () => ({ kind: "line", line: "42" }) as LineResult],
    [
      "missing the decision",
      (nonce?: string) =>
        ({ kind: "line", line: JSON.stringify({ event: "confirm", nonce, method: "button" }) }) as LineResult,
    ],
    [
      "too long",
      () => ({ kind: "line", line: `{"event":"confirm","nonce":"${"x".repeat(20_000)}"}` }) as LineResult,
    ],
  ])(
    "given an answer that is %s, when answered, then it refuses with reason invalid-answer",
    async (_name, make) => {
      // Given
      const { confirmer } = setup((question) => make(question.nonce));
      // When
      const error = await refusalOf(confirmer.confirm(REQUEST));
      // Then
      expect(error.code).toBe("not-confirmed");
      expect(error.detail).toEqual({ reason: NotConfirmedReason.Invalid });
    },
  );

  it("given the owner says yes by the word 'confirm' typed as text, when answered, then it is not accepted (only the structured answer counts)", async () => {
    // Given
    const { confirmer } = setup(() => ({ kind: "line", line: "confirm" }));
    // When
    const error = await refusalOf(confirmer.confirm(REQUEST));
    // Then
    expect(error.detail).toEqual({ reason: NotConfirmedReason.Invalid });
  });
});

describe("app confirmation: the line reader on a real stream", () => {
  it("given lines written before and after the wait, when read, then they arrive in order, then a timeout, then closed", async () => {
    // Given
    const input = new PassThrough();
    const lines = lineSourceFrom(input);
    input.write("first\nsecond\n");
    // When
    const first = await lines.next(500);
    const second = await lines.next(500);
    const waiting = lines.next(500);
    input.write("third\n");
    const third = await waiting;
    const timedOut = await lines.next(20);
    input.end();
    const closed = await lines.next(500);
    // Then
    expect([first, second, third]).toEqual([
      { kind: "line", line: "first" },
      { kind: "line", line: "second" },
      { kind: "line", line: "third" },
    ]);
    expect(timedOut).toEqual({ kind: "timeout" });
    expect(closed).toEqual({ kind: "closed" });
    lines.close();
  });

  it("given nothing arrives, when the deadline passes, then it reports a timeout; and drain drops what was not read", async () => {
    // Given
    const input = new PassThrough();
    const lines = lineSourceFrom(input);
    // When
    const timedOut = await lines.next(20);
    input.write("stale\n");
    await new Promise((resolve) => setTimeout(resolve, 20));
    lines.drain();
    const after = await lines.next(20);
    // Then
    expect(timedOut).toEqual({ kind: "timeout" });
    expect(after).toEqual({ kind: "timeout" });
    lines.close();
  });
});
