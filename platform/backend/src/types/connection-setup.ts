import { SupportedProvidersSchema } from "@archestra/shared";
import { ConnectResultDetailsSchema } from "@archestra/shared/connect";
import { INSTALLER_CLIENT_IDS } from "@archestra/shared/connection-setup";
import { createInsertSchema, createSelectSchema } from "drizzle-zod";
import { z } from "zod";
import { schema } from "@/database/schema";

export { CONNECTION_SETUP_MAX_SKILLS } from "@archestra/shared/connection-setup";

/**
 * Clients whose setup can be fully scripted. n8n and "Any Client" stay on the
 * manual instructions flow and are deliberately absent.
 */
export const ConnectionSetupClientIdSchema = z.enum(INSTALLER_CLIENT_IDS);

export type ConnectionSetupClientId = z.infer<
  typeof ConnectionSetupClientIdSchema
>;

/**
 * How the script authenticates LLM-proxy traffic. "provider-key" is
 * passthrough: the script only rewires the base URL and the user keeps using
 * their own provider credentials. "virtual-key" injects an auto-provisioned
 * personal virtual key.
 */
export const ConnectionSetupProxyAuthSchema = z.enum([
  "native-session",
  "provider-key",
  "virtual-key",
  "primary-providers",
]);

export type ConnectionSetupProxyAuth = z.infer<
  typeof ConnectionSetupProxyAuthSchema
>;

/**
 * Target OS for the generated setup script. macOS and Linux share the bash
 * renderer (`curl | bash`); Windows gets a PowerShell renderer (`irm | iex`).
 * Persisted on the setup row so the one-time script GET renders the variant the
 * user saw when they copied the command.
 */
export const ConnectionSetupPlatformSchema = z.enum([
  "macos",
  "linux",
  "windows",
]);

export type ConnectionSetupPlatform = z.infer<
  typeof ConnectionSetupPlatformSchema
>;

/**
 * What a setup keeps of the `archestra` program's reports
 * (`connection_setups.connect_result`): the parts of the setup with their
 * states and the gateway sign-in, as the latest report that carried each,
 * how to sign in by hand, from the plan the program redeemed, and whether
 * the program took the setup off its computer and kept it to connect again.
 */
export const ConnectionSetupResultSchema = z.object({
  /** How to sign in to the MCP gateway by hand. */
  signInHowTo: z.string().max(2000).optional(),
  parts: ConnectResultDetailsSchema.shape.parts,
  signIn: ConnectResultDetailsSchema.shape.signIn,
  /** When the program last reported the setup. */
  reportedAt: z.iso.datetime().optional(),
  /**
   * When the program reported the setup as disconnected on its computer;
   * null once it is connected again.
   */
  disconnectedAt: z.iso.datetime().nullable().optional(),
});

export type ConnectionSetupResult = z.infer<typeof ConnectionSetupResultSchema>;

/**
 * A stored result as this version knows it. A later version may store parts,
 * states or fields that this one does not know: those are left out, and the
 * rest is kept. Null when nothing of it is known.
 */
export function readConnectionSetupResult(
  stored: unknown,
): ConnectionSetupResult | null {
  if (typeof stored !== "object" || stored === null || Array.isArray(stored))
    return null;
  const value = stored as Record<string, unknown>;
  const known = <T>(field: z.ZodType<T>, raw: unknown) => {
    const parsed = field.safeParse(raw);
    return parsed.success && parsed.data !== undefined ? parsed.data : null;
  };
  const shape = ConnectionSetupResultSchema.shape;
  const parts = Array.isArray(value.parts)
    ? value.parts
        .flatMap((part) => known(RESULT_PART_SCHEMA, part) ?? [])
        .slice(0, RESULT_PARTS_MAX)
    : [];
  const signInHowTo = known(shape.signInHowTo, value.signInHowTo);
  const signIn = known(shape.signIn, value.signIn);
  const reportedAt = known(shape.reportedAt, value.reportedAt);
  const disconnectedAt = known(shape.disconnectedAt, value.disconnectedAt);
  const result: ConnectionSetupResult = {
    ...(signInHowTo !== null ? { signInHowTo } : {}),
    ...(parts.length > 0 ? { parts } : {}),
    ...(signIn !== null ? { signIn } : {}),
    ...(reportedAt !== null ? { reportedAt } : {}),
    ...(disconnectedAt !== null ? { disconnectedAt } : {}),
  };
  return Object.keys(result).length > 0 ? result : null;
}

export const SelectConnectionSetupSchema = createSelectSchema(
  schema.connectionSetupsTable,
).extend({
  clientId: ConnectionSetupClientIdSchema,
  provider: SupportedProvidersSchema.nullable(),
  proxyAuth: ConnectionSetupProxyAuthSchema,
  platform: ConnectionSetupPlatformSchema,
  /** Read it with `readConnectionSetupResult`. */
  connectResult: z.unknown(),
});

export const InsertConnectionSetupSchema = createInsertSchema(
  schema.connectionSetupsTable,
)
  .omit({
    id: true,
    createdAt: true,
    consumedAt: true,
    skillShareLinkId: true,
    connectResult: true,
  })
  .extend({
    clientId: ConnectionSetupClientIdSchema,
    provider: SupportedProvidersSchema.nullable().optional(),
    proxyAuth: ConnectionSetupProxyAuthSchema.optional(),
    platform: ConnectionSetupPlatformSchema.optional(),
  });

export type ConnectionSetup = z.infer<typeof SelectConnectionSetupSchema>;
export type InsertConnectionSetup = z.infer<typeof InsertConnectionSetupSchema>;

// ===

/** One part of a stored result. */
const RESULT_PART_SCHEMA =
  ConnectResultDetailsSchema.shape.parts.unwrap().element;

/** As many parts as one report carries. */
const RESULT_PARTS_MAX = 16;
