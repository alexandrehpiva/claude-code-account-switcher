import { AppError } from "../app/errors.js";
import { parseSettingValue, SETTINGS, type SettingValue } from "../app/settings.js";
import { ErrorCode } from "../core/error-codes.js";
import { type AutoConfig, autoConfigSchema } from "./auto-config.js";

/** The settings a simulation was run with (`with` in the JSON): key to the value used. */
export type SimulationSettings = Readonly<Record<string, SettingValue>>;

export interface SettingsOverride {
  /** The configuration with the values applied; nothing was written anywhere. */
  readonly apply: (config: AutoConfig) => AutoConfig;
  readonly used: SimulationSettings;
}

/**
 * Turns the `--with key=value` arguments into an in-memory change of the auto configuration, checked exactly like
 * `cca settings set`: the same registry (`SETTINGS`), the same value parser and the same schema. A key that is not
 * in the registry is `unknown-setting`; a value that is not allowed is `invalid-value`. A key given twice keeps the
 * last value. Pure: it reads and writes no file.
 */
export function settingsOverride(pairs: readonly string[]): SettingsOverride {
  const entries = new Map<string, { spec: (typeof SETTINGS)[number]; value: SettingValue }>();
  for (const pair of pairs) {
    const split = pair.indexOf("=");
    if (split < 1) {
      throw new AppError(ErrorCode.InvalidInput, `--with expects key=value, got "${pair}".`);
    }
    const key = pair.slice(0, split);
    const spec = SETTINGS.find((candidate) => candidate.key === key);
    if (spec === undefined) {
      throw new AppError(
        ErrorCode.UnknownSetting,
        `Unknown setting "${key}". See cca settings schema --json.`,
      );
    }
    entries.set(key, { spec, value: parseSettingValue(spec, pair.slice(split + 1)) });
  }
  const apply = (config: AutoConfig): AutoConfig => {
    let next = config;
    for (const [key, { spec, value }] of entries) {
      const written = autoConfigSchema.safeParse(spec.write(next, value));
      if (!written.success) {
        const issue = written.error.issues[0];
        throw new AppError(ErrorCode.InvalidValue, `${key}: ${issue?.message ?? "the value is not allowed"}`);
      }
      next = written.data;
    }
    return next;
  };
  return {
    apply,
    used: Object.fromEntries([...entries].map(([key, { value }]) => [key, value])),
  };
}
