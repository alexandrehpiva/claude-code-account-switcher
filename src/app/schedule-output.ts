import { ErrorCode } from "../core/error-codes.js";
import { AppError, type CommandSink, reportFailure } from "./errors.js";
import { OUTPUT_VERSION } from "./protocol.js";

/**
 * The `--json` answer of the scheduler commands (`install-schedule`, `uninstall-schedule`, `router install`,
 * `router uninstall`): `{version, ok, messages}` when it worked; when it did not, the `schedule-failed` error
 * envelope, with the same messages in `error.detail.messages`. The behaviour of the commands does not change.
 */
export function reportScheduleJson(sink: CommandSink, ok: boolean, messages: readonly string[]): void {
  if (ok) {
    sink.io.out(JSON.stringify({ version: OUTPUT_VERSION, ok: true, messages }, null, 2));
    return;
  }
  reportFailure(sink, new AppError(ErrorCode.ScheduleFailed, messages.join(" "), { messages }), 1);
}
