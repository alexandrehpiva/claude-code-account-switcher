import { PauseReason } from "./constants.js";

function reasonText(reason: PauseReason): string {
  switch (reason) {
    case PauseReason.MarkMissing:
      return "um detalhe interno de que a troca depende sumiu do programa";
    case PauseReason.LabFailed:
      return "o teste de laboratório da troca falhou com esse programa";
    case PauseReason.Unreadable:
      return "não consegui ler o programa para conferir";
    case PauseReason.IncoherentSlot:
      return "o slot ficou com credencial e identidade que não combinam";
  }
}

/** Aviso curto de pausa (WhatsApp). Sem segredo: só versão e motivo em palavras. */
export function pauseText(version: string | null, reason: PauseReason, willHeal: boolean): string {
  const subject = version === null ? "o Claude Code" : `o Claude Code ${version}`;
  const follow = willHeal
    ? "Vou tentar corrigir sozinho e aviso quando terminar."
    : "Para ver o motivo: cca guard status.";
  if (reason === PauseReason.IncoherentSlot) {
    return `Vigia do cca: a troca automática recusou trocar porque ${reasonText(reason)} (${subject}). Pausei a troca automática; as contas ficam como estão. ${follow}`;
  }
  return `Vigia do cca: ${subject} mudou e ${reasonText(reason)}. Pausei a troca automática; as contas ficam como estão. ${follow}`;
}

export function pausedBySentinelText(version: string | null, reason: PauseReason): string {
  return `pausado pelo vigia (${reason}${version === null ? "" : `, Claude Code ${version}`}): não troco até o vigia religar; veja: cca guard status`;
}
