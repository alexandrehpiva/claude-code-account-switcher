import { resolve } from "node:path";
import { type Command, Option } from "commander";
import { describeError, errorEnvelope } from "../app/errors.js";
import { AutoConfigStore, defaultAutoConfig } from "../auto/auto-config.js";
import { type EffectiveSlack, effectiveSlack } from "../auto/effective-slack.js";
import { readAutoModes } from "../auto/modes-store.js";
import { withLearnedWeekRatio } from "../auto/unattended-decision.js";
import { UsageHistoryStore } from "../auto/usage-history.js";
import { ErrorCode } from "../core/error-codes.js";
import { type CcaPaths, resolvePaths } from "../core/paths.js";
import {
  type AccountClass,
  type AccountId,
  type AccountRecord,
  type ClockPort,
  systemClock,
} from "../core/types.js";
import { AccountSource } from "../integration/account-source.js";
import { ChoiceService } from "../integration/choice-service.js";
import {
  type AccountView,
  isAnthropicMeasurable,
  SlotRole,
  summarizeSlot,
} from "../integration/slot-model.js";
import { createDefaultMeter } from "../meter/default-meter.js";
import { realProcessRunner } from "../meter/process-runner.js";
import { DEFAULT_TIME_ZONE, formatInstant } from "../meter/time.js";
import type { MeterReading, UsageMeter } from "../meter/usage-meter.js";
import type { ProcessRunner } from "../meter/usage-source.js";
import { URGENCIES, Urgency } from "../policy/choose.js";
import { checkFolderPolicy } from "../policy/policy-engine.js";
import { PolicyStore } from "../policy/policy-store.js";
import { PROPOSED_POLICY } from "../policy/schema.js";
import {
  type Candidate,
  candidatesFromAssistantConfig,
  type DiscoveryEntry,
  DiscoveryStatus,
  discoverAccounts,
  mergeDiscovered,
} from "../registry/discover.js";
import { RESERVATION_HOLDERS, ReservationHolder, ReservationStore } from "../registry/reservations.js";
import type { RegistryFile } from "../registry/schema.js";
import { buildStatusReport, renderStatusHuman } from "../registry/status-report.js";
import { RegistryStore } from "../registry/store.js";
import { UserFacingError } from "../registry/user-error.js";

const DEFAULT_RESERVATION_MINUTES = 30;
const MS_PER_MINUTE = 60_000;
const JSON_INDENT = 2;
const UNEXPECTED_ERROR = "Something unexpected happened. No file was changed beyond what was said above.";

/** Dependencies of the read CLI. The default uses the real system; tests inject temporary folders and fakes. */
export interface RegistryCliContext {
  readonly paths: CcaPaths;
  readonly clock: ClockPort;
  readonly runner: ProcessRunner;
  readonly write: (text: string) => void;
  /** Claude Code binary, used only by `status --live`. */
  readonly claudeCommand: string;
  readonly timeZone: string;
  /** The statusline's `limit-guard` folder; default `<userHome>/.claude/limit-guard`. */
  readonly limitGuardDir?: string;
  /** Exit code of a `--json` failure. Default: `process.exitCode`; tests inject a recorder. */
  readonly setExitCode?: (code: number) => void;
}

export function defaultRegistryContext(): RegistryCliContext {
  return {
    paths: resolvePaths(),
    clock: systemClock,
    runner: realProcessRunner,
    write: (text) => {
      process.stdout.write(`${text}\n`);
    },
    claudeCommand: "claude",
    timeZone: DEFAULT_TIME_ZONE,
  };
}

