/** Erro esperado do launcher; a mensagem já é um texto curto em português para o dono. */
export class LauncherError extends Error {
  override readonly name = "LauncherError";

  constructor(
    message: string,
    /** Código de saída do processo `cca` ao encerrar por este erro. */
    readonly exitCode = 1,
  ) {
    super(message);
  }
}
