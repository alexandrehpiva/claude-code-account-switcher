import { PauseReason } from "./constants.js";

function reasonText(reason: PauseReason): string {
  switch (reason) {
    case PauseReason.MarkMissing:
      return "an internal detail the swap depends on is gone from the program";
    case PauseReason.LabFailed:
      return "the swap lab test failed with this program";
    case PauseReason.Unreadable:
      return "I could not read the program to check it";
    case PauseReason.IncoherentSlot:
      return "the default slot ended up with a credential and an identity that do not match";
  }
}

/** Short pause notification. No secrets: only the version and the reason in words. */
export function pauseText(version: string | null, reason: PauseReason, willHeal: boolean): string {
  const subject = version === null ? "Claude Code" : `Claude Code ${version}`;
  const follow = willHeal
    ? "I will try to fix it on my own and let you know when it is done."
    : "To see the reason: cca guard status.";
  if (reason === PauseReason.IncoherentSlot) {
    return `cca guard: auto-swap refused to swap because ${reasonText(reason)} (${subject}). I paused auto-swap; accounts stay as they are. ${follow}`;
  }
  return `cca guard: ${subject} changed and ${reasonText(reason)}. I paused auto-swap; accounts stay as they are. ${follow}`;
}

export function pausedBySentinelText(version: string | null, reason: PauseReason): string {
  return `paused by the guard (${reason}${version === null ? "" : `, Claude Code ${version}`}): not swapping until the guard resumes; see: cca guard status`;
}
