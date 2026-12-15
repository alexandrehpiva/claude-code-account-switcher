import { updateAutoModes } from "../auto/modes-store.js";
import type { SwapRuntime } from "../cli/swap-commands.js";
import { ErrorCode } from "../core/error-codes.js";
import type { AccountClass, AccountRecord } from "../core/types.js";
import { type OauthIdentity, parseOauthIdentity, recordFromIdentity } from "../registry/discover.js";
import { RegistryStore } from "../registry/store.js";
import { looksLikeClaudeCredential } from "../swap/envelope.js";
import { SwapRefusedError } from "../swap/errors.js";
import { accountHashOf } from "../swap/identity.js";
import { MeasurementLogin } from "../swap/measurement-login.js";
import { sweepStaleLogins } from "../swap/stale-logins.js";
import { assertValidAccountId } from "../swap/vault.js";
import { emailProblem, VaultLogin } from "../swap/vault-login.js";
import { recordAppAction } from "./audit.js";
import { plainText } from "./channel.js";
import { ConfirmAction, type ConfirmationRecord } from "./confirmation.js";
import { AppError, describeError } from "./errors.js";
import { AppLoginRunner, type LoginSpawner } from "./login-driver.js";
import { OUTPUT_VERSION } from "./protocol.js";
import type { AppSession } from "./session.js";

const MAX_LABEL_LENGTH = 80;
const MS_PER_MINUTE = 60_000;
/** How long one browser sign-in may take before it is stopped. */
export const DEFAULT_LOGIN_TIMEOUT_MS = 10 * MS_PER_MINUTE;
/** The measurement login of account `<id>` is registered as `<id>-measure`. */
export const MEASUREMENT_SUFFIX = "-measure";

export const companionIdOf = (id: string): string => `${id}${MEASUREMENT_SUFFIX}`;

export interface AccountAppDeps {
  readonly runtime: SwapRuntime;
  readonly baseEnv: Readonly<Record<string, string | undefined>>;
  readonly claudeCommand: string | undefined;
  readonly spawner: LoginSpawner;
  readonly loginTimeoutMs: number;
  readonly loginPollMs: number | undefined;
  /** Aborted when `cca` is told to stop: the login in progress is stopped and its folders deleted. */
  readonly abort?: AbortSignal;
}

function checkId(id: string): void {
  try {
    assertValidAccountId(id);
  } catch (error) {
    if (error instanceof SwapRefusedError) throw new AppError(ErrorCode.InvalidValue, error.message);
    throw error;
  }
}

function checkLabel(label: string): string {
  const clean = plainText(label, MAX_LABEL_LENGTH);
  if (clean === "") throw new AppError(ErrorCode.InvalidValue, "The name cannot be empty.");
  return clean;
}

function checkClass(value: string): AccountClass {
  if (value !== "work" && value !== "personal") {
    throw new AppError(ErrorCode.InvalidValue, 'The class must be "work" or "personal".');
  }
  return value;
}

/** A refusal of the login step without a code of its own is a failed login. */
function asLoginFailure(error: unknown): unknown {
  return error instanceof SwapRefusedError && error.code === null
    ? new AppError(ErrorCode.LoginFailed, error.message)
    : error;
}

export interface AddInput {
  readonly id: string;
  readonly accountClass: string | undefined;
  readonly label: string | undefined;
  readonly replace: boolean;
  readonly email: string | undefined;
  readonly sso: boolean;
}

export interface AddPayload {
  readonly version: typeof OUTPUT_VERSION;
  readonly id: string;
  readonly label: string;
  readonly class: AccountClass;
  readonly accountHash: string;
  readonly measurementId: string;
  readonly replaced: boolean;
  readonly [key: string]: unknown;
}

/**
 * `cca account add <id> --class <c> --label <n> --events jsonl [--replace]`.
 *
 * The person signs in twice, in the browser: once for the login that goes into the vault and once for the login
 * `cca` uses to measure the account's usage while the first one is parked. Nothing is stored until both are done
 * and both are the same real account, so a cancelled, failed or mismatched sign-in leaves nothing behind. The
 * app never sends or sees a password, and the code a sign-in page may show is forwarded to the login process and
 * to nobody else. [not verified live: how `claude auth login` behaves without a terminal; see login-driver.ts]
 */