/** Registry, meter and policy commands: status, discover, accounts, choose, reserve, release, policy. */
export function registerRegistryCommands(
  program: Command,
  context: RegistryCliContext = defaultRegistryContext(),
): void {
  const app = new RegistryApp(context);
  const guarded = (work: () => Promise<void>, json?: boolean): Promise<void> =>
    guard(
      program,
      work,
      json === true ? context.write : null,
      context.setExitCode ??
        ((code) => {
          process.exitCode = code;
        }),
    );

  program
    .command("status")
    .description("Shows the usage and headroom of each registered account.")
    .option("--json", "stable JSON output")
    .option(
      "--live",
      "measure now by running `claude -p /usage` per account (without it, only cache and files are used)",
    )
    .action((options: { json?: boolean; live?: boolean }) =>
      guarded(() => app.status(options.json === true, options.live === true), options.json === true),
    );

  program
    .command("discover")
    .description("Reads the identity of account folders (only the oauthAccount key) and shows what it found.")
    .option("--folder <dir...>", "account folder to examine (can be repeated)")
    .option("--default-slot", "include the default slot account (~/.claude.json)")
    .option("--wa-config <file>", "assistant config file (reads assistant.backends; read-only)")
    .option("--save", "save the accounts found to the registry (accounts.json)")
    .option("--json", "stable JSON output")
    .action((options: DiscoverOptions) => guarded(() => app.discover(options), options.json === true));

  const accounts = program.command("accounts").description("Registry accounts.");
  accounts
    .command("list")
    .description("Lists the registered accounts.")
    .option("--json", "stable JSON output")
    .action((options: { json?: boolean }) =>
      guarded(() => app.listAccounts(options.json === true), options.json === true),
    );

  accounts
    .command("set-class")
    .description("Sets the class of an account (work or personal), which the folder policy uses.")
    .argument("<account>", "account id")
    .argument("<class>", "work or personal")
    .action((accountId: string, accountClass: string) =>
      guarded(() => app.setClass(accountId, accountClass)),
    );

  program
    .command("choose")
    .description("Chooses the account for a working folder and explains the exclusions.")
    .argument("<folder>", "working folder")
    .addOption(
      new Option("--urgency <urgency>", "urgency of the request")
        .choices(URGENCIES)
        .default(Urgency.Background),
    )
    .option("--holder <holder>", "who is asking (a reservation of theirs does not count against them)")
    .option("--live", "measure now before choosing")
    .option("--json", "stable JSON output")
    .action((folder: string, options: ChooseOptions) =>
      guarded(() => app.choose(folder, options), options.json === true),
    );

  program
    .command("reserve")
    .description("Reserves an account for a while, so another process does not take it from you.")
    .argument("<account>", "account id")
    .addOption(
      new Option("--holder <holder>", "who is reserving")
        .choices(RESERVATION_HOLDERS)
        .default(ReservationHolder.User),
    )
    .option("--reason <reason>", "reason for the reservation", "")
    .option("--minutes <n>", "duration in minutes", String(DEFAULT_RESERVATION_MINUTES))
    .action((accountId: string, options: ReserveOptions) => guarded(() => app.reserve(accountId, options)));

  program
    .command("release")
    .description("Releases the reservation of an account.")
    .argument("<account>", "account id")
    .addOption(
      new Option("--holder <holder>", "only release if the reservation belongs to this holder").choices(
        RESERVATION_HOLDERS,
      ),
    )
    .action((accountId: string, options: { holder?: string }) =>
      guarded(() => app.release(accountId, options.holder)),
    );

  const policy = program
    .command("policy")
    .description("Folder policy: which accounts may use which folders.");
  policy
    .command("show")
    .description("Shows the policy in effect.")
    .option("--json", "stable JSON output")
    .action((options: { json?: boolean }) =>
      guarded(() => app.showPolicy(options.json === true), options.json === true),
    );
  policy
    .command("init")
    .description("Writes policy.json with the default proposal (refuses to overwrite without --force).")
    .option("--force", "overwrite an existing policy.json")
    .action((options: { force?: boolean }) => guarded(() => app.initPolicy(options.force === true)));
  policy
    .command("check")
    .description("Tells whether an account may be used in a folder.")
    .argument("<folder>", "working folder")
    .argument("<account>", "account id")
    .option("--json", "stable JSON output")
    .action((folder: string, accountId: string, options: { json?: boolean }) =>
      guarded(() => app.checkPolicy(folder, accountId, options.json === true), options.json === true),
    );
}

