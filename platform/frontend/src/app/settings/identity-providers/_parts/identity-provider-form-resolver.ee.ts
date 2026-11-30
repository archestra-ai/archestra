// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import {
  IdentityProviderFormSchema,
  type IdentityProviderFormValues,
} from "@archestra/shared";
import { zodResolver } from "@hookform/resolvers/zod";
import { get, type Resolver, set } from "react-hook-form";
import {
  findIdentityProviderFieldIssues,
  findIdentityProviderTemplateIssues,
  type StoredIdentityProviderValues,
} from "./identity-provider-form-validation.ee";

/**
 * The identity provider dialogs' validation: the shared schema (the shape the
 * API takes, also the shape of stored providers, so it stays loose) plus the
 * checks only a form can make without breaking stored data.
 *
 * The extra checks run beside the schema instead of as refinements of it: a
 * refinement is skipped while any field fails its own type, which would bring
 * the old "one error per save" back.
 */
export function identityProviderFormResolver(options?: {
  /** The provider being edited; omit on create. */
  stored?: StoredIdentityProviderValues | null;
}): Resolver<IdentityProviderFormValues> {
  // oxlint-disable-next-line typescript/no-explicit-any -- Version mismatch between @hookform/resolvers and Zod
  const schemaResolver = zodResolver(IdentityProviderFormSchema as any);
  return async (values, context, resolverOptions) => {
    const result = await schemaResolver(values, context, resolverOptions);
    const issues = [
      ...findIdentityProviderFieldIssues(values, options?.stored),
      ...(await findIdentityProviderTemplateIssues(values, options?.stored)),
    ];
    if (issues.length === 0) return result;

    const errors = { ...result.errors };
    for (const issue of issues) {
      // The schema's own message for a field ("Provider ID is required") wins.
      if (get(errors, issue.path)) continue;
      set(errors, issue.path, { type: "validate", message: issue.message });
    }
    return { values: {}, errors };
  };
}
