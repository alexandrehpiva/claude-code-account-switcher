import { z } from "zod";
import type { AccountId, ClockPort, Reservation } from "../core/types.js";
import { readJsonIfExists, withFileLock, writeJsonAtomic } from "./atomic-file.js";
import { UserFacingError } from "./user-error.js";

/** Known holders of a reservation (see `Reservation.holder`). */
export const ReservationHolder = {
  /** Your own interactive session. */
  User: "user",
  /** An automated agent turn. */
  Agent: "agent",
  Launcher: "launcher",
} as const;
export type ReservationHolder = (typeof ReservationHolder)[keyof typeof ReservationHolder];
export const RESERVATION_HOLDERS: readonly ReservationHolder[] = Object.values(ReservationHolder);

/** Holder names stored by earlier versions, mapped to the current ones when a file is loaded. */
const LEGACY_HOLDERS: Readonly<Record<string, string>> = {
  "owner-session": ReservationHolder.User,
  assistant: ReservationHolder.Agent,
};

export function normalizeHolder(holder: string): string {
  return LEGACY_HOLDERS[holder] ?? holder;
}

const reservationSchema = z.strictObject({
  accountId: z.string().min(1),
  holder: z.string().min(1).transform(normalizeHolder),
  reason: z.string(),
  expiresAt: z.iso.datetime({ offset: true }),
});

const reservationsFileSchema = z.strictObject({
  version: z.literal(1),
  reservations: z.array(reservationSchema),
});

type ReservationsFile = z.infer<typeof reservationsFileSchema>;

/** Conflict: the account is already reserved by another holder. The message is ready to show to the user. */
export class ReservationConflictError extends UserFacingError {
  constructor(
    readonly accountId: AccountId,
    readonly holder: string,
    readonly expiresAt: string,
  ) {
    super(`Account ${accountId} is already reserved by ${holder} until ${expiresAt}.`);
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

  /** Active reservations. Expired ones are removed from the file on read. */
  async list(): Promise<Reservation[]> {
    return withFileLock(this.file, async () => {
      const current = await this.read();
      const active = this.dropExpired(current.reservations);
      if (active.length !== current.reservations.length) await this.write(active);
      return active;
    });
  }

  /** Reserves the account. The same holder renews; another holder with an active reservation causes a conflict. */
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

  /** Releases the reservation. With `holder`, it only releases if it belongs to that holder. Returns whether there was anything to release. */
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
      throw new UserFacingError("reservations.json is not valid JSON. It was left untouched.");
    }
    if (raw === undefined) return { version: 1, reservations: [] };
    const parsed = reservationsFileSchema.safeParse(raw);
    if (!parsed.success)
      throw new UserFacingError("reservations.json has an unexpected format. It was left untouched.");
    return parsed.data;
  }

  private async write(reservations: readonly Reservation[]): Promise<void> {
    await writeJsonAtomic(this.file, { version: 1, reservations });
  }
}
