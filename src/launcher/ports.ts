import type { AccountId, AccountRecord, Choice } from "../core/types.js";
import type { LaunchUrgency } from "./constants.js";

/** Automatic account choice (`choose(folder, urgency)`). Injected; the launcher does not know the implementation. */
export interface AccountChooser {
  choose(folder: string, urgency: LaunchUrgency): Promise<Choice>;
}

/** Reads an account from the registry by id. Injected. */
export interface AccountDirectory {
  get(id: AccountId): Promise<AccountRecord | undefined>;
}

export interface ProcessRequest {
  readonly command: string;
  readonly args: readonly string[];
  /** Complete environment of the child process (already without the inherited account variables). */
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
}

/** Runs a process with inherited stdio and returns the exit code. Injectable for tests. */
export interface ProcessRunner {
  run(request: ProcessRequest): Promise<number>;
}

/** Confirmation question for the user (yes/no). Injectable for tests. */
export type ConfirmPrompt = (message: string) => Promise<boolean>;
