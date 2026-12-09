import { describe, expect, it } from "vitest";
import { matchesPathGlob } from "../src/policy/glob.js";
import { checkFolderPolicy } from "../src/policy/policy-engine.js";
import { type Policy, PROPOSED_POLICY } from "../src/policy/schema.js";
import { makeAccount } from "./registry-support.js";

const HOME = "/home/user";
const work = makeAccount({ id: "work-a", class: "work" });
const personal = makeAccount({ id: "personal", class: "personal" });

describe("policy: folder glob", () => {
  it.each([
    ["**/work/**", "/home/user/work", true],
    ["**/work/**", "/home/user/work/project/src", true],
    ["**/work/**", "/home/user/Work/project", true],
    ["**/work/**", "/home/user/personal/project", false],
    ["**/*acme*/**", "/home/user/Projects/acme-api/src", true],
    ["/a/*/c", "/a/b/c", true],
    ["/a/*/c", "/a/b/d/c", false],
    ["/a/?/c", "/a/bb/c", false],
  ])("given the glob %s, when it matches %s, then %s", (glob, path, expected) => {
    expect(matchesPathGlob(glob, path)).toBe(expected);
  });
});

describe("policy: folder rules", () => {
  it("given the default proposal, when the folder is a work folder, then only a work account passes", () => {
    // When
    const withWork = checkFolderPolicy(PROPOSED_POLICY, `${HOME}/Documents/work/x`, work, HOME);
    const withPersonal = checkFolderPolicy(PROPOSED_POLICY, `${HOME}/Documents/work/x`, personal, HOME);

    // Then
    expect(withWork.allowed).toBe(true);
    expect(withPersonal.allowed).toBe(false);
    expect(withPersonal.reason).toContain("Not allowed");
    expect(withPersonal.matchedGlob).toBe("**/work/**");
  });

  it("given the default proposal, when the folder is any other, then any account passes", () => {
    // When
    const verdict = checkFolderPolicy(PROPOSED_POLICY, `${HOME}/Projects/hobby`, personal, HOME);

    // Then
    expect(verdict).toMatchObject({ allowed: true, matchedGlob: null });
  });

  it("given a rule by id, when the account is in the list, then it passes even though it is of another class", () => {
    // Given
    const policy: Policy = {
      version: 1,
      defaultAllowed: { classes: ["work", "personal"], ids: [] },
      folderRules: [{ glob: "~/Client/**", allowed: { classes: [], ids: ["personal"] } }],
    };

    // When / Then
    expect(checkFolderPolicy(policy, `${HOME}/Client/app`, personal, HOME).allowed).toBe(true);
    expect(checkFolderPolicy(policy, `${HOME}/Client/app`, work, HOME).allowed).toBe(false);
  });

  it("given several matching rules, when it decides, then the first one wins", () => {
    // Given
    const policy: Policy = {
      version: 1,
      defaultAllowed: { classes: [], ids: [] },
      folderRules: [
        { glob: "**/work/free/**", allowed: { classes: ["work", "personal"], ids: [] } },
        { glob: "**/work/**", allowed: { classes: ["work"], ids: [] } },
      ],
    };

    // When / Then
    expect(checkFolderPolicy(policy, `${HOME}/work/free/x`, personal, HOME).allowed).toBe(true);
    expect(checkFolderPolicy(policy, `${HOME}/work/other`, personal, HOME).allowed).toBe(false);
  });
});
