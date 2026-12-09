import { readJsonIfExists, withFileLock, writeJsonAtomic } from "../registry/atomic-file.js";
import { UserFacingError } from "../registry/user-error.js";
import { type Policy, PROPOSED_POLICY, policySchema } from "./schema.js";

export class PolicyError extends UserFacingError {}

export interface LoadedPolicy {
  readonly policy: Policy;
  /** true = there is no policy.json; the default proposal is in effect and has not been confirmed by the user. */
  readonly isProposal: boolean;
}

export class PolicyStore {
  constructor(private readonly file: string) {}

  async load(): Promise<LoadedPolicy> {
    let raw: unknown;
    try {
      raw = await readJsonIfExists(this.file);
    } catch {
      throw new PolicyError("policy.json is not valid JSON. It was left untouched.");
    }
    if (raw === undefined) return { policy: PROPOSED_POLICY, isProposal: true };
    const parsed = policySchema.safeParse(raw);
    if (!parsed.success) {
      const where = parsed.error.issues
        .slice(0, 3)
        .map((issue) => issue.path.join(".") || "(root)")
        .join(", ");
      throw new PolicyError(
        `policy.json has an unexpected format (fields: ${where}). It was left untouched.`,
      );
    }
    return { policy: parsed.data, isProposal: false };
  }

  /**
   * Saves the policy. Returns false (touching nothing) if the file already exists and `force` was not requested.
   * The check and the write happen under the same file lock.
   */
  async init(policy: Policy, force: boolean): Promise<boolean> {
    return withFileLock(this.file, async () => {
      if (!force && (await readJsonIfExists(this.file).catch(() => ({}))) !== undefined) return false;
      await writeJsonAtomic(this.file, policy);
      return true;
    });
  }
}
