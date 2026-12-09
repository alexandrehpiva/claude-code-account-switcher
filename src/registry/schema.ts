import { z } from "zod";
import type { AccountRecord, Registry } from "../core/types.js";

export const accountClassSchema = z.enum(["work", "personal"]);

/** `strictObject`: any extra field (for example a full email pasted by hand) invalidates the file. */
export const accountRecordSchema = z.strictObject({
  id: z.string().min(1),
  label: z.string().min(1),
  configDir: z.string().min(1).nullable(),
  accountHash: z
    .string()
    .regex(/^[0-9a-f]{6}$/)
    .nullable(),
  orgName: z.string().nullable(),
  orgType: z.string().nullable(),
  plan: z.string().nullable(),
  emailMasked: z.string().nullable(),
  hasExtraUsage: z.boolean().nullable(),
  class: accountClassSchema,
  vaulted: z.boolean(),
});

export const duplicateGroupSchema = z.strictObject({
  accountHash: z.string(),
  accountIds: z.array(z.string().min(1)).min(2),
});

/**
 * The `accounts.json` file. Besides `Registry`, it stores the optional `duplicateGroups`: groups of accounts with the
 * same `accountHash`, marked on disk so other tools can read them without recomputing.
 */
export const registryFileSchema = z.strictObject({
  version: z.literal(1),
  accounts: z.array(accountRecordSchema),
  duplicateGroups: z.array(duplicateGroupSchema).optional(),
});

export interface DuplicateGroup {
  readonly accountHash: string;
  readonly accountIds: readonly string[];
}

export interface RegistryFile extends Registry {
  readonly duplicateGroups?: readonly DuplicateGroup[];
}

// Ensures at compile time that the schema produces the shared contract.
export const assertAccountContract = (account: z.infer<typeof accountRecordSchema>): AccountRecord => account;