export async function runAccountAdd(
  deps: AccountAppDeps,
  app: AppSession,
  input: AddInput,
): Promise<AddPayload> {
  if (!app.appMode) {
    throw new AppError(
      ErrorCode.InvalidInput,
      "cca account add needs --events jsonl (the sign-in and the confirmation go through the app). In a terminal use cca vault login.",
    );
  }
  checkId(input.id);
  if (!input.replace && (input.accountClass === undefined || input.label === undefined)) {
    throw new AppError(ErrorCode.InvalidInput, "--class and --label are required for a new account.");
  }
  if (input.email !== undefined) {
    const problem = emailProblem(input.email);
    if (problem !== null) throw new AppError(ErrorCode.InvalidValue, `--email: ${problem}.`);
  }
  const requestedClass = input.accountClass === undefined ? undefined : checkClass(input.accountClass);
  const requestedLabel = input.label === undefined ? undefined : checkLabel(input.label);
  const { paths, swapper, keychain, keychainAccount } = deps.runtime.context();
  const vault = swapper.vault;
  const store = new RegistryStore(paths.registryFile);
  const state = await vault.loadState();
  const registry = await store.load();
  const existing = registry.accounts.find((account) => account.id === input.id);
  const known = existing !== undefined || state.accounts[input.id] !== undefined;
  if (!input.replace && known) {
    throw new AppError(
      ErrorCode.AccountExists,
      `Account ${input.id} already exists. To sign in again, use --replace.`,
    );
  }
  if (input.replace && !known) {
    throw new AppError(ErrorCode.UnknownAccount, `Unknown account "${input.id}".`);
  }
  const ownsFolder = new MeasurementLogin({
    paths,
    keychain,
    keychainAccount,
    baseEnv: deps.baseEnv,
    runner: { run: () => Promise.resolve(1) },
  });
  const companionId = companionIdOf(input.id);
  const taken = registry.accounts.find((account) => account.id === companionId);
  const takenByOther =
    (taken !== undefined && !(taken.configDir !== null && ownsFolder.isOwned(taken.configDir))) ||
    state.accounts[companionId] !== undefined;
  if (takenByOther) {
    throw new AppError(
      ErrorCode.IdConflict,
      `The name "${companionId}" is already used by another account, and cca needs it for the measurement login of "${input.id}". Pick another id, or rename or remove that account first.`,
    );
  }
  const label = requestedLabel ?? existing?.label ?? input.id;

  // What an earlier login that was cut short (a killed cca) may have left behind.
  await sweepStaleLogins({
    paths,
    keychain,
    keychainAccount,
    registeredFolders: registry.accounts.flatMap((account) =>
      account.configDir === null ? [] : [account.configDir],
    ),
    now: deps.runtime.app.clock.now(),
  }).catch(() => 0);

  const confirmation = await app.confirm({
    action: input.replace ? ConfirmAction.AccountReplace : ConfirmAction.AccountAdd,
    summary: input.replace
      ? `Sign in again to the account "${label}" (${input.id}): you will sign in twice in the browser, and the stored login is replaced.`
      : `Add the account "${label}" (${input.id}): you will sign in twice in the browser, once to store it and once to measure its usage.`,
  });

  const stopped = (): void => {
    if (deps.abort?.aborted === true) {
      throw new AppError(ErrorCode.LoginCancelled, "The sign-in was cancelled. Nothing was stored.");
    }
  };
  stopped();
  app.emit("started", {
    id: input.id,
    label,
    class: requestedClass ?? existing?.class ?? null,
    replace: input.replace,
    steps: ["vault-login", "measurement-login"],
  });
  let stage = "vault-login";
  let measured: { folder: string } | null = null;
  const loginTimeout = deps.loginTimeoutMs;
  const runner = (purpose: string) =>
    new AppLoginRunner({
      spawner: deps.spawner,
      lines: app.lines(),
      emit: (event, data) => app.emit(event, data),
      purpose,
      timeoutMs: loginTimeout,
      ...(deps.loginPollMs === undefined ? {} : { pollMs: deps.loginPollMs }),
      ...(deps.abort === undefined ? {} : { abort: deps.abort }),
    });
  const common = {
    paths,
    keychain,
    keychainAccount,
    baseEnv: deps.baseEnv,
    ...(deps.claudeCommand === undefined ? {} : { claudeCommand: deps.claudeCommand }),
  };
  const options = { email: input.email, sso: input.sso };
  const measurement = (purpose: string) => new MeasurementLogin({ ...common, runner: runner(purpose) });
  try {
    const vaultLogin = new VaultLogin({ ...common, vault, runner: runner("vault") });
    const acquired = await vaultLogin.acquire(options).catch((error: unknown) => {
      throw asLoginFailure(error);
    });
    stage = "verify";
    if (!looksLikeClaudeCredential(acquired.credential)) {
      throw new AppError(
        ErrorCode.LoginFailed,
        "The sign-in did not produce a usable login. Nothing was stored.",
      );
    }
    const identity = parseOauthIdentity(acquired.identity);
    if (identity === undefined) {
      throw new AppError(
        ErrorCode.LoginFailed,
        "The sign-in finished without an account identity. Nothing was stored.",
      );
    }
    await vault.checkLogin(input.id, acquired.identity, input.replace);
    const hash = accountHashOf(acquired.identity);
    const other = registry.accounts.find(
      (account) =>
        account.accountHash === hash && account.id !== input.id && account.id !== companionIdOf(input.id),
    );
    if (other !== undefined) {
      throw new AppError(
        ErrorCode.SameRealAccount,
        `This is the same real account as ${other.id}. Nothing was stored; an account has a single id.`,
      );
    }

    stopped();
    stage = "measurement-login";
    app.emit("measurement-login", { state: "started" });
    const second = await measurement("measurement")
      .login(input.id, options)
      .catch((error: unknown) => {
        throw asLoginFailure(error);
      });
    measured = second;
    stage = "verify";
    if (accountHashOf(second.identity) !== hash) {
      throw new AppError(
        ErrorCode.IdentityMismatch,
        "The second sign-in was a different account than the first. Nothing was stored; sign in with the same account both times.",
      );
    }

    stopped();
    stage = "store";
    const payload = await storeAccount(deps, {
      input,
      store,
      identity,
      acquired,
      folder: second.folder,
      label,
      accountClass: requestedClass ?? existing?.class ?? null,
      confirmation,
      paths,
      vault,
      measureOf: () => measurement("measurement"),
    });
    app.emit("stored", payload);
    return payload;
  } catch (error) {
    if (measured !== null)
      await measurement("measurement")
        .discard(measured.folder)
        .catch(() => undefined);
    const described = describeError(error);
    app.emit("failed", { stage, code: described.code, message: described.message });
    throw error;
  }
}

