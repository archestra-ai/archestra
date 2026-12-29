import { z } from "zod";

/**
 * A named node placement the deployment operator declares (Helm
 * `archestra.orchestrator.kubernetes.nodePlacements`). An Environment picks
 * one by name; its Agent Runtime and MCP server pods then run on the nodes
 * the placement selects.
 *
 * In a file of its own because config.ts parses it, and the other type
 * modules load the database, which loads config.ts.
 */
export const NodePlacementSchema = z
  .object({
    name: z
      .string()
      .max(63)
      .regex(
        /^[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?$/,
        "must start and end with a letter or number, and hold only letters, numbers, dots, dashes and underscores",
      ),
    /**
     * Applied verbatim as the pod's nodeSelector, with one matching
     * NoSchedule toleration per entry.
     */
    nodeSelector: z
      .record(z.string().min(1), z.string().min(1))
      .refine((selector) => Object.keys(selector).length > 0, {
        message: "must hold at least one label",
      }),
    /** RuntimeClass for the pods, such as `gvisor`. Unset keeps the default runtime. */
    runtimeClassName: z.string().min(1).optional(),
    /** Whether a privileged Agent Runtime run may land on these nodes. */
    allowPrivileged: z.boolean().default(false),
  })
  .strict();

export type NodePlacement = z.infer<typeof NodePlacementSchema>;
