// Simulation model: seeded random numbers, fictitious accounts, load profiles and faults. Everything here is
// deterministic given a seed. No file, no network, no clock: the engine and the tests rely on that.

export const MINUTES_PER_DAY = 1440;
export const MINUTES_PER_WEEK = 10_080;
export const FIVE_HOUR_MINUTES = 300;

/** Small seeded generator (mulberry32): the same seed always gives the same sequence. */
export function createRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** A stable 32-bit hash of a text, to derive independent streams from a seed and a name. */
export function hashText(text: string): number {
  let hash = 2_166_136_261;
  for (const character of text) {
    hash ^= character.charCodeAt(0);
    hash = Math.imul(hash, 16_777_619);
  }
  return hash >>> 0;
}

export function streamOf(seed: number, name: string): () => number {
  return createRandom((seed ^ hashText(name)) >>> 0);
}

/** A fictitious account. `size` is the 5 h window size relative to a Max 5x account (units per percentage point). */
export interface AccountSpec {
  readonly id: string;
  readonly class: "work" | "personal";
  readonly plan: string;
  /** Units of work per percentage point of the 5 h window (Max 5x = 5, Max 20x = 20, Pro = 1). */
  readonly size: number;
  /** Week points one 5 h point costs on this account (the real ratio; the tool assumes 0.15 and learns it). */
  readonly weekPerFivePoint: number;
}

export const Profile = {
  /** Weekdays 9:00 to 18:00, one to four agents, a lunch dip; weekends idle. */
  Office: "office",
  /** Random bursts of 3 to 10 agents for 15 to 75 minutes, any hour, over a thin background. */
  Bursts: "bursts",
  /** Light mornings, heavy evenings, idle nights. */
  Evening: "evening",
  /** A constant load around the clock (long batch jobs). */
  Steady: "steady",
} as const;
export type Profile = (typeof Profile)[keyof typeof Profile];
export const PROFILES: readonly Profile[] = Object.values(Profile);

/** Faults and imperfections of the measurement and of the logins. */
export interface FaultSpec {
  /** Minutes the reading lags behind the real usage. */
  readonly measureDelayMinutes: number;
  /** Chance a reading of the active account fails (no sample at all). */
  readonly measureFailChance: number;
  /** Chance per account-day that its login expires; it stays expired for `loginExpiredMinutes`. */
  readonly loginExpiryPerDay: number;
  readonly loginExpiredMinutes: number;
}

export const NO_FAULTS: FaultSpec = {
  measureDelayMinutes: 0,
  measureFailChance: 0,
  loginExpiryPerDay: 0,
  loginExpiredMinutes: 0,
};

export interface ScenarioSpec {
  readonly name: string;
  readonly seed: number;
  readonly days: number;
  readonly accounts: readonly AccountSpec[];
  readonly profile: Profile;
  /** Expected demand over a week as a share of the whole fleet's weekly capacity (1 = the fleet's limit). */
  readonly utilization: number;
  /** Weekly multipliers applied in turn (a heavy week, then a light one); empty = every week alike. */
  readonly weekFactors: readonly number[];
  readonly faults: FaultSpec;
  /** Extra consumption (units) on the account that receives the slot: the context is read again. */
  readonly swapOverheadUnits: number;
}

export function fleetOf(count: number, size = 5, plan = "max5x"): readonly AccountSpec[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `acct-${String.fromCharCode(97 + index)}`,
    class: index % 2 === 0 ? "work" : "personal",
    plan,
    size,
    weekPerFivePoint: 0.15,
  }));
}

/** Units of work one account can do in a week (its week is the binding window at the measured cost). */
export function weeklyCapacityUnits(account: AccountSpec): number {
  return (100 / account.weekPerFivePoint) * account.size;
}

export function fleetWeeklyCapacity(accounts: readonly AccountSpec[]): number {
  return accounts.reduce((sum, account) => sum + weeklyCapacityUnits(account), 0);
}

/** Agents at work at a minute of the week (0 = Monday 00:00), before the random part. */
function shapeOf(profile: Profile, minuteOfWeek: number): number {
  const day = Math.floor(minuteOfWeek / MINUTES_PER_DAY);
  const hour = (minuteOfWeek % MINUTES_PER_DAY) / 60;
  const weekday = day < 5;
  switch (profile) {
    case Profile.Office:
      if (!weekday || hour < 9 || hour >= 18) return 0;
      return hour >= 12 && hour < 13 ? 0.4 : 1;
    case Profile.Evening:
      if (!weekday) return hour >= 20 && hour < 23 ? 0.5 : 0;
      if (hour >= 9 && hour < 12) return 0.4;
      return hour >= 19 && hour < 24 ? 1 : 0;
    case Profile.Steady:
      return 1;
    case Profile.Bursts:
      return 0.15;
  }
}

