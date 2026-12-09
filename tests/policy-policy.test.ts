import { describe, expect, it } from "vitest";
import { matchesPathGlob } from "../src/policy/glob.js";
import { checkFolderPolicy } from "../src/policy/policy-engine.js";
import { type Policy, PROPOSED_POLICY } from "../src/policy/schema.js";
import { makeAccount } from "./registry-support.js";

const HOME = "/home/user";
const work = makeAccount({ id: "work-a", class: "work" });
const personal = makeAccount({ id: "personal", class: "personal" });

describe("policy: glob de pasta", () => {
  it.each([
    ["**/work/**", "/home/user/work", true],
    ["**/work/**", "/home/user/work/projeto/src", true],
    ["**/work/**", "/home/user/Work/projeto", true],
    ["**/work/**", "/home/user/personal/projeto", false],
    ["**/*acme*/**", "/home/user/Projects/acme-api/src", true],
    ["/a/*/c", "/a/b/c", true],
    ["/a/*/c", "/a/b/d/c", false],
    ["/a/?/c", "/a/bb/c", false],
  ])("dado o glob %s, quando casa %s, então %s", (glob, path, expected) => {
    expect(matchesPathGlob(glob, path)).toBe(expected);
  });
});

describe("policy: regras de pasta", () => {
  it("dado a proposta padrão, quando a pasta é de Trabalho, então só conta de trabalho passa", () => {
    // When
    const withWork = checkFolderPolicy(PROPOSED_POLICY, `${HOME}/Documents/work/x`, work, HOME);
    const withPersonal = checkFolderPolicy(PROPOSED_POLICY, `${HOME}/Documents/work/x`, personal, HOME);

    // Then
    expect(withWork.allowed).toBe(true);
    expect(withPersonal.allowed).toBe(false);
    expect(withPersonal.reason).toContain("Não pode");
    expect(withPersonal.matchedGlob).toBe("**/work/**");
  });

  it("dado a proposta padrão, quando a pasta é qualquer outra, então qualquer conta passa", () => {
    // When
    const verdict = checkFolderPolicy(PROPOSED_POLICY, `${HOME}/Projects/hobby`, personal, HOME);

    // Then
    expect(verdict).toMatchObject({ allowed: true, matchedGlob: null });
  });

  it("dado regra por id, quando a conta está na lista, então passa mesmo sendo de outra classe", () => {
    // Given
    const policy: Policy = {
      version: 1,
      defaultAllowed: { classes: ["work", "personal"], ids: [] },
      folderRules: [{ glob: "~/Cliente/**", allowed: { classes: [], ids: ["personal"] } }],
    };

    // When / Then
    expect(checkFolderPolicy(policy, `${HOME}/Cliente/app`, personal, HOME).allowed).toBe(true);
    expect(checkFolderPolicy(policy, `${HOME}/Cliente/app`, work, HOME).allowed).toBe(false);
  });

  it("dado várias regras que casam, quando decide, então vence a primeira", () => {
    // Given
    const policy: Policy = {
      version: 1,
      defaultAllowed: { classes: [], ids: [] },
      folderRules: [
        { glob: "**/work/livre/**", allowed: { classes: ["work", "personal"], ids: [] } },
        { glob: "**/work/**", allowed: { classes: ["work"], ids: [] } },
      ],
    };

    // When / Then
    expect(checkFolderPolicy(policy, `${HOME}/work/livre/x`, personal, HOME).allowed).toBe(true);
    expect(checkFolderPolicy(policy, `${HOME}/work/outro`, personal, HOME).allowed).toBe(false);
  });
});
