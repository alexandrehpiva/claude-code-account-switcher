import type { Notifier } from "../auto/notifier.js";
import type { CcaPaths } from "../core/paths.js";
import type { ClockPort } from "../core/types.js";
import { appendGuardEvent, type GuardEvent } from "../integration/events.js";
import { GuardEventType, PauseReason } from "./constants.js";
import { type GuardPause, GuardStateStore, notifyKey } from "./guard-state.js";
import { pauseText } from "./messages.js";

export interface GuardServiceDeps {
  readonly paths: CcaPaths;
  readonly clock: ClockPort;
  /** null = sem destino de aviso (auto.json sem `notify`). */
  readonly notifier: Notifier | null;
  readonly log: (line: string) => void;
}

export interface PauseRequest {
  readonly version: string | null;
  readonly reason: PauseReason;
  readonly detail: string;
  /** true = o aviso diz que o vigia vai tentar se corrigir sozinho. */
  readonly willHeal: boolean;
}

/** Pausa, religação e aviso do vigia. Compartilhado pelo `cca guard` e pelo ciclo da troca automática. */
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

  /** Grava a pausa e avisa no WhatsApp UMA vez por (versão, motivo). Devolve se o aviso saiu agora. */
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
    this.deps.log(`vigia: troca automática pausada (${request.reason}).`);
    const key = notifyKey(request.version, request.reason);
    if (state.notified.includes(key)) return false;
    const sent = await this.notify(pauseText(request.version, request.reason, request.willHeal));
    if (sent) {
      const latest = await this.store.load();
      await this.store.save({ ...latest, notified: [...latest.notified, key] });
    }
    return sent;
  }

  /** Pausa pedida pelo ciclo da troca automática (slot incoerente). A versão é a última que o vigia viu. */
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

  /** Religa só se o último check passou. Limpa o aviso dado, para uma nova quebra avisar de novo. */
  async resume(): Promise<{ ok: boolean; message: string }> {
    const state = await this.store.load();
    if (state.paused === null) return { ok: true, message: "A troca automática não estava pausada." };
    if (state.lastCheck === null || !state.lastCheck.ok) {
      return {
        ok: false,
        message:
          "O último check do vigia não passou (ou não existe); não religo. Rode: cca guard check --force",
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
      message: "troca automática religada pelo vigia depois de um check que passou",
    });
    return { ok: true, message: "Troca automática religada: o último check passou." };
  }

  /** Envia o aviso pelo `notify.command` do auto.json. Falha nunca lança; vira evento com texto fixo. */
  async notify(text: string): Promise<boolean> {
    if (this.deps.notifier === null) {
      await this.record({
        type: GuardEventType.Notify,
        action: "skipped",
        message: "sem destino de aviso configurado",
      });
      return false;
    }
    try {
      await this.deps.notifier.send(text);
      await this.record({ type: GuardEventType.Notify, action: "sent", message: text });
      return true;
    } catch {
      await this.record({
        type: GuardEventType.Notify,
        action: "failed",
        message: "falha ao enviar o aviso do vigia",
      });
      this.deps.log("Falha ao enviar o aviso do vigia.");
      return false;
    }
  }
}
