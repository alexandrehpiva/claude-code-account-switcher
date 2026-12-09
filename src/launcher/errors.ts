/** Expected launcher error; the message is already a short text ready to show to the user. */
export class LauncherError extends Error {
  override readonly name = "LauncherError";

  constructor(
    message: string,
    /** Exit code of the `cca` process when it ends because of this error. */
    readonly exitCode = 1,
  ) {
    super(message);
  }
}
