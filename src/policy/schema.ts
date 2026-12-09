import { z } from "zod";
import type { AccountClass } from "../core/types.js";
import { accountClassSchema } from "../registry/schema.js";

/** Who may use the folder: accounts of one of the classes OR with one of the ids. Empty = nobody. */
const allowedSchema = z.strictObject({
  classes: z.array(accountClassSchema).default([]),
  ids: z.array(z.string().min(1)).default([]),
});

const folderRuleSchema = z.strictObject({
  /** Working-folder glob (`**` = several levels). `~/` stands for the user's home. The first matching rule wins. */
  glob: z.string().min(1),
  allowed: allowedSchema,
  note: z.string().optional(),
});

export const policySchema = z.strictObject({
  version: z.literal(1),
  /** Applies to folders that no rule covers. */
  defaultAllowed: allowedSchema,
  folderRules: z.array(folderRuleSchema),
});

export type Policy = z.infer<typeof policySchema>;
export type FolderRule = Policy["folderRules"][number];
export type Allowed = Policy["defaultAllowed"];

const ALL_CLASSES: readonly AccountClass[] = ["work", "personal"];

/**
 * Default proposal, used only while no `policy.json` exists: folders under a `work/` directory accept only `work`
 * class accounts; every other folder accepts any account.
 */
export const PROPOSED_POLICY: Policy = {
  version: 1,
  defaultAllowed: { classes: [...ALL_CLASSES], ids: [] },
  folderRules: [
    {
      glob: "**/work/**",
      allowed: { classes: ["work"], ids: [] },
      note: "Work folders only accept work accounts.",
    },
  ],
};
