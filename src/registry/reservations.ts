import { z } from "zod";
import type { AccountId, ClockPort, Reservation } from "../core/types.js";
import { readJsonIfExists, withFileLock, writeJsonAtomic } from "./atomic-file.js";
import { UserFacingError } from "./user-error.js";

/** Titulares conhecidos de uma reserva (ver `Reservation.holder`). */
export const ReservationHolder = {
  OwnerSession: "owner-session",
  Assistant: "assistant",
  Launcher: "launcher",
} as const;
export type ReservationHolder = (typeof ReservationHolder)[keyof typeof ReservationHolder];
export const RESERVATION_HOLDERS: readonly ReservationHolder[] = Object.values(ReservationHolder);

const reservationSchema = z.strictObject({
  accountId: z.string().min(1),
  holder: z.string().min(1),
  reason: z.string(),
  expiresAt: z.iso.datetime({ offset: true }),
});

const reservationsFileSchema = z.strictObject({
  version: z.literal(1),
  reservations: z.array(reservationSchema),
});

type ReservationsFile = z.infer<typeof reservationsFileSchema>;

/** Conflito: a conta já está reservada por outro titular. Texto pronto para o dono. */
export class ReservationConflictError extends UserFacingError {
  constructor(
    readonly accountId: AccountId,
    readonly holder: string,
    readonly expiresAt: string,
  ) {
    super(`A conta ${accountId} já está reservada por ${holder} até ${expiresAt}.`);
  }
}

export interface ReserveInput {
  readonly accountId: AccountId;
  readonly holder: string;
  readonly reason: string;
  readonly ttlMs: number;
}

export class ReservationStore {
  constructor(
    private readonly file: string,
    private readonly clock: ClockPort,
  ) {}

  /** Reservas vigentes. As vencidas somem do arquivo na própria leitura. */
  async list(): Promise<Reservation[]> {
    return withFileLock(this.file, async () => {
      const current = await this.read();
      const active = this.dropExpired(current.reservations);
      if (active.length !== current.reservations.length) await this.write(active);
      return active;
    });
  }

  /** Reserva a conta. Mesmo titular renova; outro titular com reserva vigente gera conflito. */
  async reserve(input: ReserveInput): Promise<Reservation> {
    return withFileLock(this.file, async () => {
      const active = this.dropExpired((await this.read()).reservations);
      const other = active.find(
        (entry) => entry.accountId === input.accountId && entry.holder !== input.holder,
      );
      if (other) throw new ReservationConflictError(other.accountId, other.holder, other.expiresAt);
      const reservation: Reservation = {
        accountId: input.accountId,
        holder: input.holder,
        reason: input.reason,
        expiresAt: new Date(this.clock.now().getTime() + input.ttlMs).toISOString(),
      };
      const rest = active.filter((entry) => entry.accountId !== input.accountId);
      await this.write([...rest, reservation]);
      return reservation;
    });
  }

  /** Libera a reserva. Com `holder`, só libera se for dele. Devolve se havia algo a liberar. */
  async release(accountId: AccountId, holder?: string): Promise<boolean> {
    return withFileLock(this.file, async () => {
      const current = await this.read();
      const active = this.dropExpired(current.reservations);
      const target = active.find((entry) => entry.accountId === accountId);
      if (target === undefined) {
        if (active.length !== current.reservations.length) await this.write(active);
        return false;
      }
      if (holder !== undefined && target.holder !== holder) {
        throw new ReservationConflictError(target.accountId, target.holder, target.expiresAt);
      }
      await this.write(active.filter((entry) => entry.accountId !== accountId));
      return true;
    });
  }

  private dropExpired(reservations: readonly Reservation[]): Reservation[] {
    const now = this.clock.now().getTime();
    return reservations.filter((entry) => Date.parse(entry.expiresAt) > now);
  }

  private async read(): Promise<ReservationsFile> {
    let raw: unknown;
    try {
      raw = await readJsonIfExists(this.file);
    } catch {
      throw new UserFacingError("O reservations.json não é um JSON válido. Não mexi nele.");
    }
    if (raw === undefined) return { version: 1, reservations: [] };
    const parsed = reservationsFileSchema.safeParse(raw);
    if (!parsed.success)
      throw new UserFacingError("O reservations.json tem formato inesperado. Não mexi nele.");
    return parsed.data;
  }

  private async write(reservations: readonly Reservation[]): Promise<void> {
    await writeJsonAtomic(this.file, { version: 1, reservations });
  }
}
