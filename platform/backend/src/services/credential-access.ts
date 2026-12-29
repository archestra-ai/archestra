// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import {
  hasScopedPermission,
  type ResourcePermissionAction,
} from "@archestra/shared";
import RuntimeCredentialDefinitionModel from "@/models/runtime-credential-definition";
import { ResourcePermissions } from "@/services/resource-permissions";
import { ApiError, type RuntimeCredentialDefinition } from "@/types";

/**
 * Who may reach one saved credential.
 *
 * Reaching a credential used to be a question about the caller alone: hold
 * `credential:update` and every credential in the organization — every GitHub
 * App private key among them — was yours to change. It is now asked of the
 * credential: a grant on it, or at `*` for every credential, decides.
 *
 * Only the routes and tools a person drives go through here. Resolving a
 * credential's value for a run, a sync or an installation is authorized by
 * the thing it is resolved for, not by the person who configured it.
 */
export class CredentialAccess {
  /** The listed credentials this caller may see. */
  static async filterReadable<T extends { id: string }>(params: {
    organizationId: string;
    userId: string;
    items: T[];
  }): Promise<T[]> {
    const readable = await ResourcePermissions.getPermittedIds({
      organizationId: params.organizationId,
      userId: params.userId,
      resource: "credential",
      scopes: params.items.map((item) => item.id),
      action: "read",
    });
    return params.items.filter((item) => readable.has(item.id));
  }

  /**
   * Require `action` on every credential: a grant at `*`, not one gathered
   * object by object. For changes that can reach any credential, such as
   * helper code a credential may later be bound to.
   */
  static async requireOnEvery(params: {
    organizationId: string;
    userId: string;
    action: ResourcePermissionAction;
    message: string;
  }): Promise<void> {
    const context = {
      organizationId: params.organizationId,
      userId: params.userId,
      resource: "credential" as const,
      scope: "*",
    };
    const { grants } = await ResourcePermissions.getEffective(context);
    if (
      !hasScopedPermission({
        grants,
        required: { ...context, action: params.action },
      })
    )
      throw new ApiError(403, params.message);
  }

  /**
   * Require `use` on the credential a key names, refusing with 403 rather
   * than hiding it. A key with no credential behind it would hand over
   * whichever one is created under it later, so it takes `use` on every one.
   */
  static async requireUseOfKey(params: {
    organizationId: string;
    userId: string;
    key: string;
    message: string;
  }): Promise<void> {
    await CredentialAccess.requireOnKey({ ...params, action: "use" });
  }

  /** {@link CredentialAccess.requireUseOfKey} for any action. */
  static async requireOnKey(params: {
    organizationId: string;
    userId: string;
    key: string;
    action: ResourcePermissionAction;
    message: string;
  }): Promise<void> {
    const definition = await RuntimeCredentialDefinitionModel.find(params);
    if (!definition) {
      await CredentialAccess.requireOnEvery(params);
      return;
    }
    const permitted = await ResourcePermissions.getPermittedIds({
      organizationId: params.organizationId,
      userId: params.userId,
      resource: "credential",
      scopes: [definition.id],
      action: params.action,
    });
    if (!permitted.has(definition.id)) throw new ApiError(403, params.message);
  }

  /**
   * Require `use` on each credential a save newly references. Attaching one to
   * an MCP server or an Agent hands its value to whatever that runs, so the
   * person attaching it must be able to use it. References the item already
   * had are left alone, so editing anything else keeps working.
   */
  static async requireUseOfNewKeys(params: {
    organizationId: string;
    userId: string;
    previous: Iterable<string>;
    next: Iterable<string>;
  }): Promise<void> {
    const before = new Set(params.previous);
    const added = [...new Set(params.next)].filter((key) => !before.has(key));
    const usable = await CredentialAccess.usableKeys({
      ...params,
      keys: added,
    });
    const refused = added.filter((key) => !usable.has(key));
    if (refused.length === 0) return;
    const definitions = await RuntimeCredentialDefinitionModel.findByKeys({
      organizationId: params.organizationId,
      keys: refused,
    });
    for (const key of refused) {
      const definition = definitions.get(key);
      if (definition)
        throw new ApiError(
          403,
          `You don't have access to the "${definition.name}" credential, so you can't attach it. Ask an admin to share it with you.`,
        );
      // A key no credential has yet would hand over whichever one is created
      // under it later.
      await CredentialAccess.requireOnEvery({
        ...params,
        action: "use",
        message: `There is no saved credential "${key}". Save it in Settings → Credentials first.`,
      });
    }
  }