interface DiscoverOptions {
  folder?: string[];
  defaultSlot?: boolean;
  waConfig?: string;
  save?: boolean;
  json?: boolean;
}
interface ChooseOptions {
  urgency: Urgency;
  holder?: string;
  live?: boolean;
  json?: boolean;
}
interface ReserveOptions {
  holder: string;
  reason: string;
  minutes: string;
}

/** User-facing errors become a short message and exit code 1; any other error never leaks internal text. */
async function guard(
  program: Command,
  work: () => Promise<void>,
  jsonWrite: ((text: string) => void) | null,
  setExitCode: (code: number) => void,
): Promise<void> {
  try {
    await work();
  } catch (error) {
    if (jsonWrite !== null) {
      // `--json`: the error envelope on stdout (docs/APP-PROTOCOL.md), the same exit code.
      jsonWrite(JSON.stringify(errorEnvelope(describeError(error))));
      setExitCode(1);
      return;
    }
    program.error(error instanceof UserFacingError ? error.message : UNEXPECTED_ERROR, { exitCode: 1 });
  }
}

class RegistryApp {
  private readonly registry: RegistryStore;
  private readonly reservations: ReservationStore;
  private readonly policies: PolicyStore;
  private readonly source: AccountSource;

  constructor(private readonly context: RegistryCliContext) {
    this.registry = new RegistryStore(context.paths.registryFile);
    this.source = new AccountSource(context.paths);
    this.reservations = new ReservationStore(context.paths.reservationsFile, context.clock);
    this.policies = new PolicyStore(context.paths.policyFile);
  }

  async status(json: boolean, live: boolean): Promise<void> {
    const { clock } = this.context;
    const { registry: file, state, views, liveHashes } = await this.source.load();
    // An account from an old registry (no folder, slot taken by another) is not measured: `claude` would measure the slot's account.
    const measurable = views.filter(isAnthropicMeasurable).map((view) => view.account);
    const readings = await this.meter(views).measure(measurable, { live, fresh: live, identity: liveHashes });
    const report = buildStatusReport({
      accounts: views.map((view) => view.account),
      readings,
      reservations: await this.reservations.list(),
      now: clock.now(),
      live,
      views,
      slot: summarizeSlot(views, file.accounts, state),
      excludedAccounts: (await readAutoModes(this.context.paths)).modes.excludedAccounts,
      effectiveSlack: await this.effectiveSlacks(readings),
    });
    this.context.write(json ? toJson(report) : renderStatusHuman(report, this.context.timeZone));
  }

  /**
   * The effective headroom of each measured account, with the same parameters the automatic swap ranks by (the
   * `auto.json` settings and each account's own learned week cost). A missing or unreadable file reads as the
   * defaults, and an unreadable history as empty: the status never fails because of them.
   */
  private async effectiveSlacks(
    readings: readonly MeterReading[],
  ): Promise<ReadonlyMap<string, EffectiveSlack | null>> {
    const { paths, clock } = this.context;
    const config = await new AutoConfigStore(paths.autoConfigFile).load().catch(() => null);
    const base = config ?? defaultAutoConfig();
    const history = await new UsageHistoryStore(paths.usageHistoryFile).load().catch(() => new Map());
    const slacks = new Map<string, EffectiveSlack | null>();
    for (const reading of readings) {
      if (!reading.measured) continue;
      const params = withLearnedWeekRatio(base, history.get(reading.accountId) ?? []);
      slacks.set(reading.accountId, effectiveSlack(reading.sample, clock.now(), params));
    }
    return slacks;
  }

