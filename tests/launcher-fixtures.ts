import type { AccountId, AccountRecord, Choice } from "../src/core/types.js";
import type {
  AccountChooser,
  AccountDirectory,
  LaunchUrgency,
  ProcessRequest,
  ProcessRunner,
} from "../src/launcher/index.js";

/** Fictional value planted to prove that nothing leaks into output, the child environment or files. */
export const FAKE_OAUTH_TOKEN = "sk-ant-oat01-FICTIONAL-not-a-real-secret";
export const FAKE_EMAIL = "fictional.person@example.invalid";

export const USER_HOME = "/fake-home";

export function makeAccount(overrides: Partial<AccountRecord> & { id: AccountId }): AccountRecord {
  return {
    label: overrides.id,
    configDir: `${USER_HOME}/.claude-accounts/claude-${overrides.id}`,
    accountHash: "abc123",
    orgName: "Fictional Org",
    orgType: "team",
    plan: "team",
    emailMasked: "p***@example.invalid",
    hasExtraUsage: false,
    class: "work",
    vaulted: false,
    ...overrides,
  };
}

export const ACCOUNT_B = makeAccount({ id: "work-b", label: "Work B" });
export const ACCOUNT_DEFAULT_SLOT = makeAccount({
  id: "default-slot",
  label: "Default slot",
  configDir: null,
});

export class MapDirectory implements AccountDirectory {
  private readonly accounts: Map<AccountId, AccountRecord>;
  constructor(accounts: readonly AccountRecord[]) {
    this.accounts = new Map(accounts.map((account) => [account.id, account]));
  }
  async get(id: AccountId): Promise<AccountRecord | undefined> {
    return this.accounts.get(id);
  }
}

export class FakeRunner implements ProcessRunner {
  readonly requests: ProcessRequest[] = [];
  constructor(private readonly exitCode = 0) {}
  async run(request: ProcessRequest): Promise<number> {
    this.requests.push(request);
    return this.exitCode;
  }
}

export class FakeChooser implements AccountChooser {
  readonly calls: { folder: string; urgency: LaunchUrgency }[] = [];
  constructor(private readonly choice: Choice) {}
  async choose(folder: string, urgency: LaunchUrgency): Promise<Choice> {
    this.calls.push({ folder, urgency });
    return this.choice;
  }
}

export function choiceOf(accountId: AccountId | null, excluded: Choice["excluded"] = []): Choice {
  return { accountId, ranking: [], excluded };
}
