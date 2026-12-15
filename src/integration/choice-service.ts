import { resolve } from "node:path";
import { readAutoModes } from "../auto/modes-store.js";
import type { CcaPaths } from "../core/paths.js";
import type { AccountId, AccountRecord, Choice, ClockPort } from "../core/types.js";
import type { LaunchUrgency } from "../launcher/constants.js";
import { LauncherError } from "../launcher/errors.js";
import type { AccountChooser, AccountDirectory } from "../launcher/ports.js";
import type { UsageMeter } from "../meter/usage-meter.js";
import { chooseAccount, type Urgency } from "../policy/choose.js";
import { PolicyStore } from "../policy/policy-store.js";
import { ReservationHolder, ReservationStore } from "../registry/reservations.js";
import type { AccountSource } from "./account-source.js";

export interface ChoiceServiceDeps {
  readonly paths: CcaPaths;
  readonly clock: ClockPort;
  readonly source: AccountSource;
  readonly meter: UsageMeter;
  readonly timeZone: string;
}

export interface ChoiceRequest {
  readonly folder: string;
  readonly urgency: Urgency;
  readonly holder?: string;
  /** Measure now (runs `claude -p /usage` per account). Without it, only the cache and files are used. */
  readonly live: boolean;
}

export interface ChoiceOutcome {
  readonly choice: Choice;
  /** true = there is no policy.json; the default proposal applies. */
  readonly policyIsProposal: boolean;
}

/**
 * Account choice with everything wired together: registry + vault state (who is in the slot), cached meter,
 * folder policy and reservations. It only considers accounts that can be opened right now without swapping the
 * slot; the ones that depend on a swap leave the queue with the reason (and the `cca swap` command that fixes it).
 */
export class ChoiceService {
  private readonly policies: PolicyStore;
  private readonly reservations: ReservationStore;

  constructor(private readonly deps: ChoiceServiceDeps) {
    this.policies = new PolicyStore(deps.paths.policyFile);
    this.reservations = new ReservationStore(deps.paths.reservationsFile, deps.clock);
  }

  async choose(request: ChoiceRequest): Promise<ChoiceOutcome> {
    const { views, liveHashes } = await this.deps.source.load();
    const runnable = views.filter((view) => view.runnableNow).map((view) => view.account);
    const notRunnable = views.filter((view) => !view.runnableNow);
    const { policy, isProposal } = await this.policies.load();
    const readings = await this.deps.meter.measure(runnable, { live: request.live, identity: liveHashes });
    const base = chooseAccount({
      folder: resolve(request.folder),
      urgency: request.urgency,
      ...(request.holder ? { holder: request.holder } : {}),
      accounts: runnable,
      usage: new Map(readings.map((reading) => [reading.accountId, reading.sample])),
      policy,
      reservations: await this.reservations.list(),
      now: this.deps.clock.now(),
      userHome: this.deps.paths.userHome,
      timeZone: this.deps.timeZone,
      excludedAccounts: (await readAutoModes(this.deps.paths)).modes.excludedAccounts,
    });
    const excluded = [
      ...base.excluded,
      ...notRunnable.map((view) => ({
        accountId: view.account.id,
        reason: view.blockedReason ?? "Cannot be opened right now.",
      })),
    ];
    return { choice: { ...base, excluded }, policyIsProposal: isProposal };
  }
}

/** Launcher chooser (`cca run --auto`): uses the `ChoiceService`. */
export class RegistryAccountChooser implements AccountChooser {
  constructor(
    private readonly service: ChoiceService,
    /** `cca run --auto` measures live (with the cache TTL) so it does not decide blindly. */
    private readonly live: boolean,
  ) {}

  async choose(folder: string, urgency: LaunchUrgency): Promise<Choice> {
    const outcome = await this.service.choose({
      folder,
      urgency,
      holder: ReservationHolder.Launcher,
      live: this.live,
    });
    return outcome.choice;
  }
}

/**
 * Launcher account directory: reads the registry with `vaulted` derived from the vault and refuses an account that
 * cannot be opened right now (stored in the vault, or with no folder while the slot is occupied by another one),
 * with the swap instruction. It replaces the provisional `FileAccountDirectory` reading as the default wiring; the
 * old class is still exported.
 */
export class IntegratedAccountDirectory implements AccountDirectory {
  constructor(private readonly source: AccountSource) {}

  async get(id: AccountId): Promise<AccountRecord | undefined> {
    const { views } = await this.source.load();
    const view = views.find((candidate) => candidate.account.id === id);
    if (view === undefined) return undefined;
    if (!view.runnableNow) {
      throw new LauncherError(`Account "${id}": ${view.blockedReason ?? "cannot be opened right now."}`);
    }
    return view.account;
  }
}
