import type { ErrorCodeName } from "../core/error-codes.js";

/**
 * Error with a message already written for the user (plain English, no secret). The CLI shows its text and nothing
 * else. `code` is the stable code an app reads; without one the failure is reported as the generic `failed`.
 */
export class UserFacingError extends Error {
  constructor(
    message: string,
    readonly code?: ErrorCodeName,
  ) {
    super(message);
  }
}