interface StoreStep {
  readonly input: AddInput;
  readonly store: RegistryStore;
  readonly identity: OauthIdentity;
  readonly acquired: { credential: string; identity: Record<string, unknown> };
  readonly folder: string;
  readonly label: string;
  readonly accountClass: AccountClass | null;
  readonly confirmation: ConfirmationRecord;
  readonly paths: Parameters<typeof recordAppAction>[0];
  readonly vault: ReturnType<SwapRuntime["context"]>["swapper"]["vault"];
  readonly measureOf: () => MeasurementLogin;
}

/** Writes the registry, then the vault; if the vault write fails the registry goes back to what it was. */
async function storeAccount(deps: AccountAppDeps, step: StoreStep): Promise<AddPayload> {
  const { input, store, identity, label } = step;
  const mainId = input.id;
  const measureId = companionIdOf(mainId);
  const main = recordFromIdentity(mainId, label, null, identity);
  const second = recordFromIdentity(measureId, `${label} (measurement)`, step.folder, identity);
  let oldMain: AccountRecord | undefined;
  let oldMeasure: AccountRecord | undefined;
  let accountClass: AccountClass = step.accountClass ?? main.class;
  await store.update((before) => {
    oldMain = before.find((account) => account.id === mainId);
    oldMeasure = before.find((account) => account.id === measureId);
    accountClass = step.accountClass ?? main.class;
    return [
      ...before.filter((account) => account.id !== mainId && account.id !== measureId),
      { ...main, class: accountClass, ...(oldMain === undefined ? {} : { plan: oldMain.plan }) },
      { ...second, class: accountClass },
    ];
  });
  try {
    await step.vault.recordLogin(
      mainId,
      step.acquired.credential,
      step.acquired.identity,
      label,
      input.replace,
    );
  } catch (error) {
    // Put back only the two records this step wrote; accounts registered meanwhile stay.
    await store.update((now) => [
      ...now.filter((account) => account.id !== mainId && account.id !== measureId),
      ...(oldMain === undefined ? [] : [oldMain]),
      ...(oldMeasure === undefined ? [] : [oldMeasure]),
    ]);
    throw error;
  }
  if (oldMeasure?.configDir != null && oldMeasure.configDir !== step.folder) {
    await step
      .measureOf()
      .discard(oldMeasure.configDir)
      .catch(() => undefined);
  }
  await recordAppAction(step.paths, deps.runtime.app.clock, {
    action: input.replace ? "account-replace" : "account-add",
    reason: mainId,
    message: `Account ${mainId} ${input.replace ? "signed in again" : "added"} (class ${accountClass})`,
    confirmation: step.confirmation,
  });
  return {
    version: OUTPUT_VERSION,
    id: mainId,
    label,
    class: accountClass,
    accountHash: main.accountHash ?? "",
    measurementId: measureId,
    replaced: input.replace,
  };
}