/**
 * Demand per minute in units of work. The profile gives the shape, the seed the randomness (parallel agents come and
 * go, bursts arrive), and the whole series is scaled so that the expected weekly demand is `utilization` of the
 * fleet's weekly capacity (weeks scaled by `weekFactors`).
 */
export function buildDemand(spec: ScenarioSpec): Float64Array {
  const minutes = spec.days * MINUTES_PER_DAY;
  const random = streamOf(spec.seed, `demand:${spec.profile}`);
  const raw = new Float64Array(minutes);
  let agents = 1;
  let burstLeft = 0;
  let burstAgents = 0;
  for (let minute = 0; minute < minutes; minute += 1) {
    const base = shapeOf(spec.profile, minute % MINUTES_PER_WEEK);
    // Parallelism drifts every so often (about every 45 minutes), between one and four agents.
    if (minute % 45 === 0) agents = 1 + Math.floor(random() * 4);
    if (spec.profile === Profile.Bursts) {
      if (burstLeft === 0 && random() < 3 / MINUTES_PER_DAY) {
        burstLeft = 15 + Math.floor(random() * 61);
        burstAgents = 3 + Math.floor(random() * 8);
      }
      const burst = burstLeft > 0 ? burstAgents : 0;
      if (burstLeft > 0) burstLeft -= 1;
      raw[minute] = (base + burst) * (0.7 + 0.6 * random());
    } else {
      raw[minute] = base === 0 ? 0 : base * agents * (0.7 + 0.6 * random());
    }
  }
  const factors = spec.weekFactors;
  if (factors.length > 0) {
    for (let minute = 0; minute < minutes; minute += 1) {
      const week = Math.floor(minute / MINUTES_PER_WEEK);
      raw[minute] = (raw[minute] ?? 0) * (factors[week % factors.length] ?? 1);
    }
  }
  const total = raw.reduce((sum, value) => sum + value, 0);
  const wanted = spec.utilization * fleetWeeklyCapacity(spec.accounts) * (minutes / MINUTES_PER_WEEK);
  const scale = total === 0 ? 0 : wanted / total;
  for (let minute = 0; minute < minutes; minute += 1) raw[minute] = (raw[minute] ?? 0) * scale;
  return raw;
}

/** Per account, the minute ranges in which its login is expired (the vault copy is dead until the owner logs in). */
export function buildLoginExpiries(spec: ScenarioSpec): ReadonlyMap<string, readonly [number, number][]> {
  const result = new Map<string, [number, number][]>();
  for (const account of spec.accounts) {
    const ranges: [number, number][] = [];
    if (spec.faults.loginExpiryPerDay > 0) {
      const random = streamOf(spec.seed, `login:${account.id}`);
      const chancePerMinute = spec.faults.loginExpiryPerDay / MINUTES_PER_DAY;
      for (let minute = 0; minute < spec.days * MINUTES_PER_DAY; minute += 1) {
        if (random() < chancePerMinute) {
          ranges.push([minute, minute + spec.faults.loginExpiredMinutes]);
          minute += spec.faults.loginExpiredMinutes;
        }
      }
    }
    result.set(account.id, ranges);
  }
  return result;
}

export function isExpiredAt(ranges: readonly [number, number][] | undefined, minute: number): boolean {
  return ranges?.some(([from, to]) => minute >= from && minute < to) ?? false;
}

/** Fixed per-minute draws for the measurement failures: they do not depend on what an algorithm decides. */
export function buildMeasureFailures(spec: ScenarioSpec): Float64Array {
  const random = streamOf(spec.seed, "measure-fail");
  const draws = new Float64Array(spec.days * MINUTES_PER_DAY);
  for (let minute = 0; minute < draws.length; minute += 1) draws[minute] = random();
  return draws;
}

/** Where each account sits at minute 0: its week resets at staggered moments and part of the week is already used. */
export interface InitialState {
  readonly weekResetMinute: number;
  readonly weekUsed: number;
}

export function initialStates(spec: ScenarioSpec): ReadonlyMap<string, InitialState> {
  const random = streamOf(spec.seed, "initial");
  const result = new Map<string, InitialState>();
  spec.accounts.forEach((account, index) => {
    // Resets spread over the week with a seeded jitter, so no two accounts renew together.
    const slot = (index + random() * 0.8) / spec.accounts.length;
    const weekResetMinute = Math.max(60, Math.round(slot * MINUTES_PER_WEEK));
    const elapsed = 1 - weekResetMinute / MINUTES_PER_WEEK;
    const weekUsed = Math.min(95, 100 * spec.utilization * elapsed * (0.7 + 0.6 * random()));
    result.set(account.id, { weekResetMinute, weekUsed });
  });
  return result;
}
