import type { ClockPort } from "../core/types.js";
import type { ClaudeBinary } from "./binaries.js";
import {
  CheckFailure,
  GuardEventType,
  MAX_DIAGNOSTIC_CHARS,
  STATIC_MARKS,
  type StaticMark,
} from "./constants.js";
import type { GuardService } from "./guard-service.js";
import type { VerifiedVersion } from "./guard-state.js";
import type { LabRunner } from "./lab-runner.js";
import type { ScanResult } from "./mark-scanner.js";

export const VersionStatus = {
  /** Já tinha sido verificada com sucesso: saiu rápido, sem ler o binário nem rodar o laboratório. */
  VerifiedBefore: "verified-before",
  /** Verificada agora (marcas e laboratório ok). */
  Verified: "verified",
  /** Falhou agora. */
  Failed: "failed",
  /** Já tinha falhado antes e continua instalada: não repete o laboratório sem `--force`. */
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
  /** Versão que acabou de falhar e pausou a troca (a mais nova entre as que falharam agora). */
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
  /** true = o aviso de pausa promete a autocorreção. */
  readonly willHeal: boolean;
}

export interface CheckOptions {
  /** Refaz todas as versões, inclusive as já verificadas. */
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
    scan = await deps.scan(binary.path, STATIC_MARKS);
  } catch {
    return { failure: CheckFailure.Unreadable, diagnostic: "não consegui ler o binário" };
  }
  if (scan.missing.length > 0) {
    const names = scan.missing.map((mark) => `${mark.id} (${mark.literal}): ${mark.reason}`).join("; ");
    return { failure: CheckFailure.MarkMissing, diagnostic: cut(`marcas ausentes: ${names}`) };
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
 * Checagem do vigia, sem LLM. Versão já verificada com sucesso sai rápido. Versão nova: marcas literais nos bytes
 * do binário e, só se todas existirem, o laboratório com contas fictícias. Resultado em guard.json e events.jsonl;
 * falha pausa a troca automática e avisa uma vez por versão/motivo.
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
    deps.log(`vigia: verificando o Claude Code ${binary.version} (${binary.source})...`);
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
    message: `vigia: ${reports.map((report) => `${report.version}=${report.status}`).join(", ") || "nenhum binário do Claude Code encontrado"}`,
  });

  let noticeSent: boolean | null = null;
  if (worst !== null && worst.failure !== null) {
    noticeSent = await service.pause({
      version: worst.version,
      reason: worst.failure,
      detail: worst.diagnostic ?? "falha sem diagnóstico",
      willHeal: deps.willHeal,
    });
  }
  return { ok, versions: reports, newlyFailedVersion: worst?.version ?? null, noticeSent };
}
