import { describe, expect, it } from "vitest";
import { childEnv } from "../src/update/exec-port.js";

describe("environment of the update commands", () => {
  it("given a caller inside a git hook, when the child environment is built, then no variable points at a repository", () => {
    // Given
    const env = {
      PATH: "/bin",
      GIT_DIR: "/somewhere/.git",
      GIT_WORK_TREE: "/somewhere",
      GIT_INDEX_FILE: "i",
    };
    // When
    const child = childEnv(env);
    // Then
    expect(child.GIT_DIR).toBeUndefined();
    expect(child.GIT_WORK_TREE).toBeUndefined();
    expect(child.GIT_INDEX_FILE).toBeUndefined();
    expect(child.PATH).toBe("/bin");
    expect(child.GIT_TERMINAL_PROMPT).toBe("0");
  });
});
