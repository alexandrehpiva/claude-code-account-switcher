import { z } from "zod";
import type { AccountRecord, Registry } from "../core/types.js";

export const accountClassSchema = z.enum(["work", "personal"]);

/** `strictObject`: qualquer campo extra (por exemplo um e-mail completo colado à mão) invalida o arquivo. */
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
 * Arquivo `accounts.json`. Além de `Registry`, guarda `duplicateGroups` (opcional): grupos de contas com o mesmo
 * `accountHash`, marcados no disco para o assistente ler sem recalcular.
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

// Garante em tempo de compilação que o schema produz o contrato compartilhado.
export const assertAccountContract = (account: z.infer<typeof accountRecordSchema>): AccountRecord => account;
