import { Platform, type PlatformName } from "../core/platform.js";
import type { ClockPort } from "../core/types.js";
import type { ClaudeBinary } from "./binaries.js";
import {
  CheckFailure,
  GuardEventType,
  MAX_DIAGNOSTIC_CHARS,
  marksFor,
  type StaticMark,
} from "./constants.js";
import type { GuardService } from "./guard-service.js";
import type { VerifiedVersion } from "./guard-state.js";
import type { LabRunner } from "./lab-runner.js";
import type { ScanResult } from "./mark-scanner.js";

export const VersionStatus = {
  /** Already verified successfully: returned quickly, without reading the binary or running the lab. */
  VerifiedBefore: "verified-before",
  /** Verified now (marks and lab ok). */
  Verified: "verified",
  /** Failed now. */
  Failed: "failed",
  /** Failed before and is still installed: the lab is not repeated without `--force`. */
  FailedBefore: "failed-before",
} as const;
export type VersionStatus = (typeof VersionStatus)[keyof typeof VersionStatus];

export interface VersionReport {
  readonly version: string;
  readonly source: ClaudeBinary["source"];
  readonly status: VersionStatus;
  readonly failure: CheckFailure | null;
  readonly diagnostic: string | null;
}

export interface CheckReport {
  readonly ok: boolean;
  readonly versions: readonly VersionReport[];
  /** Version that just failed and paused the swap (the newest among those that failed now). */
  readonly newlyFailedVersion: string | null;
  readonly noticeSent: boolean | null;
}

export interface CheckDeps {
  readonly service: GuardService;
  readonly clock: ClockPort;
  readonly discover: () => Promise<readonly ClaudeBinary[]>;
  readonly scan: (file: string, marks: readonly StaticMark[]) => Promise<ScanResult>;
  readonly lab: LabRunner;
  readonly log: (line: string) => void;
  /** true = the pause notification promises self-heal. */
  readonly willHeal: boolean;
  /** Selects the marks that apply (the Keychain ones are macOS only). Default: macOS. */
  readonly platform?: PlatformName;
}

export interface CheckOptions {
  /** Redoes all versions, including the ones already verified. */
  readonly force?: boolean;
}

function cut(text: string): string {
  return text.slice(0, MAX_DIAGNOSTIC_CHARS);
}

async function verify(
  binary: ClaudeBinary,
  deps: CheckDeps,
): Promise<{ failure: CheckFailure | null; diagnostic: string | null }> {
  let scan: ScanResult;
  try {
    scan = await deps.scan(binary.path, marksFor(deps.platform ?? Platform.Macos));
  } catch {
    return { failure: CheckFailure.Unreadable, diagnostic: "could not read the binary" };
  }
  if (scan.missing.length > 0) {
    const names = scan.missing.map((mark) => `${mark.id} (${mark.literal}): ${mark.reason}`).join("; ");
    return { failure: CheckFailure.MarkMissing, diagnostic: cut(`missing marks: ${names}`) };
  }
  const lab = await deps.lab.run(binary);
  if (!lab.ok) {
    const failed = lab.steps.filter((step) => !step.ok);
    const text = failed.map((step) => `${step.script}: ${step.tail}`).join("\n---\n");
    return { failure: CheckFailure.LabFailed, diagnostic: cut(text) };
  }
  return { failure: null, diagnostic: null };
}

/**
 * Guard check, no LLM. A version already verified successfully returns quickly. A new version: literal marks in the
 * binary's bytes and, only if all of them exist, the lab with fictional accounts. Result goes to guard.json and
 * events.jsonl; a failure pauses auto-swap and notifies once per version/reason.
 */
export async function runGuardCheck(deps: CheckDeps, options: CheckOptions = {}): Promise<CheckReport> {
  const { service, clock } = deps;
  const binaries = await deps.discover();
  const state = await service.store.load();
  const verified: Record<string, VerifiedVersion> = { ...state.verified };
  const reports: VersionReport[] = [];

  for (const binary of binaries) {
    const known = state.verified[binary.version];
    if (known !== undefined && options.force !== true) {
      reports.push({
        version: binary.version,
        source: binary.source,
        status: known.ok ? VersionStatus.VerifiedBefore : VersionStatus.FailedBefore,
        failure: known.failure,
        diagnostic: known.diagnostic,
      });
      continue;
    }
    deps.log(`guard: checking Claude Code ${binary.version} (${binary.source})...`);
    const result = await verify(binary, deps);
    verified[binary.version] = {
      at: clock.now().toISOString(),
      ok: result.failure === null,
      source: binary.source,
      failure: result.failure,
      diagnostic: result.diagnostic,
    };
    reports.push({
      version: binary.version,
      source: binary.source,
      status: result.failure === null ? VersionStatus.Verified : VersionStatus.Failed,
      failure: result.failure,
      diagnostic: result.diagnostic,
    });
  }

  const ok = reports.every(
    (report) => report.status === VersionStatus.Verified || report.status === VersionStatus.VerifiedBefore,
  );
  const latest = await service.store.load();
  await service.store.save({
    ...latest,
    verified,
    lastCheck: { at: clock.now().toISOString(), ok, versions: binaries.map((binary) => binary.version) },
  });

  const newlyFailed = reports.filter((report) => report.status === VersionStatus.Failed);
  const worst = newlyFailed.at(-1) ?? null;
  await service.record({
    type: GuardEventType.Check,
    action: ok ? "ok" : "failed",
    reason: worst?.failure ?? null,
    claudeVersion: worst?.version ?? binaries.at(-1)?.version ?? null,
    message: `guard: ${reports.map((report) => `${report.version}=${report.status}`).join(", ") || "no Claude Code binary found"}`,
  });

  let noticeSent: boolean | null = null;
  if (worst !== null && worst.failure !== null) {
    noticeSent = await service.pause({
      version: worst.version,
      reason: worst.failure,
      detail: worst.diagnostic ?? "failure without a diagnostic",
      willHeal: deps.willHeal,
    });
  }
  return { ok, versions: reports, newlyFailedVersion: worst?.version ?? null, noticeSent };
}
