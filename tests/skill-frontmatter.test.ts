import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SKILL = join(import.meta.dirname, "..", "skills", "claude-accounts", "SKILL.md");

describe("claude-accounts skill frontmatter", () => {
  it("given the folded description, when the frontmatter is read, then every line of it is indented (valid YAML)", async () => {
    // Given
    const text = await readFile(SKILL, "utf8");
    // When
    const [opening, name, key, ...rest] = text.split("\n");
    const description = rest.slice(0, rest.indexOf("---"));
    // Then
    expect([opening, name, key]).toEqual(["---", "name: claude-accounts", "description: >-"]);
    expect(description.length).toBeGreaterThan(0);
    expect(description.every((line) => line.startsWith("  "))).toBe(true);
  });
});