export interface RenamePayload {
  readonly version: typeof OUTPUT_VERSION;
  readonly id: string;
  readonly label: string;
  readonly [key: string]: unknown;
}

async function requireKnown(deps: AccountAppDeps, id: string) {
  const { paths, swapper } = deps.runtime.context();
  const store = new RegistryStore(paths.registryFile);
  const registry = await store.load();
  const state = await swapper.vault.loadState();
  if (!registry.accounts.some((account) => account.id === id) && state.accounts[id] === undefined) {
    throw new AppError(ErrorCode.UnknownAccount, `Unknown account "${id}".`);
  }
  return { paths, swapper, store, registry, state };
}

/** `cca account rename <id> <label>`: changes the name shown for the account (and for its measurement login). */
export async function runAccountRename(
  deps: AccountAppDeps,
  app: AppSession,
  id: string,
  rawLabel: string,
): Promise<RenamePayload> {
  const label = checkLabel(rawLabel);
  const { paths, swapper, store } = await requireKnown(deps, id);
  const measureId = companionIdOf(id);
  await store.update((accounts) =>
    accounts.map((account) =>
      account.id === id
        ? { ...account, label }
        : account.id === measureId
          ? { ...account, label: `${label} (measurement)` }
          : account,
    ),
  );
  await swapper.vault.setLabel(id, label);
  if (app.appMode) {
    await recordAppAction(paths, deps.runtime.app.clock, {
      action: "account-rename",
      reason: id,
      message: `Account ${id} renamed`,
    });
  }
  return { version: OUTPUT_VERSION, id, label };
}

export interface ClassPayload {
  readonly version: typeof OUTPUT_VERSION;
  readonly id: string;
  readonly class: AccountClass;
  readonly [key: string]: unknown;
}

/** `cca account set-class <id> <class>`: the class the folder policy uses, for the account and its measurement login. */
export async function runAccountSetClass(
  deps: AccountAppDeps,
  app: AppSession,
  id: string,
  rawClass: string,
): Promise<ClassPayload> {
  const accountClass = checkClass(rawClass);
  const { paths, store, registry } = await requireKnown(deps, id);
  if (!registry.accounts.some((account) => account.id === id)) {
    throw new AppError(ErrorCode.UnknownAccount, `Account "${id}" is not in the registry.`);
  }
  const measureId = companionIdOf(id);
  await store.update((accounts) =>
    accounts.map((account) =>
      account.id === id || account.id === measureId ? { ...account, class: accountClass } : account,
    ),
  );
  if (app.appMode) {
    await recordAppAction(paths, deps.runtime.app.clock, {
      action: "account-set-class",
      reason: `${id}=${accountClass}`,
      message: `Account ${id} is now class ${accountClass}`,
    });
  }
  return { version: OUTPUT_VERSION, id, class: accountClass };
}

export interface AutoSwapPayload {
  readonly version: typeof OUTPUT_VERSION;
  readonly id: string;
  /** false = the account is excluded: never chosen as an automatic destination. */
  readonly autoSwap: boolean;
  readonly [key: string]: unknown;
}

/**
 * `cca account set-auto-swap <id> on|off`: `off` keeps the account from ever being chosen as an automatic destination.
 * It stays usable by hand and by a priority. The list lives in `auto-modes.json`, not in the account registry: that
 * file is strict, so a new field there would make an older `cca` reject it. No confirmation: it only narrows what
 * `cca` may do by itself.
 */
