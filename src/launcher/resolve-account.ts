import type { AccountRecord } from "../core/types.js";
import type { LaunchUrgency } from "./constants.js";
import { LauncherError } from "./errors.js";
import type { AccountChooser, AccountDirectory } from "./ports.js";

export interface AccountSelector {
  /** Conta explícita (--account). */
  readonly accountId?: string;
  /** Escolha automática (--auto). */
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
    throw new LauncherError(`Conta "${id}" não está no registro.`);
  }
  return account;
}

export async function resolveAccount(
  directory: AccountDirectory,
  chooser: AccountChooser | undefined,
  selector: AccountSelector,
): Promise<ResolvedAccount> {
  if (selector.accountId !== undefined && selector.auto === true) {
    throw new LauncherError("Use --account ou --auto, não os dois.");
  }
  if (selector.accountId !== undefined) {
    return { account: await getAccountOrFail(directory, selector.accountId), via: "explicit" };
  }
  if (selector.auto !== true) {
    throw new LauncherError("Informe a conta: --account <id> ou --auto.");
  }
  if (chooser === undefined) {
    throw new LauncherError("A escolha automática ainda não está ligada. Use --account <id>.");
  }
  const choice = await chooser.choose(selector.folder, selector.urgency);
  if (choice.accountId === null) {
    const reasons = choice.excluded.map((item) => `- ${item.accountId}: ${item.reason}`);
    throw new LauncherError(["Nenhuma conta disponível para esta pasta.", ...reasons].join("\n"));
  }
  return { account: await getAccountOrFail(directory, choice.accountId), via: "auto" };
}
