import type { AccountView } from "../integration/slot-model.js";
import type { AutoState } from "./auto-state.js";
import { labelOf } from "./messages.js";

const KEY_SEPARATOR = "|";

function flagged(views: readonly AccountView[]): AccountView[] {
  return views.filter((view) => view.identityIssue !== null);
}

/** Identifies the set of identity problems (`identity:<id>:<kind>:<other>` per account); null = none. */
export function identityAlertKey(views: readonly AccountView[]): string | null {
  const keys = flagged(views)
    .map(
      (view) =>
        `identity:${view.account.id}:${view.identityIssue?.kind}:${view.identityIssue?.otherAccountId ?? ""}`,
    )
    .sort();
  return keys.length === 0 ? null : keys.join(KEY_SEPARATOR);
}

/** The message to the owner: which accounts, why, what to do. Names and ids only; never an e-mail. */
export function identityAlertText(views: readonly AccountView[]): string {
  const lines = flagged(views).map(
    (view) => `- ${labelOf(views, view.account.id)}: ${view.identityIssue?.reason ?? "identity mismatch"}.`,
  );
  return [
    "cca: a Claude Code account folder is logged in as another account than the one registered for it.",
    ...lines,
    "It is out of the automatic swap (never a destination, never counted as headroom, not measured). Log into that folder again with the right account; cca accepts it again on its own at the next measurement.",
  ].join("\n");
}

export function identityRecoveredText(): string {
  return "cca: every registered account folder is logged in as its own account again; they are accepted for the automatic swap.";
}

export interface IdentityAnnouncement {
  readonly views: readonly AccountView[];
  readonly state: AutoState;
  /** Sends the text; true = delivered (or shown by the fallback). */
  readonly send: (text: string) => Promise<boolean>;
  readonly save: (patch: Partial<AutoState>) => Promise<void>;
}

/**
 * Tells the owner once per set of identity problems and once when they are gone. The key is remembered only after the
 * message went out, so a failed send is retried on the next run.
 */
export async function announceIdentityIssues(input: IdentityAnnouncement): Promise<void> {
  const key = identityAlertKey(input.views);
  const recorded = input.state.identityAlertKey;
  if (key === recorded) return;
  if (key === null) {
    if (await input.send(identityRecoveredText())) await input.save({ identityAlertKey: null });
    return;
  }
  if (await input.send(identityAlertText(input.views))) await input.save({ identityAlertKey: key });
}