  async discover(options: DiscoverOptions): Promise<void> {
    const candidates = await this.candidatesFrom(options);
    const entries = await discoverAccounts(candidates, { userHome: this.context.paths.userHome });
    const snapshot = await this.source.load();
    const coveredBy = (entry: DiscoveryEntry): AccountId | null => {
      // Default slot whose account is already the vault's active one under another id: neither creates nor updates "default" (dynamic slot).
      const active = snapshot.registry.accounts.find(
        (account) => account.id === snapshot.state.activeAccountId,
      );
      const found = entry.account;
      return entry.candidate.configDir === null &&
        active !== undefined &&
        found?.accountHash !== null &&
        found?.accountHash === active.accountHash &&
        found.id !== active.id
        ? active.id
        : null;
    };
    let saved: RegistryFile | null = null;
    let added: readonly string[] = [];
    let updated: readonly string[] = [];
    if (options.save === true) {
      const current = await this.registry.load();
      const merged = mergeDiscovered(
        current.accounts,
        entries.filter((entry) => coveredBy(entry) === null),
      );
      added = merged.added;
      updated = merged.updated;
      if (merged.added.length > 0 || merged.updated.length > 0)
        saved = await this.registry.save(merged.accounts);
    }
    if (options.json === true) {
      this.context.write(
        toJson({
          version: 1,
          saved: saved !== null,
          added,
          updated,
          entries: entries.map((entry) => ({
            folder: entry.candidate.configDir,
            status: entry.status,
            account: entry.account ?? null,
          })),
        }),
      );
      return;
    }
    const covered = entries.flatMap((entry) => {
      const id = coveredBy(entry);
      return id === null ? [] : [id];
    });
    const notes = covered.map(
      (id) =>
        `The default slot currently holds account ${id}, which is already registered; the slot does not become a separate account.`,
    );
    this.context.write(
      [renderDiscovery(entries, options.save === true, added, updated), ...notes].join("\n"),
    );
  }

  async listAccounts(json: boolean): Promise<void> {
    const { registry: file, views } = await this.source.load();
    const accounts = views.map((view) => view.account);
    if (json) {
      this.context.write(toJson({ version: 1, accounts, duplicateGroups: file.duplicateGroups ?? [] }));
      return;
    }
    if (file.accounts.length === 0) {
      this.context.write("No accounts registered yet. Run `cca discover --save` to register your accounts.");
      return;
    }
    const lines = views.map(({ account, role, inSlot }) => {
      const where =
        role === SlotRole.Parked
          ? "parked in the vault"
          : inSlot
            ? "active in the default slot"
            : (account.configDir ?? "default slot");
      const parts = [
        account.id,
        account.orgName,
        account.class,
        account.emailMasked,
        where,
        account.accountHash === null ? "not logged in" : `real account ${account.accountHash}`,
      ].filter((part): part is string => part !== null);
      return parts.join(" · ");
    });
    for (const group of file.duplicateGroups ?? []) {
      lines.push(
        "",
        `Warning: ${group.accountIds.join(", ")} are the same real account (${group.accountHash}).`,
      );
    }
    this.context.write(lines.join("\n"));
  }

  async choose(folder: string, options: ChooseOptions): Promise<void> {
    const service = new ChoiceService({
      paths: this.context.paths,
      clock: this.context.clock,
      source: this.source,
      meter: this.meter(),
      timeZone: this.context.timeZone,
    });
    const { choice, policyIsProposal: isProposal } = await service.choose({
      folder,
      urgency: options.urgency,
      ...(options.holder ? { holder: options.holder } : {}),
      live: options.live === true,
    });
    if (options.json === true) {
      this.context.write(toJson({ version: 1, policyIsProposal: isProposal, ...choice }));
      return;
    }
    const lines: string[] = [
      choice.accountId === null
        ? "No account fits this folder right now."
        : `Chosen account: ${choice.accountId}.`,
    ];
    for (const [index, entry] of choice.ranking.entries()) {
      lines.push(`${index + 1}. ${entry.accountId}: ${entry.notes.join(" ")}`);
    }
    for (const entry of choice.excluded) lines.push(`Excluded: ${entry.accountId}. ${entry.reason}`);
    if (isProposal)
      lines.push(
        "Note: the proposed policy still applies; you have not confirmed one (policy.json does not exist).",
      );
    this.context.write(lines.join("\n"));
  }