export async function runAccountSetAutoSwap(
  deps: AccountAppDeps,
  app: AppSession,
  id: string,
  rawValue: string,
): Promise<AutoSwapPayload> {
  if (rawValue !== "on" && rawValue !== "off") {
    throw new AppError(ErrorCode.InvalidValue, 'The value must be "on" or "off".');
  }
  const autoSwap = rawValue === "on";
  const { paths, registry } = await requireKnown(deps, id);
  if (!registry.accounts.some((account) => account.id === id)) {
    throw new AppError(ErrorCode.UnknownAccount, `Account "${id}" is not in the registry.`);
  }
  await updateAutoModes(paths, (modes) => {
    const others = modes.excludedAccounts.filter((excluded) => excluded !== id);
    return { ...modes, excludedAccounts: autoSwap ? others : [...others, id] };
  });
  if (app.appMode) {
    await recordAppAction(paths, deps.runtime.app.clock, {
      action: "account-set-auto-swap",
      reason: `${id}=${rawValue}`,
      message: `Account ${id} auto swap is now ${rawValue}`,
    });
  }
  return { version: OUTPUT_VERSION, id, autoSwap };
}

export interface RemovePayload {
  readonly version: typeof OUTPUT_VERSION;
  readonly id: string;
  readonly removed: {
    readonly vault: boolean;
    readonly registry: readonly string[];
    readonly measurementFolder: boolean;
  };
  readonly [key: string]: unknown;
}

/**
 * `cca account remove <id>`: takes the account out of cca: its vault item and entry, its registry entry and its
 * measurement login (the folder and the Keychain item Claude Code named after it) when cca made it. It never
 * touches the default login, a folder cca did not create or a swap backup, and it refuses the active account.
 */
export async function runAccountRemove(
  deps: AccountAppDeps,
  app: AppSession,
  id: string,
  live: boolean,
): Promise<RemovePayload> {
  const { paths, swapper, store, registry } = await requireKnown(deps, id);
  const { keychain, keychainAccount, touchesReal } = deps.runtime.context();
  await swapper.syncWithSlot();
  const isActive = async (): Promise<boolean> => (await swapper.vault.loadState()).activeAccountId === id;
  if (await isActive()) {
    throw new AppError(
      ErrorCode.ActiveAccount,
      `Account ${id} is the active one in the default login; swap to another account first.`,
    );
  }
  const label = registry.accounts.find((account) => account.id === id)?.label ?? id;
  let confirmation: ConfirmationRecord | null = null;
  if (app.appMode) {
    confirmation = await app.confirm({
      action: ConfirmAction.AccountRemove,
      summary: `Remove the account "${label}" (${id}) from cca: its stored login and its measurement login are deleted. Claude Code's own login is not touched.`,
    });
  } else {
    const refusal = await deps.runtime.terminalConsent(
      touchesReal,
      { live },
      "removes a stored account",
      process.stderr,
    );
    if (refusal !== null) throw refusal;
  }
  if (await isActive()) {
    throw new AppError(
      ErrorCode.StateChanged,
      "The accounts changed while waiting for the confirmation. Nothing was changed; ask again.",
    );
  }
  const measureId = companionIdOf(id);
  const measure = new MeasurementLogin({
    paths,
    keychain,
    keychainAccount,
    baseEnv: deps.baseEnv,
    runner: { run: () => Promise.resolve(1) },
  });
  // Taken from the files as they are now, not as they were before the owner answered: an account registered during
  // the wait is never written back out, and the vault state is changed under the swap lock.
  const removedVault = await swapper.vault.remove(id);
  let gone: readonly AccountRecord[] = [];
  await store.update((accounts) => {
    gone = accounts.filter(
      (account) =>
        account.id === id ||
        (account.id === measureId && account.configDir !== null && measure.isOwned(account.configDir)),
    );
    return accounts.filter((account) => !gone.includes(account));
  });
  let measurementFolder = false;
  for (const account of gone) {
    if (account.configDir !== null && (await measure.discard(account.configDir))) measurementFolder = true;
  }
  if (app.appMode) {
    await recordAppAction(paths, deps.runtime.app.clock, {
      action: "account-remove",
      reason: id,
      message: `Account ${id} removed`,
      ...(confirmation === null ? {} : { confirmation }),
    });
  }
  return {
    version: OUTPUT_VERSION,
    id,
    removed: { vault: removedVault, registry: gone.map((account) => account.id), measurementFolder },
  };
}
