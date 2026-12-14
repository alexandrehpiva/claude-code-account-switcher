import { open, stat } from "node:fs/promises";
import { basename } from "node:path";
import type { StalledSession } from "./stalled-sessions.js";
import { ageText, folderNameOf } from "./wake-run.js";

/** How much of the end of a transcript is read: enough for the last few records, never the whole conversation. */
const TAIL_BYTES = 48 * 1024;
const MAX_NAME_LENGTH = 40;
const MAX_LISTED = 8;
/** Tools whose target file name is worth showing (the name only, never the path or the content). */
const FILE_TOOLS: ReadonlySet<string> = new Set(["Edit", "Write", "Read", "MultiEdit", "NotebookEdit"]);
/** A file name that may be a secret is never shown, even as a bare name. */
const SENSITIVE_NAME = /(secret|token|password|passwd|credential|\.env|\.pem|\.key|id_rsa|vault|keychain)/i;
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SAFE_TOOL = /^[A-Za-z][A-Za-z0-9_:.-]{0,47}$/;
const SAFE_COMMAND_TOKEN = /^[A-Za-z0-9._/@:+-]+$/;

async function tailOf(file: string): Promise<string | null> {
  try {
    const info = await stat(file);
    if (!info.isFile()) return null;
    const length = Math.min(info.size, TAIL_BYTES);
    const handle = await open(file, "r");
    try {
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, info.size - length);
      return buffer.toString("utf8");
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

function safeFileName(path: unknown): string | null {
  if (typeof path !== "string") return null;
  const name = basename(path);
  if (name.length === 0 || name.length > MAX_NAME_LENGTH) return null;
  return SAFE_NAME.test(name) && !SENSITIVE_NAME.test(name) ? name : null;
}

/** Describes a tool use with its name and, for file tools only, the bare file name. Nothing else of the input. */
function describeToolUse(block: Record<string, unknown>): string | null {
  const name = block.name;
  if (typeof name !== "string" || !SAFE_TOOL.test(name)) return null;
  if (!FILE_TOOLS.has(name)) return name;
  const input = block.input;
  const file =
    typeof input === "object" && input !== null
      ? safeFileName(
          (input as Record<string, unknown>).file_path ?? (input as Record<string, unknown>).notebook_path,
        )
      : null;
  return file === null ? name : `${name} ${file}`;
}

/**
 * The last thing a stopped session was doing, as a short safe phrase: the name of the last tool it used (and the bare
 * name of the file, for file tools), or that it was waiting for the model. The text of messages, prompts, commands and
 * tool results is never copied. null = the transcript could not be read.
 */
export async function lastActionOf(transcriptPath: string | null): Promise<string | null> {
  if (transcriptPath === null || !transcriptPath.endsWith(".jsonl")) return null;
  const tail = await tailOf(transcriptPath);
  if (tail === null) return null;
  const lines = tail.split("\n").filter((line) => line.trim().startsWith("{"));
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    let record: unknown;
    try {
      record = JSON.parse(lines[index] ?? "");
    } catch {
      continue; // the first line of the tail may be cut in half
    }
    if (typeof record !== "object" || record === null) continue;
    const message = (record as Record<string, unknown>).message;
    const kind = (record as Record<string, unknown>).type;
    const content =
      typeof message === "object" && message !== null ? (message as Record<string, unknown>).content : null;
    if (kind === "assistant" && Array.isArray(content)) {
      for (let at = content.length - 1; at >= 0; at -= 1) {
        const block = content[at];
        if (
          typeof block === "object" &&
          block !== null &&
          (block as Record<string, unknown>).type === "tool_use"
        ) {
          const described = describeToolUse(block as Record<string, unknown>);
          if (described !== null) return described;
        }
      }
    }
    if (kind === "user") return "waiting for the model's answer";
  }
  return null;
}

/** `cd '<folder>' && claude --resume <id>`: printed for the assistant to decide, never run by cca here. */
export function resumeCommandOf(session: StalledSession): string | null {
  if (!SAFE_COMMAND_TOKEN.test(session.sessionId)) return null;
  const resume = `claude --resume ${session.sessionId}`;
  if (session.cwd === null) return resume;
  return session.cwd.includes("'") || session.cwd.includes("\n")
    ? resume
    : `cd '${session.cwd}' && ${resume}`;
}

/** The list for the alarm: id, folder, when it stopped, the last action and the resume command, one block per session. */
export async function describeStalledSessions(
  sessions: readonly StalledSession[],
  now: Date,
): Promise<string> {
  if (sessions.length === 0) return "No Claude Code session is recorded as stopped by the limit.";
  const shown = sessions.slice(0, MAX_LISTED);
  const blocks: string[] = [];
  for (const session of shown) {
    const action = await lastActionOf(session.transcriptPath);
    const command = resumeCommandOf(session);
    blocks.push(
      [
        `- session ${session.sessionId}, folder ${folderNameOf(session)}, stopped at ${session.at} (${ageText(session.at, now)} ago)`,
        `  last action: ${action ?? "unknown"}`,
        command === null ? null : `  resume: ${command}`,
      ]
        .filter((line): line is string => line !== null)
        .join("\n"),
    );
  }
  const more = sessions.length > shown.length ? `\n... and ${sessions.length - shown.length} more.` : "";
  return `${sessions.length} Claude Code session${sessions.length === 1 ? "" : "s"} stopped by the limit (not woken by cca; you decide):\n${blocks.join("\n")}${more}`;
}
