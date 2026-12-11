// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { z } from "zod";

/**
 * Raw `return_mode`, `return_label`, `return_schema`, and `no_return` fields
 * the model emitted on a native spawn tool call before the proxy stripped them
 * for the client wire. Restored onto replayed provider history so the model
 * sees the exact arguments it authored.
 */
export const InlineSpawnReturnFieldsSchema = z
  .object({
    return_mode: z.unknown().optional(),
    return_label: z.unknown().optional(),
    return_schema: z.unknown().optional(),
    no_return: z.unknown().optional(),
  })
  .strict();

export type InlineSpawnReturnFields = z.infer<
  typeof InlineSpawnReturnFieldsSchema
>;
