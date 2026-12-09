/** Erro de cofre. A mensagem nunca carrega o segredo; no máximo o nome do serviço. */
export class KeychainError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KeychainError";
  }
}
