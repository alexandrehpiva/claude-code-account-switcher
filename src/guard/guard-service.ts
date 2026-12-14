import type { CcaPaths } from "../core/paths.js";
import type { ClockPort } from "../core/types.js";
import { appendGuardEvent, type GuardEvent } from "../integration/events.js";
import { type Notifier, NotifyChannel } from "../notify/notifier.js";
import { NotifyKind } from "../notify/settings.js";
import { GuardEventType, PauseReason } from "./constants.js";
import { type GuardPause, GuardStateStore, notifyKey } from "./guard-state.js";
import { pauseText } from "./messages.js";

export interface GuardServiceDeps {
  readonly paths: CcaPaths;
  readonly clock: ClockPort;
  readonly notifier: Notifier;
  readonly log: (line: string) => void;
}

export interface PauseRequest {
  readonly version: string | null;
  readonly reason: PauseReason;
  readonly detail: string;
  /** true = the notification says the guard will try to fix itself. */
  readonly willHeal: boolean;
}

/** Pause, resume and notification of the guard. Shared by `cca guard` and the auto-swap cycle. */
export class GuardService {
  readonly store: GuardStateStore;

  constructor(private readonly deps: GuardServiceDeps) {
    this.store = new GuardStateStore(deps.paths.guardStateFile);
  }

  async currentPause(): Promise<GuardPause | null> {
    return (await this.store.load()).paused;
  }

  async record(event: Omit<GuardEvent, "version" | "at">): Promise<void> {
    await appendGuardEvent(this.deps.paths.eventsFile, {
      version: 1,
      at: this.deps.clock.now().toISOString(),
      ...event,
    });
  }

  /** Records the pause and notifies ONCE per (version, reason). Returns whether the notification went out now. */
  async pause(request: PauseRequest): Promise<boolean> {
    const state = await this.store.load();
    const now = this.deps.clock.now().toISOString();
    await this.store.save({
      ...state,
      paused: { at: now, version: request.version, reason: request.reason, detail: request.detail },
    });
    await this.record({
      type: GuardEventType.Pause,
      action: "paused",
      reason: request.reason,
      claudeVersion: request.version,
      message: request.detail,
    });
    this.deps.log(`guard: auto-swap paused (${request.reason}).`);
    const key = notifyKey(request.version, request.reason);
    if (state.notified.includes(key)) return false;
    const sent = await this.notify(pauseText(request.version, request.reason, request.willHeal));
    if (sent) {
      const latest = await this.store.load();
      await this.store.save({ ...latest, notified: [...latest.notified, key] });
    }
    return sent;
  }

  /** Pause requested by the auto-swap cycle (incoherent slot). The version is the last one the guard saw. */
  async pauseForIncoherentSlot(detail: string): Promise<boolean> {
    const state = await this.store.load();
    const seen = state.lastCheck?.versions ?? [];
    return this.pause({
      version: seen.at(-1) ?? null,
      reason: PauseReason.IncoherentSlot,
      detail,
      willHeal: false,
    });
  }

  /** Resumes only if the last check passed. Clears the notice given, so a new breakage notifies again. */
  async resume(): Promise<{ ok: boolean; message: string }> {
    const state = await this.store.load();
    if (state.paused === null) return { ok: true, message: "Auto-swap was not paused." };
    if (state.lastCheck === null || !state.lastCheck.ok) {
      return {
        ok: false,
        message:
          "The last guard check did not pass (or does not exist); not resuming. Run: cca guard check --force",
      };
    }
    const cleared = notifyKey(state.paused.version, state.paused.reason);
    await this.store.save({
      ...state,
      paused: null,
      notified: state.notified.filter((key) => key !== cleared),
    });
    await this.record({
      type: GuardEventType.Resume,
      action: "resumed",
      reason: state.paused.reason,
      claudeVersion: state.paused.version,
      message: "auto-swap resumed by the guard after a check that passed",
    });
    return { ok: true, message: "Auto-swap resumed: the last check passed." };
  }

  /**
   * Sends the notification through the configured channel. A failure never throws; it becomes an event with
   * fixed text. `true` = handled (delivered or shown by the fallback), so the situation is not retried.
   */
  async notify(text: string): Promise<boolean> {
    try {
      const channel = await this.deps.notifier.send(text, NotifyKind.GuardPause);
      await this.record({
        type: GuardEventType.Notify,
        action: channel === NotifyChannel.Fallback ? "fallback" : "sent",
        message: text,
        channel,
      });
      return true;
    } catch {
      await this.record({
        type: GuardEventType.Notify,
        action: "failed",
        message: "failed to send the guard notification",
      });
      this.deps.log("Failed to send the guard notification.");
      return false;
    }
  }
}
