// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import type { HookEndpointContext } from "@better-auth/core";
import { APIError } from "better-auth";
import { enterpriseTier } from "@/enterprise-tier";
import logger from "@/logging";
import IdentityProviderModel from "@/models/identity-provider.ee";
import MemberModel from "@/models/member";

export function withSsoTierAdmission(
  ctx: HookEndpointContext,
  internalAdapter: InternalAdapter,
  providerId?: string,
): InternalAdapter | undefined {
  if (!ctx.request || !providerId) return;

  const createOAuthUser: InternalAdapter["createOAuthUser"] = async (
    ...args
  ) => {
    if (enterpriseTier.isCoreActive()) {
      return internalAdapter.createOAuthUser(...args);
    }
    return rejectNewSsoUser(providerId);
  };
  const createUser: InternalAdapter["createUser"] = async (...args) => {
    if (enterpriseTier.isCoreActive()) {
      return internalAdapter.createUser(...args);
    }
    return rejectNewSsoUser(providerId);
  };
  const linkAccount: InternalAdapter["linkAccount"] = async (...args) => {
    await assertExistingSsoMember(providerId, args[0].userId);
    return internalAdapter.linkAccount(...args);
  };
  const createSession: InternalAdapter["createSession"] = async (...args) => {
    await assertExistingSsoMember(providerId, args[0]);
    return internalAdapter.createSession(...args);
  };

  return {
    ...internalAdapter,
    createOAuthUser,
    createUser,
    linkAccount,
    createSession,
  };
}

type InternalAdapter = HookEndpointContext["context"]["internalAdapter"];

async function assertExistingSsoMember(providerId: string, userId: string) {
  if (enterpriseTier.isCoreActive()) return;
  const provider = await IdentityProviderModel.findByProviderId(providerId);
  if (
    provider?.organizationId &&
    (await MemberModel.hasMembership(userId, provider.organizationId))
  ) {
    return;
  }
  rejectNewSsoUser(providerId, userId);
}

function rejectNewSsoUser(providerId: string, userId?: string): never {
  logger.warn(
    { providerId, userId },
    "SSO sign-in refused because new users cannot join while the enterprise tier is inactive",
  );
  throw new APIError("FORBIDDEN", {
    code: "SSO_SIGNUP_DISABLED",
    message:
      "New SSO users cannot join this organization. Ask an administrator to add your account first.",
  });
}
