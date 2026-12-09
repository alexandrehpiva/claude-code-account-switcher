import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CcaPaths } from "../src/core/paths.js";
import { resolvePaths } from "../src/core/paths.js";
import type { AccountRecord, ClockPort } from "../src/core/types.js";

/** FICTIONAL values planted in the fixtures to prove that none of them leaks into output or files. */
export const PLANTED = {
  uuidA: "11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  uuidB: "22222222-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  uuidC: "33333333-cccc-4ccc-8ccc-cccccccccccc",
  emailA: "alpha.user@fictional-team.example",
  emailB: "bravo.user@fictional-team.example",
  emailC: "charlie.private@fictional-home.example",
  accessToken: "sk-ant-oat01-FICTIONAL-ACCESS-TOKEN-0000",
  refreshToken: "sk-ant-ort01-FICTIONAL-REFRESH-TOKEN-0000",
} as const;

export const PLANTED_VALUES: readonly string[] = Object.values(PLANTED);

export class FakeClock implements ClockPort {
  constructor(private current: Date) {}
  now(): Date {
    return new Date(this.current);
  }
  advance(ms: number): void {
    this.current = new Date(this.current.getTime() + ms);
  }
}

/** Fixed reference instant used by the tests (2026-12-07 15:00 UTC). */
export const NOW = new Date("2026-12-07T15:00:00.000Z");

export interface Sandbox {
  readonly root: string;
  readonly home: string;
  readonly userHome: string;
  readonly paths: CcaPaths;
  folder(name: string): string;
  cleanup(): Promise<void>;
}

/** A temporary folder owned by the test: never touches the user's real state. */
export async function makeSandbox(): Promise<Sandbox> {
  const root = await mkdtemp(join(tmpdir(), "cca-test-"));
  const home = join(root, "cca-home");
  const userHome = join(root, "user-home");
  await mkdir(userHome, { recursive: true });
  return {
    root,
    home,
    userHome,
    paths: resolvePaths({ CCA_HOME: home, CCA_USER_HOME: userHome, CCA_KEYCHAIN_BACKEND: "file" }),
    folder: (name) => join(root, name),
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

export interface FakeOauth {
  readonly uuid: string;
  readonly email: string;
  readonly orgName: string;
  readonly orgType: string;
  readonly extraUsage?: boolean;
}

/** Writes a fictional `.claude.json` with `oauthAccount`, plus extra keys and tokens that must NOT be read or copied. */
export async function writeClaudeJson(dir: string, oauth: FakeOauth | null): Promise<void> {
  await mkdir(dir, { recursive: true });
  const document: Record<string, unknown> = {
    numStartups: 7,
    cachedFeatureFlags: { fake: true },
    claudeAiOauth: { accessToken: PLANTED.accessToken, refreshToken: PLANTED.refreshToken },
  };
  if (oauth) {
    document.oauthAccount = {
      accountUuid: oauth.uuid,
      emailAddress: oauth.email,
      organizationUuid: "99999999-oooo-4ooo-8ooo-oooooooooooo",
      organizationName: oauth.orgName,
      organizationType: oauth.orgType,
      hasExtraUsageEnabled: oauth.extraUsage ?? false,
      displayName: "Fictional Person",
    };
  }
  await writeFile(join(dir, ".claude.json"), JSON.stringify(document), "utf8");
}

export const OAUTH_A: FakeOauth = {
  uuid: PLANTED.uuidA,
  email: PLANTED.emailA,
  orgName: "Fictional Team",
  orgType: "claude_team",
  extraUsage: true,
};
export const OAUTH_B: FakeOauth = {
  uuid: PLANTED.uuidB,
  email: PLANTED.emailB,
  orgName: "Fictional Team",
  orgType: "claude_team",
};
export const OAUTH_C: FakeOauth = {
  uuid: PLANTED.uuidC,
  email: PLANTED.emailC,
  orgName: "Fictional Home",
  orgType: "claude_pro",
};

export function makeAccount(overrides: Partial<AccountRecord> & Pick<AccountRecord, "id">): AccountRecord {
  return {
    label: overrides.id,
    configDir: `/fake/${overrides.id}`,
    accountHash: null,
    orgName: null,
    orgType: null,
    plan: null,
    emailMasked: null,
    hasExtraUsage: null,
    class: "work",
    vaulted: false,
    ...overrides,
  };
}
