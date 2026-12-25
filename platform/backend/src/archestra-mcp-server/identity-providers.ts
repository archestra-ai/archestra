import {
  TOOL_GET_IDENTITY_PROVIDER_SHORT_NAME,
  TOOL_LIST_IDENTITY_PROVIDERS_SHORT_NAME,
} from "@archestra/shared";
import { z } from "zod";
import {
  defineArchestraTool,
  defineArchestraTools,
  errorResult,
  structuredSuccessResult,
} from "./helpers";
import { callService, NO_CALLER_MESSAGE, toolCaller } from "./service-call";

// === Constants ===

const SECRET_NOTE =
  "Client secrets, private keys and other credentials are removed; configuredSecretPaths names the ones that are set. Changing a provider stays on the Identity Providers page.";

// === Exports ===

const registry = defineArchestraTools([
  defineArchestraTool({
    shortName: TOOL_LIST_IDENTITY_PROVIDERS_SHORT_NAME,
    title: "List Identity Providers",
    description: `List the organization's single sign-on identity providers (OIDC and SAML) with their configuration, role mapping and team sync settings. ${SECRET_NOTE} Requires the identityProvider:read permission.`,
    schema: z.object({}).strict(),
    async handler({ context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("listing identity providers", async () => {
        const { listIdentityProviders } = await identityProviderReads();
        return structuredSuccessResult({
          providers: await listIdentityProviders(caller.organizationId),
        });
      });
    },
  }),
  defineArchestraTool({
    shortName: TOOL_GET_IDENTITY_PROVIDER_SHORT_NAME,
    title: "Get Identity Provider",
    description: `Read one single sign-on identity provider by its ID. ${SECRET_NOTE} Requires the identityProvider:read permission.`,
    schema: z.object({ id: z.string().min(1) }).strict(),
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("reading the identity provider", async () => {
        const { getIdentityProvider } = await identityProviderReads();
        return structuredSuccessResult(
          await getIdentityProvider({
            id: args.id,
            organizationId: caller.organizationId,
          }),
        );
      });
    },
  }),
] as const);

export const toolEntries = registry.toolEntries;
export const tools = registry.tools;

// === Internal helpers ===

// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
/** The identity provider reads, loaded at call time like the routes' module. */
function identityProviderReads() {
  // oxlint-disable-next-line no-restricted-imports -- dual-licensed at request time, as the identity provider routes are
  return import("@/services/identity-provider-read.ee");
}
// SPDX-SnippetEnd
