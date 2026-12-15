import { PriorityEndReason } from "./priority-store.js";

const MS_PER_MINUTE = 60_000;
const MINUTES_PER_HOUR = 60;

/** `hh:mm` of a span, rounded up to the minute so that the last seconds still read `00:01`. Never negative. */
export function hoursMinutes(ms: number): string {
  const minutes = Math.max(0, Math.ceil(ms / MS_PER_MINUTE));
  const hours = Math.floor(minutes / MINUTES_PER_HOUR);
  return `${String(hours).padStart(2, "0")}:${String(minutes % MINUTES_PER_HOUR).padStart(2, "0")}`;
}

/** The sentence the confirmation of a manual swap carries when the swap ends a priority. */
export function endsPriorityText(label: string, remainingMs: number): string {
  return `This ends the priority of ${label} (${hoursMinutes(remainingMs)} left).`;
}

/** What the owner is told when a priority ends by itself (term, week, login, account). Null = the owner did it, no notice. */
export function priorityEndedText(reason: PriorityEndReason, label: string): string | null {
  switch (reason) {
    case PriorityEndReason.Expired:
      return `The priority of ${label} ended: its time ran out. The normal rule decides from now on.`;
    case PriorityEndReason.WeekExhausted:
      return `The priority of ${label} ended: its week is used up, so the account cannot come back before the weekly renewal. The normal rule decides from now on.`;
    case PriorityEndReason.LoginInvalid:
      return `The priority of ${label} ended: its login is no longer valid (expired, or the folder is logged in as another account). The normal rule decides from now on; log in again to use the account.`;
    case PriorityEndReason.AccountRemoved:
      return `The priority of ${label} ended: the account was removed. The normal rule decides from now on.`;
    default:
      return null;
  }
}