  /**
   * The keys, of those given, whose credential the caller may `use`. A key
   * with no credential behind it is never usable.
   */
  static async usableKeys(params: {
    organizationId: string;
    userId: string;
    keys: string[];
  }): Promise<Set<string>> {
    if (params.keys.length === 0) return new Set();
    const definitions =
      await RuntimeCredentialDefinitionModel.findByKeys(params);
    const permitted = await ResourcePermissions.getPermittedIds({
      organizationId: params.organizationId,
      userId: params.userId,
      resource: "credential",
      scopes: [...definitions.values()].map((definition) => definition.id),
      action: "use",
    });
    return new Set(
      [...definitions.values()]
        .filter((definition) => permitted.has(definition.id))
        .map((definition) => definition.key),
    );
  }

  /**
   * The keys, of those given, the caller may connect a value of their own for:
   * those they may `use`, and those an agent they may use asks each person for.
   *
   * Sharing an agent is what lets its users run it, so it also lets them supply
   * the personal values it asks for, without a second grant on each credential
   * to keep in step with the agent's. A personal value is the caller's own and
   * reveals nothing of anyone else's; an organization value still takes
   * `update` on the credential.
   */
  static async personallyConnectableKeys(params: {
    organizationId: string;
    userId: string;
    keys: string[];
  }): Promise<Set<string>> {
    const connectable = await CredentialAccess.usableKeys(params);
    const rest = [...new Set(params.keys)].filter(
      (key) => !connectable.has(key),
    );
    if (rest.length === 0) return connectable;
    const asking =
      await RuntimeCredentialDefinitionModel.listAgentsAskingEachPerson({
        organizationId: params.organizationId,
        keys: rest,
      });
    if (asking.length === 0) return connectable;
    const usableAgents = await ResourcePermissions.getPermittedIds({
      organizationId: params.organizationId,
      userId: params.userId,
      resource: "agent",
      scopes: [...new Set(asking.map((entry) => entry.agentId))],
      action: "use",
    });
    for (const entry of asking)
      if (usableAgents.has(entry.agentId)) connectable.add(entry.key);
    return connectable;
  }

  /**
   * Require that the caller may connect their own value of the credential a
   * key names ({@link CredentialAccess.personallyConnectableKeys}). Refused
   * with `message` when given, otherwise as {@link CredentialAccess.require}
   * answers for `use`.
   */
  static async requirePersonalConnect(params: {
    organizationId: string;
    userId: string;
    key: string;
    message?: string;
  }): Promise<RuntimeCredentialDefinition> {
    const definition = await RuntimeCredentialDefinitionModel.find({
      organizationId: params.organizationId,
      key: params.key,
    });
    if (!definition) throw new ApiError(404, "Credential not found");
    const connectable = await CredentialAccess.personallyConnectableKeys({
      ...params,
      keys: [params.key],
    });
    if (connectable.has(params.key)) return definition;
    if (params.message) throw new ApiError(403, params.message);
    await CredentialAccess.require({
      ...params,
      id: definition.id,
      action: "use",
    });
    return definition;
  }

  /**
   * Require `action` on one credential by id.
   *
   * A credential the caller cannot even see answers as missing, so its
   * existence is not disclosed; one they can see but not act on is a 403.
   */
  static async require(params: {
    organizationId: string;
    userId: string;
    id: string;
    action: ResourcePermissionAction;
  }): Promise<void> {
    const context = {
      organizationId: params.organizationId,
      userId: params.userId,
      resource: "credential" as const,
      scope: params.id,
    };
    const { grants } = await ResourcePermissions.getEffective(context);
    if (
      !hasScopedPermission({ grants, required: { ...context, action: "read" } })
    )
      throw new ApiError(404, "Credential not found");
    if (
      params.action !== "read" &&
      !hasScopedPermission({
        grants,
        required: { ...context, action: params.action },
      })
    )
      throw new ApiError(
        403,
        "You do not have permission to perform this action on this credential",
      );
  }

  /** {@link CredentialAccess.require} for routes that name a credential by key. */
  static async requireByKey(params: {
    organizationId: string;
    userId: string;
    key: string;
    action: ResourcePermissionAction;
  }): Promise<RuntimeCredentialDefinition> {
    const definition = await RuntimeCredentialDefinitionModel.find({
      organizationId: params.organizationId,
      key: params.key,
    });
    if (!definition) throw new ApiError(404, "Credential not found");
    await CredentialAccess.require({ ...params, id: definition.id });
    return definition;
  }
}
