import type { AccountId, AccountRecord, Choice, Reservation, UsageSample } from "../core/types.js";
import { DEFAULT_TIME_ZONE, formatInstantPt } from "../meter/time.js";
import { blockState, headroomPercent, nextReset } from "../meter/usage-math.js";
import { checkFolderPolicy } from "./policy-engine.js";
import type { Policy } from "./schema.js";

/** `interactive` = o dono está esperando (ignora reserva de outro, com aviso); `background` = respeita a reserva. */
export const Urgency = {
  Background: "background",
  Interactive: "interactive",
} as const;
export type Urgency = (typeof Urgency)[keyof typeof Urgency];
export const URGENCIES: readonly Urgency[] = Object.values(Urgency);

export interface ChooseInput {
  readonly folder: string;
  readonly urgency: Urgency;
  /** Quem está pedindo; uma reserva do próprio titular não conta contra ele. */
  readonly holder?: string;
  readonly accounts: readonly AccountRecord[];
  readonly usage: ReadonlyMap<AccountId, UsageSample>;
  readonly policy: Policy;
  readonly reservations: readonly Reservation[];
  readonly now: Date;
  readonly userHome: string;
  readonly timeZone?: string;
}

/**
 * Escolhe a conta para uma pasta de trabalho. Pura (sem disco nem relógio próprio).
 * Exclui: bloqueada até o reset, fora da política, duplicada de outra conta já considerada e reservada por outro
 * titular (em `background`). Ordena por folga (menor uso na janela mais apertada) e desempata pelo reset mais próximo.
 * Conta sem medição entra por último, com aviso.
 */
export function chooseAccount(input: ChooseInput): Choice {
  const zone = input.timeZone ?? DEFAULT_TIME_ZONE;
  const excluded: { accountId: AccountId; reason: string }[] = [];
  const surviving: { account: AccountRecord; notes: string[] }[] = [];

  for (const account of input.accounts) {
    const verdict = checkFolderPolicy(input.policy, input.folder, account, input.userHome);
    if (!verdict.allowed) {
      excluded.push({ accountId: account.id, reason: verdict.reason });
      continue;
    }
    const sample = input.usage.get(account.id);
    const block = sample ? blockState(sample, input.now) : { blocked: false, until: null };
    if (block.blocked) {
      excluded.push({
        accountId: account.id,
        reason: block.until
          ? `Bloqueada por limite de uso até ${formatInstantPt(block.until, zone)}.`
          : "Bloqueada por limite de uso, sem horário de volta conhecido.",
      });
      continue;
    }
    const notes: string[] = [verdict.reason];
    const reservation = reservationHeldByOther(account, input);
    if (reservation) {
      const until = formatInstantPt(reservation.expiresAt, zone);
      if (input.urgency === Urgency.Background) {
        excluded.push({
          accountId: account.id,
          reason: `Reservada por ${reservation.holder} até ${until} (${reservation.reason || "sem motivo informado"}); trabalho em segundo plano espera.`,
        });
        continue;
      }
      notes.push(
        `Aviso: reservada por ${reservation.holder} até ${until}; usada mesmo assim porque é urgente.`,
      );
    }
    surviving.push({ account, notes });
  }

  // Mesma conta real em pastas diferentes conta uma vez: fica a primeira que sobrou; as outras saem.
  const seenHashes = new Map<string, AccountId>();
  const unique = surviving.filter(({ account }) => {
    if (account.accountHash === null) return true;
    const first = seenHashes.get(account.accountHash);
    if (first === undefined) {
      seenHashes.set(account.accountHash, account.id);
      return true;
    }
    excluded.push({
      accountId: account.id,
      reason: `É a mesma conta real de ${first}; ela conta uma vez só.`,
    });
    return false;
  });

  const ranking = unique
    .map(({ account, notes }) => {
      const sample = input.usage.get(account.id);
      const headroom = sample ? headroomPercent(sample, input.now) : null;
      const reset = sample ? nextReset(sample, input.now) : null;
      const extra =
        headroom === null
          ? "Uso não medido; vai para o fim da fila."
          : `Folga de ${Math.round(headroom)}% na janela mais apertada.`;
      return {
        accountId: account.id,
        score: headroom ?? 0,
        measured: headroom !== null,
        reset,
        notes: [...notes, extra],
      };
    })
    .sort(compareCandidates);

  return {
    accountId: ranking[0]?.accountId ?? null,
    ranking: ranking.map(({ accountId, score, notes }) => ({ accountId, score, notes })),
    excluded,
  };
}

/** Reserva vigente de outro titular, valendo também para as contas duplicadas (a mesma conta real). */
function reservationHeldByOther(account: AccountRecord, input: ChooseInput): Reservation | undefined {
  const sameRealAccount = (other: AccountRecord): boolean =>
    other.id === account.id || (account.accountHash !== null && other.accountHash === account.accountHash);
  return input.reservations.find(
    (reservation) =>
      Date.parse(reservation.expiresAt) > input.now.getTime() &&
      reservation.holder !== input.holder &&
      input.accounts.some((other) => other.id === reservation.accountId && sameRealAccount(other)),
  );
}

interface RankedCandidate {
  readonly score: number;
  readonly measured: boolean;
  readonly reset: Date | null;
}

function compareCandidates(a: RankedCandidate, b: RankedCandidate): number {
  if (a.measured !== b.measured) return a.measured ? -1 : 1;
  if (a.score !== b.score) return b.score - a.score;
  const aReset = a.reset?.getTime() ?? Number.POSITIVE_INFINITY;
  const bReset = b.reset?.getTime() ?? Number.POSITIVE_INFINITY;
  return aReset - bReset;
}
