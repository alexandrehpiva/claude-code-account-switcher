import type { AccountRecord } from "../core/types.js";
import type { LaunchUrgency } from "./constants.js";
import { LauncherError } from "./errors.js";
import type { AccountChooser, AccountDirectory } from "./ports.js";

export interface AccountSelector {
  /** Explicit account (--account). */
  readonly accountId?: string;
  /** Automatic choice (--auto). */
  readonly auto?: boolean;
  readonly folder: string;
  readonly urgency: LaunchUrgency;
}

export interface ResolvedAccount {
  readonly account: AccountRecord;
  readonly via: "explicit" | "auto";
}

export async function getAccountOrFail(directory: AccountDirectory, id: string): Promise<AccountRecord> {
  const account = await directory.get(id);
  if (account === undefined) {
    throw new LauncherError(`Account "${id}" is not in the registry.`);
  }
  return account;
}

export async function resolveAccount(
  directory: AccountDirectory,
  chooser: AccountChooser | undefined,
  selector: AccountSelector,
): Promise<ResolvedAccount> {
  if (selector.accountId !== undefined && selector.auto === true) {
    throw new LauncherError("Use --account or --auto, not both.");
  }
  if (selector.accountId !== undefined) {
    return { account: await getAccountOrFail(directory, selector.accountId), via: "explicit" };
  }
  if (selector.auto !== true) {
    throw new LauncherError("Specify the account: --account <id> or --auto.");
  }
  if (chooser === undefined) {
    throw new LauncherError("Automatic choice is not available yet. Use --account <id>.");
  }
  const choice = await chooser.choose(selector.folder, selector.urgency);
  if (choice.accountId === null) {
    const reasons = choice.excluded.map((item) => `- ${item.accountId}: ${item.reason}`);
    throw new LauncherError(["No account available for this folder.", ...reasons].join("\n"));
  }
  return { account: await getAccountOrFail(directory, choice.accountId), via: "auto" };
}
