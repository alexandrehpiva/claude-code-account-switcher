import { stat } from "node:fs/promises";
import type { CcaPaths } from "../core/paths.js";
import type { AccountRecord, ClockPort } from "../core/types.js";
import { HASH_PREFIX, ID_PREFIX, OWNER_UNKNOWN, type Owner, type UsageCache } from "./cache.js";
import { Attribution, type AttributionName, SLOT_MS } from "./constants.js";
import { readCompleteLines } from "./line-reader.js";
import { digest, type ParsedRecord, parseRecord } from "./record-parser.js";
import { discoverRoots, listSessionFiles, type SessionFile } from "./sources.js";
import { type AccountTimeline, loadTimeline } from "./timeline.js";

/** What a refresh did. Counts only. */
export interface ScanStats {
  readonly filesTotal: number;
  readonly filesRead: number;
  readonly newResponses: number;
  readonly duplicateResponses: number;
  /** Lines over the size limit that were not read. */
  readonly skippedLines: number;
}

export interface ScanInput {
  readonly paths: CcaPaths;
  readonly clock: ClockPort;
  readonly accounts: readonly AccountRecord[];
}

/** Cheap structural filter: a line that has neither marker cannot be a record the counter reads, so it is not parsed. */
const MARKER_USAGE = Buffer.from('"usage"');
const MARKER_OWNER = Buffer.from('"session-owner"');

function mayMatter(line: Buffer): boolean {
  return line.includes(MARKER_USAGE) || line.includes(MARKER_OWNER);
}

interface Resolution {
  readonly owner: Owner;
  readonly attribution: AttributionName;
}

class Scan {
  newResponses = 0;
  duplicateResponses = 0;
  skippedLines = 0;

  constructor(
    private readonly cache: UsageCache,
    private readonly timeline: AccountTimeline,
  ) {}

  /** Account of a response: what the session recorded, then the folder it lives in, then the time. */
  private resolve(
    file: SessionFile,
    fileOwner: string | null,
    sessionKey: string | null,
    atMs: number,
  ): Resolution {
    const named = fileOwner ?? (sessionKey === null ? undefined : this.cache.sessionOwners.get(sessionKey));
    if (named !== undefined && named !== null) {
      return { owner: `${HASH_PREFIX}${named}`, attribution: Attribution.Recorded };
    }
    if (file.accountId !== null) {
      return { owner: `${ID_PREFIX}${file.accountId}`, attribution: Attribution.Recorded };
    }
    const estimated = this.timeline.accountAt(atMs);
    if (estimated !== null) return { owner: `${ID_PREFIX}${estimated}`, attribution: Attribution.Timeline };
    return { owner: OWNER_UNKNOWN, attribution: Attribution.Unknown };
  }

  apply(record: ParsedRecord, file: SessionFile, state: { owner: string | null }): void {
    if (record.kind === "owner") {
      state.owner = record.accountHash;
      if (record.sessionKey !== null) this.cache.sessionOwners.set(record.sessionKey, record.accountHash);
      return;
    }
    if (record.dedupeKey !== null) {
      if (this.cache.seen.has(record.dedupeKey)) {
        this.duplicateResponses += 1;
        return;
      }
      this.cache.seen.add(record.dedupeKey);
    }
    const { owner, attribution } = this.resolve(file, state.owner, record.sessionKey, record.atMs);
    const slot = Math.floor(record.atMs / SLOT_MS) * SLOT_MS;
    this.cache.add(slot, record.model, record.fast, record.inferenceGeo, owner, attribution, record.counts);
    this.newResponses += 1;
  }
}

/**
 * Brings the cache up to date: reads only the bytes appended to each session file since the last run (a file that
 * shrank is read again from the start; the digest of each response keeps that from counting twice), in streaming,
 * and drops the bookkeeping of files that no longer exist. Totals already counted are never removed, so they outlive
 * the session files Claude Code deletes.
 */
export async function refreshUsageCache(input: ScanInput, cache: UsageCache): Promise<ScanStats> {
  const roots = discoverRoots(input.paths, input.accounts);
  const files = await listSessionFiles(roots);
  const timeline = await loadTimeline(input.paths.journalDir, input.clock);
  const scan = new Scan(cache, timeline);
  const live = new Set<string>();
  let filesRead = 0;
  for (const file of files) {
    const key = digest(file.path);
    live.add(key);
    let size: number;
    try {
      size = (await stat(file.path)).size;
    } catch {
      continue;
    }
    const known = cache.files.get(key);
    const rewound = known !== undefined && size < known.offset;
    const state = known === undefined || rewound ? { offset: 0, owner: null } : known;
    if (size === state.offset) continue;
    try {
      const result = await readCompleteLines(file.path, state.offset, (line) => {
        if (!mayMatter(line)) return;
        const record = parseRecord(line.toString("utf8"));
        if (record !== null) scan.apply(record, file, state);
      });
      state.offset = result.endOffset;
      scan.skippedLines += result.oversizedLines;
    } catch {
      // The file vanished or became unreadable mid-read: what was counted stays, the offset is kept for the next run.
      continue;
    }
    cache.files.set(key, state);
    filesRead += 1;
  }
  for (const key of [...cache.files.keys()]) if (!live.has(key)) cache.files.delete(key);
  return {
    filesTotal: files.length,
    filesRead,
    newResponses: scan.newResponses,
    duplicateResponses: scan.duplicateResponses,
    skippedLines: scan.skippedLines,
  };
}
