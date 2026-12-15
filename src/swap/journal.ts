import { chmod, mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { ORIGIN_VALUES, type OriginName } from "../core/origin.js";
import type { AccountId, ClockPort } from "../core/types.js";
import {
  JournalKind,
  type JournalKindName,
  StepStatus,
  type StepStatusName,
  SwapOutcome,
  type SwapOutcomeName,
  type SwapStepName,
} from "./constants.js";

const stepEntrySchema = z.object({
  step: z.string(),
  status: z.enum([StepStatus.Started, StepStatus.Done, StepStatus.Failed]),
  at: z.string(),
  note: z.string().optional(),
});

const journalSchema = z.object({
  version: z.literal(1),
  id: z.string(),
  kind: z.enum([JournalKind.Swap, JournalKind.Undo, JournalKind.Restore]),
  from: z.string().nullable(),
  to: z.string().nullable(),
  fromHash: z.string().nullable(),
  toHash: z.string().nullable(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  outcome: z.enum([
    SwapOutcome.Running,
    SwapOutcome.Committed,
    SwapOutcome.RolledBack,
    SwapOutcome.RestoreFailed,
    SwapOutcome.Refused,
    SwapOutcome.Noop,
    SwapOutcome.Restored,
  ]),
  /** Reason in plain English, already free of secrets. */
  reason: z.string().nullable(),
  failedStep: z.string().nullable(),
  steps: z.array(stepEntrySchema),
  /** Name of the backup item in the vault (never its content). */
  backupService: z.string().nullable(),
  undoOf: z.string().nullable(),
  undoneBy: z.string().nullable(),
  /** Who triggered the swap. Optional: journals written by older versions have none. */
  origin: z.enum(ORIGIN_VALUES).optional(),
  /** Who asked for the swap when it did not come from a terminal (an agent through the MCP server); a label, never a secret. */
  requestedBy: z.string().nullable().default(null),
  /** Code of the automatic decision that caused the swap (`exit-threshold`...). Optional: absent in older journals and in manual swaps. */
  reasonCode: z.string().optional(),
});
export type JournalRecord = z.infer<typeof journalSchema>;

export interface NewJournal {
  readonly kind: JournalKindName;
  readonly from: AccountId | null;
  readonly to: AccountId | null;
  readonly fromHash: string | null;
  readonly toHash: string | null;
  readonly undoOf?: string;
  readonly origin?: OriginName;
  readonly requestedBy?: string;
  readonly reasonCode?: string;
}

function compactStamp(date: Date): string {
  return date.toISOString().replaceAll("-", "").replaceAll(":", "");
}

/** Swap journal at `CCA_HOME/journal/<timestamp>-<seq>.json`: written before and after each step, with no secrets. */
export class JournalStore {
  constructor(
    private readonly directory: string,
    private readonly clock: ClockPort,
  ) {}

  async create(entry: NewJournal): Promise<JournalRecord> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const startedAt = this.clock.now();
    const stamp = compactStamp(startedAt);
    const existing = (await readdir(this.directory)).filter((name) => name.startsWith(`${stamp}-`));
    const sequence = String(existing.length + 1).padStart(2, "0");
    const record: JournalRecord = {
      version: 1,
      id: `${stamp}-${sequence}`,
      kind: entry.kind,
      from: entry.from,
      to: entry.to,
      fromHash: entry.fromHash,
      toHash: entry.toHash,
      startedAt: startedAt.toISOString(),
      finishedAt: null,
      outcome: SwapOutcome.Running,
      reason: null,
      failedStep: null,
      steps: [],
      backupService: null,
      undoOf: entry.undoOf ?? null,
      undoneBy: null,
      ...(entry.origin === undefined ? {} : { origin: entry.origin }),
      requestedBy: entry.requestedBy ?? null,
      ...(entry.reasonCode === undefined ? {} : { reasonCode: entry.reasonCode }),
    };
    await this.save(record);
    return record;
  }

  async save(record: JournalRecord): Promise<void> {
    const target = join(this.directory, `${record.id}.json`);
    const temporary = `${target}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    await chmod(temporary, 0o600);
    await rename(temporary, target);
  }

  async markStep(
    record: JournalRecord,
    step: SwapStepName,
    status: StepStatusName,
    note?: string,
  ): Promise<void> {
    record.steps.push({
      step,
      status,
      at: this.clock.now().toISOString(),
      ...(note === undefined ? {} : { note }),
    });
    await this.save(record);
  }

  async finish(record: JournalRecord, outcome: SwapOutcomeName, reason: string | null): Promise<void> {
    record.outcome = outcome;
    record.reason = reason;
    record.finishedAt = this.clock.now().toISOString();
    await this.save(record);
  }

  async get(id: string): Promise<JournalRecord | undefined> {
    try {
      return journalSchema.parse(JSON.parse(await readFile(join(this.directory, `${id}.json`), "utf8")));
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") {
        return undefined;
      }
      throw error;
    }
  }

  /** Oldest first. */
  async list(): Promise<JournalRecord[]> {
    let names: string[];
    try {
      names = (await readdir(this.directory)).filter((name) => name.endsWith(".json")).sort();
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") {
        return [];
      }
      throw error;
    }
    const records: JournalRecord[] = [];
    for (const name of names) {
      const record = await this.get(name.slice(0, -".json".length));
      if (record !== undefined) {
        records.push(record);
      }
    }
    return records;
  }
}
