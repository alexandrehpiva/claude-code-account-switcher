import { describe, expect, it } from "vitest";
import { reportScheduleJson } from "../src/app/schedule-output.js";

function sink() {
  const out: string[] = [];
  let code = 0;
  return {
    out,
    code: () => code,
    sink: {
      io: { out: (text: string) => out.push(text), err: () => undefined },
      setExitCode: (value: number) => {
        code = value;
      },
    },
  };
}

describe("reportScheduleJson", () => {
  it("given a scheduler that worked, when reported, then it is {version, ok, messages} and the exit code is untouched", () => {
    // Given
    const capture = sink();
    // When
    reportScheduleJson(capture.sink, true, ["installed"]);
    // Then
    expect(JSON.parse(capture.out.join(""))).toEqual({ version: 1, ok: true, messages: ["installed"] });
    expect(capture.code()).toBe(0);
  });

  it("given a scheduler that failed, when reported, then it is the schedule-failed envelope with the messages and exit 1", () => {
    // Given
    const capture = sink();
    // When
    reportScheduleJson(capture.sink, false, ["launchctl refused", "nothing was loaded"]);
    // Then
    const envelope = JSON.parse(capture.out.join("")) as {
      version: number;
      error: { code: string; message: string; detail: { messages: string[] } };
    };
    expect(envelope.error.code).toBe("schedule-failed");
    expect(envelope.error.detail.messages).toEqual(["launchctl refused", "nothing was loaded"]);
    expect(capture.code()).toBe(1);
  });
});
