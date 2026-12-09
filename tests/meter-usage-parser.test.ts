import { describe, expect, it } from "vitest";
import { parseResetText, parseUsageOutput, usageLinesToSample } from "../src/meter/usage-parser.js";
import { NOW } from "./registry-support.js";

const ZONE = "America/Sao_Paulo";

/** Formato do `claude -p /usage` (the assistant, src/agent/usage-probe.ts), com dicas e ranking que devem ser ignorados. */
const USAGE_OUTPUT = [
  "Usage",
  "Current session: 42% used · resets Dec 7 at 6:00pm (America/Sao_Paulo)",
  "Current week (all models): 31% used · resets Dec 12 at 9:30am (America/Sao_Paulo)",
  "Current week (Opus): 12% used · resets Dec 12 at 9:30am (America/Sao_Paulo)",
  "Tip: use /compact to save context",
  "Top sessions: projeto-secreto 80%",
].join("\n");

describe("meter: leitura do /usage", () => {
  it("dado saída do /usage, quando lê, então reconhece sessão, semana e semana por modelo e ignora o resto", () => {
    // When
    const lines = parseUsageOutput(USAGE_OUTPUT);

    // Then
    expect(lines.map((line) => [line.kind, line.label, line.usedPercent])).toEqual([
      ["session", "", 42],
      ["week", "all models", 31],
      ["week_model", "Opus", 12],
    ]);
    expect(lines[0]).toMatchObject({ resetText: "Dec 7 at 6:00pm", timeZone: "America/Sao_Paulo" });
  });

  it("dado saída do /usage, quando vira amostra, então percentuais e resets ficam em ISO UTC (fuso de São Paulo)", () => {
    // When
    const sample = usageLinesToSample(parseUsageOutput(USAGE_OUTPUT), {
      accountId: "a",
      now: NOW,
      source: "usage-command",
    });

    // Then
    expect(sample).toEqual({
      accountId: "a",
      measuredAt: "2026-12-07T15:00:00.000Z",
      source: "usage-command",
      fiveHourPercent: 42,
      fiveHourResetsAt: "2026-12-07T21:00:00.000Z",
      weeklyPercent: 31,
      weeklyResetsAt: "2026-12-12T12:30:00.000Z",
      blocked: false,
    });
  });

  it("dado 100% usado na janela, quando vira amostra, então a conta consta como bloqueada", () => {
    // Given
    const output = "Current session: 100% used · resets Dec 7 at 6:00pm (America/Sao_Paulo)";

    // When
    const sample = usageLinesToSample(parseUsageOutput(output), {
      accountId: "a",
      now: NOW,
      source: "usage-command",
    });

    // Then
    expect(sample?.blocked).toBe(true);
  });

  it("dado saída sem nenhuma linha reconhecida, quando vira amostra, então devolve null", () => {
    // When / Then
    expect(
      usageLinesToSample(parseUsageOutput("formato novo\nsem nada conhecido"), {
        accountId: "a",
        now: NOW,
        source: "usage-command",
      }),
    ).toBeNull();
  });

  it("dado reset sem fuso, quando vira amostra, então usa o fuso padrão informado", () => {
    // Given
    const output = "Current session: 10% used · resets Dec 7 at 6:00pm";

    // When
    const sample = usageLinesToSample(parseUsageOutput(output), {
      accountId: "a",
      now: NOW,
      source: "usage-command",
      defaultTimeZone: "UTC",
    });

    // Then
    expect(sample?.fiveHourResetsAt).toBe("2026-12-07T18:00:00.000Z");
  });

  it("dado só horário (9:30am) que já passou hoje, quando lê o reset, então vale o dia seguinte", () => {
    // When
    const reset = parseResetText("9:30am", NOW, ZONE);

    // Then
    expect(reset?.toISOString()).toBe("2026-12-08T12:30:00.000Z");
  });

  it("dado data já distante no passado, quando lê o reset, então assume o ano seguinte", () => {
    // When
    const reset = parseResetText("Jan 3 at 9:00am", NOW, ZONE);

    // Then
    expect(reset?.toISOString()).toBe("2027-01-03T12:00:00.000Z");
  });

  it("dado dia sem hora, quando lê o reset, então vale o fim do dia; formato desconhecido vira null", () => {
    // When / Then
    expect(parseResetText("Dec 9", NOW, ZONE)?.toISOString()).toBe("2026-12-10T02:59:00.000Z");
    expect(parseResetText("quando der", NOW, ZONE)).toBeNull();
  });
});
