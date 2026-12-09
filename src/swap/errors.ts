/** Códigos estáveis de recusa (para quem decide por programa, sem ler a frase). */
export const SwapRefusalCode = {
  /** Credencial sem identidade (ou o contrário) no slot: o que o Claude Code grava não bate com o que o cca espera. */
  IncoherentSlot: "incoherent-slot",
  /** Houve escrita no slot há poucos segundos (algum Claude Code renovando a credencial): vale tentar de novo logo. */
  RecentSlotWrite: "recent-slot-write",
} as const;
export type SwapRefusalCodeName = (typeof SwapRefusalCode)[keyof typeof SwapRefusalCode];

/** Troca recusada antes de mexer em qualquer coisa. A mensagem é para o dono, em português, sem segredo. */
export class SwapRefusedError extends Error {
  constructor(
    message: string,
    readonly code: SwapRefusalCodeName | null = null,
  ) {
    super(message);
    this.name = "SwapRefusedError";
  }
}