  async setClass(accountId: AccountId, accountClass: string): Promise<void> {
    if (accountClass !== "work" && accountClass !== "personal") {
      throw new UserFacingError('The class must be "work" or "personal".', ErrorCode.InvalidValue);
    }
    const next: AccountClass = accountClass;
    const current = await this.registry.load();
    const found = current.accounts.find((account) => account.id === accountId);
    if (found === undefined) {
      throw new UserFacingError(
        `Unknown account "${accountId}". See the accounts with \`cca accounts list\`.`,
        ErrorCode.UnknownAccount,
      );
    }
    if (found.class === next) {
      this.context.write(`Account ${accountId} is already class ${next}; nothing changed.`);
      return;
    }
    // Saves the records as they are in the file (without the derived `vaulted`): only the class changes.
    await this.registry.save(
      current.accounts.map((account) => (account.id === accountId ? { ...account, class: next } : account)),
    );
    this.context.write(`Account ${accountId} is now class ${next}.`);
  }

  async initPolicy(force: boolean): Promise<void> {
    const written = await this.policies.init(PROPOSED_POLICY, force);
    if (!written) {
      throw new UserFacingError(
        "policy.json already exists; I did not overwrite it. Use `cca policy init --force` to replace it with the default proposal.",
        ErrorCode.AlreadyExists,
      );
    }
    this.context.write(
      `Policy written to ${this.context.paths.policyFile} (default proposal: work folders only accept work accounts). Edit the file to adjust it.`,
    );
  }

  async reserve(accountId: AccountId, options: ReserveOptions): Promise<void> {
    await this.requireAccount(accountId);
    const minutes = Number(options.minutes);
    if (!Number.isInteger(minutes) || minutes <= 0) {
      throw new UserFacingError("The duration must be a whole number of minutes greater than zero.");
    }
    const reservation = await this.reservations.reserve({
      accountId,
      holder: options.holder,
      reason: options.reason,
      ttlMs: minutes * MS_PER_MINUTE,
    });
    this.context.write(
      `Account ${accountId} reserved by ${reservation.holder} until ${formatInstant(reservation.expiresAt, this.context.timeZone)}.`,
    );
  }

  async release(accountId: AccountId, holder: string | undefined): Promise<void> {
    const released = await this.reservations.release(accountId, holder);
    this.context.write(
      released
        ? `Reservation of account ${accountId} released.`
        : `Account ${accountId} had no active reservation.`,
    );
  }

  async showPolicy(json: boolean): Promise<void> {
    const { policy, isProposal } = await this.policies.load();
    if (json) {
      this.context.write(toJson({ ...policy, isProposal }));
      return;
    }
    const lines = [
      isProposal
        ? "PROPOSED policy (you have not confirmed it yet; policy.json does not exist):"
        : "Policy in effect (policy.json):",
    ];
    for (const rule of policy.folderRules) {
      lines.push(`- ${rule.glob}: ${describeAllowed(rule.allowed)}${rule.note ? ` (${rule.note})` : ""}`);
    }
    lines.push(`- other folders: ${describeAllowed(policy.defaultAllowed)}`);
    this.context.write(lines.join("\n"));
  }

  async checkPolicy(folder: string, accountId: AccountId, json: boolean): Promise<void> {
    const account = await this.requireAccount(accountId);
    const { policy } = await this.policies.load();
    const verdict = checkFolderPolicy(policy, folder, account, this.context.paths.userHome);
    this.context.write(
      json ? toJson({ version: 1, folder: resolve(folder), accountId, ...verdict }) : verdict.reason,
    );
  }

