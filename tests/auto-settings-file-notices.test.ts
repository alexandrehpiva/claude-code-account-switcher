import { readFile, writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import {
  activeId,
  enable,
  FakeCommands,
  readEvents,
  runCca,
  seedUsage,
  setup,
  UNATTENDED,
  WORK_A_B_PERSONAL_C,
} from "./auto-unattended-support.js";
import type { Lab } from "./swap-helpers.js";

async function overThreshold() {
  const lab = await setup(WORK_A_B_PERSONAL_C);
  const commands = new FakeCommands();
  await enable(lab, commands);
  await seedUsage(lab, "a", 95);
  await seedUsage(lab, "b", 5);
  await seedUsage(lab, "c", 40);
  return { lab, commands };
}

const statusJson = async (lab: Lab, commands: FakeCommands) =>
  JSON.parse((await runCca(lab, commands, ["status", "--json"])).out.join("\n")) as {
    mode: string;
    notices: { code: string; message: string }[];
  };
const configJson = async (lab: Lab, commands: FakeCommands) =>
  JSON.parse((await runCca(lab, commands, ["config", "--json"])).out.join("\n")) as {
    notices: { code: string; message: string }[];
  };

const UNUSABLE_MODES: readonly [string, string][] = [
  ["broken JSON", "{ not json"],
  ["a newer version", JSON.stringify({ version: 2, notifyOnly: true })],
  ["an unknown key", JSON.stringify({ version: 1, notifyOnly: true, somethingNew: 1 })],
];

describe("an unusable auto-modes.json is ignored and the owner is told", () => {
  it.each(UNUSABLE_MODES)(
    "given %s, when status and config run, then both list modes-file-invalid and the file is not changed",
    async (_name, content) => {
      // Given
      const { lab, commands } = await overThreshold();
      await writeFile(lab.paths.autoModesFile, content);

      // When
      const status = await statusJson(lab, commands);
      const config = await configJson(lab, commands);

      // Then
      for (const notices of [status.notices, config.notices]) {
        expect(notices).toEqual([expect.objectContaining({ code: "modes-file-invalid" })]);
        expect(notices[0]?.message).toContain("ignored");
        expect(notices[0]?.message).toContain("default settings apply");
      }
      expect(status.mode).toBe("default");
      expect(await readFile(lab.paths.autoModesFile, "utf8")).toBe(content);
    },
  );

  it.each(UNUSABLE_MODES)(
    "given %s, when the job runs, then it decides as with the defaults (notifyOnly inside is not obeyed) and swaps",
    async (_name, content) => {
      // Given
      const { lab, commands } = await overThreshold();
      await writeFile(lab.paths.autoModesFile, content);

      // When
      await runCca(lab, commands, UNATTENDED);

      // Then
      expect(await activeId(lab)).toBe("b");
      expect((await readEvents(lab)).filter((event) => event.type === "auto.decision")).toEqual([
        expect.objectContaining({ action: "swap", reason: "exit-threshold", to: "b", applied: true }),
      ]);
    },
  );

  it("given a valid file or none, when status runs, then there is no such notice", async () => {
    // Given
    const { lab, commands } = await overThreshold();
    const none = await statusJson(lab, commands);
    await writeFile(lab.paths.autoModesFile, JSON.stringify({ version: 1, notifyOnly: false }));

    // When
    const valid = await statusJson(lab, commands);

    // Then
    expect(none.notices).toEqual([]);
    expect(valid.notices).toEqual([]);
  });

  it("given an unusable file, when status runs in text, then a warning line says so", async () => {
    // Given
    const { lab, commands } = await overThreshold();
    await writeFile(lab.paths.autoModesFile, "{ not json");

    // When
    const text = (await runCca(lab, commands, ["status"])).out.join("\n");

    // Then
    expect(text).toContain("Warning: The modes file (auto-modes.json) cannot be used");
  });
});

describe("an unusable priority.json is ignored and the owner is told", () => {
  const UNUSABLE_PRIORITY: readonly [string, string][] = [
    ["broken JSON", "{ not json"],
    ["a newer version", JSON.stringify({ version: 2, accountId: "b" })],
    ["an unknown key", JSON.stringify({ version: 1, accountId: "b", somethingNew: 1 })],
  ];

  it.each(UNUSABLE_PRIORITY)(
    "given %s, when status runs, then it lists priority-file-invalid, the mode is the normal one and the file is not changed",
    async (_name, content) => {
      // Given
      const { lab, commands } = await overThreshold();
      await writeFile(lab.paths.priorityFile, content);

      // When
      const status = await statusJson(lab, commands);

      // Then
      expect(status.notices).toEqual([expect.objectContaining({ code: "priority-file-invalid" })]);
      expect(status.notices[0]?.message).toContain("ignored");
      expect(status.mode).toBe("default");
      expect(await readFile(lab.paths.priorityFile, "utf8")).toBe(content);
    },
  );

  it("given an unusable priority file, when the job runs, then it decides as with no priority and swaps", async () => {
    // Given
    const { lab, commands } = await overThreshold();
    await writeFile(lab.paths.priorityFile, "{ not json");

    // When
    await runCca(lab, commands, UNATTENDED);

    // Then
    expect(await activeId(lab)).toBe("b");
  });
});
