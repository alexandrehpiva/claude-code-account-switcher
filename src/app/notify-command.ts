import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { isHidden, plainText } from "./channel.js";
import { MAX_SUMMARY_LENGTH } from "./confirmation.js";

/** A custom notification program is one program and its arguments, run without a shell. */
export const NOTIFY_COMMAND_MAX_ITEMS = 16;
export const NOTIFY_COMMAND_MAX_ITEM_LENGTH = 500;

export type NotifyCommandParse = { readonly argv: readonly string[] | null } | { readonly reason: string };

const NOT_A_LIST = `give the program and its arguments as a JSON list of 1 to ${NOTIFY_COMMAND_MAX_ITEMS} texts, or null to clear it`;

function hasHiddenCharacter(item: string): boolean {
  for (const char of item) if (isHidden(char.codePointAt(0) ?? 0)) return true;
  return false;
}

/**
 * Reads the text given on the command line: `null` or `[]` clears the command, a JSON list of texts sets it. Only the
 * shape is checked here (no file is looked at). A reason never repeats what was typed, because an argument may carry a
 * secret.
 */
export function parseNotifyCommand(raw: string): NotifyCommandParse {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { reason: NOT_A_LIST };
  }
  if (parsed === null) return { argv: null };
  if (!Array.isArray(parsed)) return { reason: NOT_A_LIST };
  if (parsed.length === 0) return { argv: null };
  if (parsed.length > NOTIFY_COMMAND_MAX_ITEMS) {
    return { reason: `at most ${NOTIFY_COMMAND_MAX_ITEMS} items (the program and its arguments)` };
  }
  const items: string[] = [];
  for (const item of parsed as unknown[]) {
    if (typeof item !== "string" || item === "")
      return { reason: "every item must be a text that is not empty" };
    if (item.length > NOTIFY_COMMAND_MAX_ITEM_LENGTH) {
      return { reason: `an item is longer than ${NOTIFY_COMMAND_MAX_ITEM_LENGTH} characters` };
    }
    if (hasHiddenCharacter(item)) {
      return { reason: "an item has a line break or a character that cannot be shown" };
    }
    items.push(item);
  }
  const program = items[0] ?? "";
  if (program.includes("/") && !isAbsolute(program)) {
    return { reason: "the program must be an absolute path or a bare name found on the PATH" };
  }
  return { argv: items };
}

/**
 * Whether the program can run: an absolute path must be an executable file, a bare name must be found in one of the
 * folders of the PATH. Null = fine, otherwise the plain reason (never the name that was given).
 */
export async function notifyProgramProblem(
  program: string,
  searchDirs: readonly string[],
): Promise<string | null> {
  const candidates = program.includes("/") ? [program] : searchDirs.map((dir) => join(dir, program));
  for (const candidate of candidates) {
    try {
      if (!(await stat(candidate)).isFile()) continue;
      await access(candidate, constants.X_OK);
      return null;
    } catch {
      // next folder
    }
  }
  return program.includes("/")
    ? "the program does not exist or is not an executable file"
    : "the program was not found in the PATH";
}

const quoted = (item: string): string => JSON.stringify(item);

/** What the owner confirms: the exact program and arguments, each in quotes, and what running it means. */
export function notifyCommandSummary(argv: readonly string[], channel: string): string {
  const [program = "", ...args] = argv;
  const parts = [
    "Allow cca to send its notices to a program of yours. This program will run by itself whenever a notice is sent, with the notice text on its standard input.",
    `Program: ${quoted(program)}.`,
    args.length === 0 ? "Arguments: none." : `Arguments: ${args.map(quoted).join(" ")}.`,
  ];
  if (channel !== "auto") {
    parts.push(
      "The notification channel is not automatic right now, so the program is saved but not used until it is.",
    );
  }
  return parts.join(" ");
}

/** A summary that would be cut off on the owner's screen is refused: what is shown must be all that is written. */
export function summaryFitsInWindow(summary: string): boolean {
  return summary.length <= MAX_SUMMARY_LENGTH && plainText(summary, MAX_SUMMARY_LENGTH) === summary;
}