  private meter(views?: readonly AccountView[]): UsageMeter {
    const { paths, clock, runner } = this.context;
    // `claude -p /usage` for an account parked in the vault would measure the default slot (another account): it only applies if the account opens now.
    const blocked = new Set(views?.filter((view) => !view.runnableNow).map((view) => view.account.id));
    return createDefaultMeter({
      paths,
      clock,
      runner,
      claudeCommand: this.context.claudeCommand,
      timeZone: this.context.timeZone,
      ...(this.context.limitGuardDir === undefined ? {} : { limitGuardDir: this.context.limitGuardDir }),
      commandApplies: (account) => !blocked.has(account.id),
    });
  }

  private async candidatesFrom(options: DiscoverOptions): Promise<Candidate[]> {
    const candidates: Candidate[] = [];
    if (options.defaultSlot === true) candidates.push({ configDir: null });
    for (const folder of options.folder ?? []) candidates.push({ configDir: resolve(folder) });
    if (options.waConfig !== undefined) {
      candidates.push(...(await candidatesFromAssistantConfig(resolve(options.waConfig))));
    }
    return candidates.length > 0 ? dedupeByFolder(candidates) : [{ configDir: null }];
  }

  private async requireAccount(accountId: AccountId): Promise<AccountRecord> {
    const file = await this.registry.load();
    const account = file.accounts.find((candidate) => candidate.id === accountId);
    if (account === undefined) {
      throw new UserFacingError(
        `Unknown account "${accountId}". See the accounts with \`cca accounts list\`.`,
        ErrorCode.UnknownAccount,
      );
    }
    return account;
  }
}

function dedupeByFolder(candidates: readonly Candidate[]): Candidate[] {
  const seen = new Set<string | null>();
  return candidates.filter((candidate) => {
    const key = candidate.configDir === null ? null : resolve(candidate.configDir);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function renderDiscovery(
  entries: readonly DiscoveryEntry[],
  saveRequested: boolean,
  added: readonly string[],
  updated: readonly string[],
): string {
  const lines: string[] = [];
  for (const entry of entries) {
    const where = entry.candidate.configDir ?? "default slot";
    if (entry.account) {
      const account = entry.account;
      const parts = [
        account.orgName,
        account.class,
        account.emailMasked,
        `real account ${account.accountHash}`,
      ]
        .filter((part): part is string => part !== null)
        .join(" · ");
      lines.push(`${account.id} (${where}): ${parts}`);
    } else if (entry.status === DiscoveryStatus.NoLogin) {
      lines.push(`${where}: not logged in (nothing registered).`);
    } else {
      lines.push(`${where}: could not read this folder's .claude.json (nothing registered).`);
    }
  }
  const real = new Set(
    entries.flatMap((entry) => (entry.account?.accountHash ? [entry.account.accountHash] : [])),
  );
  const withLogin = entries.filter((entry) => entry.account).length;
  if (withLogin > real.size)
    lines.push("", "Warning: some folders hold the same real account; they will be treated as one.");
  if (saveRequested) {
    lines.push("", `Registry: ${added.length} new, ${updated.length} updated.`);
  } else if (withLogin > 0) {
    lines.push("", "Nothing was saved. Run again with --save to register.");
  }
  return lines.join("\n");
}

function describeAllowed(allowed: { classes: readonly string[]; ids: readonly string[] }): string {
  const parts: string[] = [];
  if (allowed.classes.length > 0) parts.push(`classes ${allowed.classes.join(", ")}`);
  if (allowed.ids.length > 0) parts.push(`accounts ${allowed.ids.join(", ")}`);
  return parts.length > 0 ? `accepts ${parts.join(" and ")}` : "accepts no account";
}

function toJson(value: unknown): string {
  return JSON.stringify(value, null, JSON_INDENT);
}
