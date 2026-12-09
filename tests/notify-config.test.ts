import { describe, expect, it } from "vitest";
import { autoConfigSchema, defaultAutoConfig } from "../src/auto/auto-config.js";

const BASE = { version: 1, enabled: true, unattended: true, authorizedBy: "test", authorizedAt: null };

describe("auto.json notify (advanced override)", () => {
  it("given an auto.json without notify, when it is parsed, then notify is null (automatic WhatsApp channel)", () => {
    // Given / When
    const config = autoConfigSchema.parse(BASE);
    // Then
    expect(config.notify).toBeNull();
    expect(defaultAutoConfig().notify).toBeNull();
  });

  it("given an old auto.json with notify.command, when it is parsed, then the custom command is kept", () => {
    // Given
    const old = { ...BASE, notify: { command: ["my-notifier", "--stdin"] } };
    // When
    const config = autoConfigSchema.parse(old);
    // Then
    expect(config.notify).toEqual({ command: ["my-notifier", "--stdin"] });
  });

  it.each([
    ["an empty command", { command: [] }],
    ["an empty word", { command: [""] }],
    ["an unknown key", { command: ["x"], to: "+55 11 90000-0000" }],
  ])("given notify with %s, when it is parsed, then it is rejected", (_name, notify) => {
    // Given / When / Then
    expect(autoConfigSchema.safeParse({ ...BASE, notify }).success).toBe(false);
  });
});
