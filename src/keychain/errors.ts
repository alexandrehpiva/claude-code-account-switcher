/** Vault error. The message never carries the secret; at most the service name. */
export class KeychainError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KeychainError";
  }
}
