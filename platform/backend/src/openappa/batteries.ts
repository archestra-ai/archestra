import { createHash } from "node:crypto";
import type {
  ComposeBatteryInput,
  ComposePolicyInput,
  BatteryPackage as NativeBatteryPackage,
  PolicyEditInput,
} from "@archestra/openappa-rs";
import { matchBatteries, parseFullToolName } from "@archestra/shared";
import { archestraMcpBranding } from "@/archestra-mcp-server/branding";
import { userHasPermission } from "@/auth";
import { isServiceAccountUserId } from "@/auth/service-account-user-id";
import { enterpriseTier } from "@/enterprise-tier";
import logger from "@/logging";
import InternalMcpCatalogModel from "@/models/internal-mcp-catalog";
import OpenAppaBatteryInstallModel from "@/models/openappa-battery-install";
import OpenAppaBatteryPackageModel from "@/models/openappa-battery-package";
import OpenAppaCredentialBindingModel from "@/models/openappa-credential-binding";
import OpenAppaDeploymentModel from "@/models/openappa-deployment";
import OpenAppaEffectivePolicyModel, {
  type EffectivePolicyValues,
} from "@/models/openappa-effective-policy";
import OpenAppaEnvironmentCredentialBindingModel from "@/models/openappa-environment-credential-binding";
import OpenAppaGithubSyncModel from "@/models/openappa-github-sync";
import OrganizationModel from "@/models/organization";
import RuntimeCredentialConnectionModel from "@/models/runtime-credential-connection";
import RuntimeCredentialDefinitionModel from "@/models/runtime-credential-definition";
import ToolModel from "@/models/tool";
import { sandboxRuntimeService } from "@/sandbox-runtime/sandbox-runtime-service";
import { CredentialAccess } from "@/services/credential-access";
import {
  GUARDRAILS_REVISION_CONFLICT,
  guardrailsPolicyService,
  type LevelReplacement,
  levelAccess,
} from "@/services/guardrails-policy";
import { openappaRepositoryIncludes } from "@/services/openappa-github-access";
import { ResourcePermissions } from "@/services/resource-permissions";
import { ApiError, GITHUB_COM_API_URL, type GitHubUserId } from "@/types";
import type { GuardrailsPolicy } from "@/types/guardrails-policy";
import type {
  AttachReadiness,
  BatteryCredentialBindings,
  BatteryInstall,
  BatteryInstallRow,
  BatteryInstallStatus,
  BatteryMatchEvidence,
  BatteryMatches,
  BatteryPackageFile,
  BatteryPolicySource,
  BatteryScope,
  BatterySummary,
  CompositionView,
  CreateBatteryInstall,
  CredentialBinding,
  CredentialBindingView,
  EffectivePolicy,
  EffectivePolicyView,
  PolicyBatteryView,
  PolicyDeclarationsView,
  ServedComposition,
  UpdateBatteryInstall,
  UploadedBatteryPackage,
} from "@/types/openappa-batteries";
import type { MovedBattery } from "@/types/openappa-github-sync";
import { mapWithConcurrency } from "@/utils/concurrency";
import {
  type DeployedFile,
  declaredAnnotators,
  declaredCredentials,
  deployBattery,
  deployedFiles,
  deployedFromRow,
  deployedSource,
  prospectiveDeployment,
  viewedDeployment,
  WORKSPACE_BATTERY,
} from "./battery-target";
import {
  carriedServed,
  composes,
  compositionView,
  enforcedBattery,
  helperOwner,
  servedRecord,
} from "./composition-view";
import {
  addedGrants,
  bundledEntry,
  type DeployedEntries,
  type EntryResolution,
  grantKey,
  helperUrlBase,
  openappaDeclarations,
  type PolicyResolution,
  packageContentHash,
  uploadedEntry,
} from "./declarations";
import { requireDriveCatalog } from "./drive-catalog";
import { namespaceParts, serverIdentity } from "./environment-identities";
import { DEFAULT_ENVIRONMENT_KEY, environmentKey } from "./environment-key";
import {
  type EnvironmentLevel,
  type LoweredRoot,
  levelBatteries,
  levelNamespaces,
  lowerEnvironmentLevels,
  scopeBatteryPolicy,
} from "./environment-levels";
import {
  withHostClientCodingAliases,
  withHostClientToolRules,
  withHostToolRules,
} from "./host-tool-rules";
import { namesServerGuardrails } from "./policy-text";

/** A battery after a write, and the derived row that write stands for. */
type BatteryWriteResult = {
  battery: PolicyBatteryView;
  /** Null when the write left the battery governing no catalog. */
  installId: string | null;
};

/**
 * The batteries of an organization's policy: composing the declarations its root
 * document makes, deriving the install rows that composition implies, and writing
 * those declarations on behalf of the panel and the install wizard.
 */
class OpenAppaBatteriesService {
  private readonly recomposing = new Map<string, Slot<Recomposition>>();
  /** Concurrent reads of one organization share a single policy read. */
  private readonly reading = new Map<string, Promise<EffectivePolicy>>();
  /** Every battery this organization can include, bundled and uploaded, with its rows. */
  async listBatteries(organizationId: string): Promise<BatterySummary[]> {
    const { installs } = await this.current(organizationId);
    const installsByBattery = new Map<string, BatteryInstall[]>();
    for (const install of installs) {
      const views = installsByBattery.get(install.batteryName) ?? [];
      views.push(install);
      installsByBattery.set(install.batteryName, views);
    }
    const available = await this.availableBatteries(organizationId);
    return [...available.values()]
      .map(({ source, contentHash, package: battery }) => ({
        name: battery.name,
        description: battery.description,
        source,
        contentHash,
        namespaces: battery.namespaces,
        annotators: declaredAnnotators(battery),
        scope: batteryScope(battery),
        helpers: battery.helpers,
        credentials: declaredCredentials(battery),
        setup: battery.setup ?? null,
        installs: installsByBattery.get(battery.name) ?? [],
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * One stored install row, as the last composition left it. A read never
   * recomposes, so its status can lag a change the next composition picks up.
   */
  async getInstall(params: {
    organizationId: string;
    id: string;
  }): Promise<BatteryInstall> {
    const install = await OpenAppaBatteryInstallModel.find(params);
    if (!install) throw new ApiError(404, "Battery install not found");
    return install;
  }

  /** The organization's stored credential bindings, without any credential value. */
  async listCredentialBindings(
    organizationId: string,
  ): Promise<CredentialBindingView[]> {
    const [bindings, bindable] = await Promise.all([
      OpenAppaCredentialBindingModel.list(organizationId),
      this.bindableKeys(organizationId),
    ]);
    return bindings.map((binding) => credentialBindingView(binding, bindable));
  }

  /** One named environment's stored credential bindings, without any value. */
  async listEnvironmentCredentialBindings(params: {
    organizationId: string;
    userId: string;
    environment: string;
  }): Promise<CredentialBindingView[]> {
    const { organizationId } = params;
    const environmentRef =
      await guardrailsPolicyService.requireNamedEnvironment(params);
    const [bindings, bindable] = await Promise.all([
      OpenAppaEnvironmentCredentialBindingModel.listForEnvironment({
        organizationId,
        environmentRef,
      }),
      this.bindableKeys(organizationId),
    ]);
    return bindings.map((binding) => credentialBindingView(binding, bindable));
  }

  async getCredentialBinding(params: {
    organizationId: string;
    variable: string;
  }): Promise<CredentialBindingView> {
    const [binding, bindable] = await Promise.all([
      OpenAppaCredentialBindingModel.find(params),
      this.bindableKeys(params.organizationId),
    ]);
    if (!binding) throw new ApiError(404, "Credential binding not found");
    return credentialBindingView(binding, bindable);
  }

  /** What each battery this organization can include asks of the person setting it up. */
  async batterySetups(
    organizationId: string,
  ): Promise<Map<string, BatterySetup>> {
    const available = await this.availableBatteries(organizationId);
    return new Map(
      [...available].map(([name, { package: battery }]) => {
        const deployment = prospectiveDeployment(
          battery,
          sandboxRuntimeService.isEnabled,
        );
        return [
          name,
          {
            benefit: battery.benefit ?? null,
            setup: deployment.setup,
            credentials: deployment.credentials,
          },
        ];
      }),
    );
  }

  /**
   * The battery each catalog has, or could have: its install when one exists
   * (an active one first), otherwise the strongest available match, as
   * `available` with the policy text it would include. Catalogs with neither
   * are left out.
   */
  async batteriesForCatalogs(params: {
    organizationId: string;
    catalogIds: string[];
  }): Promise<Map<string, CatalogBattery>> {
    const { organizationId, catalogIds } = params;
    const [{ installs }, available, catalogs] = await Promise.all([
      this.current(organizationId),
      this.availableBatteries(organizationId),
      InternalMcpCatalogModel.getByIds(catalogIds),
    ]);
    const availableNames = new Set(available.keys());
    const result = new Map<string, CatalogBattery>();
    for (const catalogId of catalogIds) {
      const installed = installs
        .filter((install) => install.catalogId === catalogId)
        .sort(
          (a, b) =>
            Number(b.status === "active") - Number(a.status === "active"),
        )[0];
      if (installed) {
        result.set(catalogId, {
          battery: installed.batteryName,
          status: installed.status,
        });
        continue;
      }
      const catalog = catalogs.get(catalogId);
      const match = catalog && matchBatteries(catalog, availableNames)[0];
      const found = match && available.get(match.battery);
      const deployment =
        found &&
        prospectiveDeployment(found.package, sandboxRuntimeService.isEnabled);
      if (match && found && deployment)
        result.set(catalogId, {
          battery: match.battery,
          status: "available",
          evidence: match.evidence,
          include:
            found.contentHash === null
              ? bundledEntry(match.battery)
              : uploadedEntry({
                  name: match.battery,
                  contentHash: found.contentHash,
                }),
          description: found.package.description,
          namespaces: found.package.namespaces,
          credentials: deployment.credentials,
          benefit: found.package.benefit ?? null,
          setup: deployment.setup,
          files: deployedFiles(deployment),
        });
    }
    return result;
  }

  /** The batteries a catalog entry stands for and the rows it already has. */
  async matchesForCatalog(params: {
    organizationId: string;
    catalogId: string;
  }): Promise<BatteryMatches> {
    const { organizationId, catalogId } = params;
    const catalog = await this.requireCatalog(params);
    const { installs } = await this.current(organizationId);
    const available = await this.availableBatteries(organizationId);
    const { readiness } = await this.attachTargets({
      organizationId,
      catalogId,
    });
    return {
      attach: readiness,
      matches: matchBatteries(catalog, new Set(available.keys())).map(
        (match) => ({
          ...match,
          install:
            installs.find(
              (install) =>
                install.catalogId === catalogId &&
                install.batteryName === match.battery,
            ) ?? null,
        }),
      ),
    };
  }

  /** What the root declares, what came of each declaration, and what holds it back. */
  async policyDeclarations(
    organizationId: string,
    options?: {
      /**
       * The named environments whose own connections the reader may see, by
       * key; every one without it.
       */
      readable?: (environmentKey: string) => boolean;
    },
  ): Promise<PolicyDeclarationsView> {
    const { policy, batteries, unusedAliases, included } =
      await this.current(organizationId);
    const [sync, bindings, environmentBindings] = await Promise.all([
      OpenAppaGithubSyncModel.find(organizationId),
      OpenAppaCredentialBindingModel.list(organizationId),
      OpenAppaEnvironmentCredentialBindingModel.list(organizationId),
    ]);
    const composition = compositionView(policy);
    const readable = options?.readable ?? (() => true);
    return {
      batteries: batteries
        // A battery only environments connect is theirs to see.
        .filter(
          (battery) =>
            battery.organization ||
            battery.connections.some(({ environment }) =>
              readable(environment),
            ),
        )
        .map((battery) => ({
          ...battery,
          connections: battery.connections.filter(({ environment }) =>
            readable(environment),
          ),
          served: servedOf(composition, battery),
        })),
      unusedAliases,
      repositoryFiles: (included ?? []).map(({ path }) => ({ path })),
      rootRevision: policy.rootRevision,
      lastError: policy.lastError,
      composition,
      managedInGithub: sync?.interval != null,
      credentialBindings: bindings.map(({ variable, credentialKey }) => ({
        variable,
        key: credentialKey,
      })),
      environmentCredentialBindings: environmentBindings
        .filter(({ environmentRef }) => readable(environmentRef))
        .map(({ environmentRef, variable, credentialKey }) => ({
          environment: environmentRef,
          variable,
          key: credentialKey,
        })),
    };
  }

  /** The one root and resolved composition used to classify coverage rows. */
  async coverageSnapshot(organizationId: string): Promise<{
    rootContent: string;
    /** The root with the environments' levels written in, as it is composed. */
    lowered: LoweredRoot;
    /** Each environment's level as written, by the environment's key. */
    levels: Array<{ key: string; content: string }>;
    resolution: PolicyResolution;
    batteries: PolicyBatteryView[];
    viewed: DeployedEntries;
    rootRevision: number;
    composition: CompositionView;
  }> {
    const { root, resolution, batteries, policy, lowered, levels } =
      await this.current(organizationId);
    return {
      rootContent: root.content,
      lowered,
      levels,
      resolution,
      batteries,
      viewed: await this.deployedBatteries({
        organizationId,
        resolution,
        deploy: viewedDeployment,
      }),
      rootRevision: root.revision,
      composition: compositionView(policy),
    };
  }

  /** Show the exact policy bytes an include currently resolves to. */
  async policySource(
    organizationId: string,
    entry: string,
  ): Promise<BatteryPolicySource> {
    // A file of the policy repository: the bytes the composition folds in,
    // read at the accepted commit.
    if (openappaRepositoryIncludes.isRepositoryFile(entry)) {
      const { included } = await this.current(organizationId);
      const content = included?.some((file) => file.path === entry)
        ? (
            await openappaRepositoryIncludes.readAccepted({
              organizationId,
              paths: [entry],
            })
          ).get(entry)
        : undefined;
      if (content === undefined)
        throw new ApiError(404, "This policy file is no longer included");
      return { entry, name: entry, kind: "repository", content };
    }
    const root = await guardrailsPolicyService.get(organizationId);
    const resolution = await openappaDeclarations.resolve({
      organizationId,
      content: root.content,
    });
    const included = resolution.entries.find((item) => item.entry === entry);
    const deployed = (
      await this.deployedBatteries({
        organizationId,
        resolution,
        deploy: viewedDeployment,
      })
    ).get(entry);
    if (!included || !deployed)
      throw new ApiError(404, "This battery policy is no longer included");
    return {
      entry: included.entry,
      name: included.name,
      kind: "battery",
      content: deployedSource(deployed),
    };
  }

  /**
   * The policy text a battery adds once the policy includes it, for one the
   * organization can include: a look at it before any install. It is the text
   * an include shows once every credential the battery reads is bound.
   */
  async availableSource(params: {
    organizationId: string;
    name: string;
  }): Promise<BatteryPolicySource> {
    const { organizationId, name } = params;
    const found = (await this.availableBatteries(organizationId)).get(name);
    if (!found) throw new ApiError(404, `No battery is named ${name}`);
    return {
      entry:
        found.contentHash === null
          ? bundledEntry(name)
          : uploadedEntry({ name, contentHash: found.contentHash }),
      name,
      kind: "battery",
      content: deployedSource(
        prospectiveDeployment(found.package, sandboxRuntimeService.isEnabled),
      ),
    };
  }

  /** The policy the runtime opens for this organization, recomposed when it moved. */
  async getEffectivePolicy(organizationId: string): Promise<EffectivePolicy> {
    const inFlight = this.reading.get(organizationId);
    if (inFlight) return inFlight;
    const read = this.readEffectivePolicy(organizationId).finally(() => {
      this.reading.delete(organizationId);
    });
    this.reading.set(organizationId, read);
    return read;
  }

  /**
   * The composition stored as the one the runtime serves this organization,
   * read without recomposing; null while none ever opened and only the root
   * text is stored.
   */
  async servedComposition(organizationId: string): Promise<string | null> {
    const stored = await OpenAppaEffectivePolicyModel.find(organizationId);
    return stored && compositionView(stored).served.kind !== "root_only"
      ? stored.content
      : null;
  }

  /**
   * The served composition, or why none can be checked yet: the stored one
   * answers an older root revision, or none is stored for a saved root.
   */
  async currentComposition(
    organizationId: string,
  ): Promise<
    { kind: "none" } | { kind: "stale" } | { kind: "served"; content: string }
  > {
    const [stored, root] = await Promise.all([
      OpenAppaEffectivePolicyModel.find(organizationId),
      guardrailsPolicyService.get(organizationId),
    ]);
    if (stored ? !answersRoot(stored, root) : root.revision !== 0)
      return { kind: "stale" };
    return stored && compositionView(stored).served.kind !== "root_only"
      ? { kind: "served", content: stored.content }
      : { kind: "none" };
  }

  /** The effective policy as the API shows it: the row and what it serves. */
  async effectivePolicyView(
    organizationId: string,
  ): Promise<EffectivePolicyView> {
    const [policy, servedRevision] = await Promise.all([
      this.getEffectivePolicy(organizationId),
      OpenAppaDeploymentModel.head(organizationId),
    ]);
    const { served: _served, ...row } = policy;
    return {
      ...row,
      composition: compositionView(policy),
      servedRevision,
    };
  }

  /**
   * Compose the root with the batteries it declares and store the result. A
   * caller always gets a composition that started after it called: one already
   * running may have read inputs older than the caller's write, so later callers
   * share a single follow-up queued behind it.
   */
  async recompile(organizationId: string): Promise<EffectivePolicy> {
    return (await this.recompose(organizationId)).policy;
  }

  /**
   * Compose `content` as a recompose would were it the root now, writing
   * nothing: the batteries this deployment holds back compose as the empty
   * battery. `refusal` is what the runtime refuses, empty when it composes;
   * `heldBack` names each held-back battery and what brings it back.
   */
  async composeInDeployment(params: {
    organizationId: string;
    content: string;
    /**
     * One environment's level read as this text, or several, for a check
     * before a save: a pull checks every level a commit holds.
     */
    level?: LevelReplacement | readonly LevelReplacement[];
  }): Promise<{
    refusal: string[];
    heldBack: string[];
    /** The composition the deployment would serve; null when it is refused. */
    composed: string | null;
    /** What composed it, for an analysis that composes it again; null when refused. */
    input: ComposePolicyInput | null;
  }> {
    const { organizationId, content } = params;
    const [root, installs] = await Promise.all([
      guardrailsPolicyService.get(organizationId),
      OpenAppaBatteryInstallModel.list(organizationId),
    ]);
    const planned = await this.plan({
      organizationId,
      root: { ...root, content },
      governed: installs.flatMap((install) => install.catalogId ?? []),
      ...(params.level ? { level: params.level } : {}),
    });
    const held = heldBack(planned.batteries);
    const composed = await openappaDeclarations.composeForCheck({
      root: planned.root.content,
      resolution: planned.resolution,
      deployed: planned.deployed,
      held: new Set(held.map((battery) => battery.name)),
      lowered: planned.lowered.content,
    });
    // Repository files that cannot be read refuse the composition, as a
    // recompose refuses it.
    const refused =
      (composed.content ?? null) === null ||
      (planned.foldErrors?.length ?? 0) > 0;
    return {
      refusal: refused
        ? [...(planned.foldErrors ?? []), ...composed.errors]
        : [],
      heldBack: held.map(heldBackNote),
      composed: refused ? null : (composed.content ?? null),
      input: refused ? null : composed.input,
    };
  }

  /**
   * How each entry of a resolution deploys in this organization now. A
   * stored binding counts for a variable the resolution's table leaves out, as
   * a recompose applies it.
   */
  async deployedBatteries(params: {
    organizationId: string;
    resolution: PolicyResolution;
    /** How one battery deploys; what it composes as unless a view asks otherwise. */
    deploy?: typeof deployBattery;
  }): Promise<DeployedEntries> {
    const { organizationId, resolution } = params;
    const [bindable, bindings] = await Promise.all([
      this.bindableKeys(organizationId),
      OpenAppaCredentialBindingModel.list(organizationId),
    ]);
    const stored = new Map(
      bindings.map((binding) => [binding.variable, binding.credentialKey]),
    );
    return deployEntries({
      resolution,
      keyOf: (variable) =>
        resolution.credentials[variable] ?? stored.get(variable) ?? null,
      bindable,
      deploy: params.deploy,
    });
  }

  async recompileAll(): Promise<void> {
    await this.recompileOrganizations(await OrganizationModel.findAllIds());
  }

  /**
   * Called after a catalog's tools were synced: the prefixes its tools carry are
   * what alias targets resolve against, so every organization that aliases them
   * recomposes. Never throws; a battery problem must not fail an installation.
   */
  async onCatalogToolsChanged(catalogId: string): Promise<void> {
    if (!enterpriseTier.isOpenappaActive()) return;
    try {
      const catalog = await InternalMcpCatalogModel.findById(catalogId, {
        expandSecrets: false,
      });
      if (!catalog) return;
      await this.recompileForCatalog(catalog.organizationId);
    } catch (error) {
      logger.warn(
        { catalogId, error },
        "OpenAPPA recompose after a tool sync failed",
      );
    }
  }

  /**
   * Recompose every organization whose policy can alias a catalog's tool
   * prefixes: the catalog's own, or all of them when the catalog is global.
   * A catalog that has just been deleted or restored has no derived rows to
   * name its organizations, so they are read from the catalog itself.
   */
  async recompileForCatalog(organizationId: string | null): Promise<void> {
    if (!enterpriseTier.isOpenappaActive()) return;
    await this.recompileOrganizations(
      organizationId === null
        ? await OrganizationModel.findAllIds()
        : [organizationId],
    );
  }

  async recompileOrganizations(organizationIds: string[]): Promise<void> {
    if (!enterpriseTier.isOpenappaActive()) return;
    const results = await mapWithConcurrency(
      organizationIds,
      RECOMPILE_CONCURRENCY,
      (organizationId) => this.recompile(organizationId),
    );
    results.forEach((result, index) => {
      if (result.status === "rejected")
        logger.warn(
          { organizationId: organizationIds[index], error: result.reason },
          "OpenAPPA effective policy recompile failed",
        );
    });
  }

  /**
   * A catalog's tool prefixes moved with its name. Every organization that spells
   * an old prefix in an alias target has it rewritten, unless the repository owns
   * its text — then the recompose that follows shows `server_missing` with the
   * stale target until the repository is updated. One organization's failure
   * stops nothing for the others.
   */
  async onCatalogPrefixesRenamed(params: {
    catalogId: string;
    /** The catalog's organization; null for a global catalog, which serves all. */
    organizationId: string | null;
    userId: string;
    renamedTools: ReadonlyArray<{ oldName: string; newName: string }>;
  }): Promise<void> {
    if (!enterpriseTier.isOpenappaActive()) return;
    const organizationIds =
      params.organizationId === null
        ? await OrganizationModel.findAllIds()
        : [params.organizationId];
    const renames = prefixRenames(params.renamedTools);
    if (renames.size > 0) {
      const results = await mapWithConcurrency(
        organizationIds,
        RECOMPILE_CONCURRENCY,
        (organizationId) =>
          this.reconcileAliases({
            organizationId,
            catalogId: params.catalogId,
            userId: params.userId,
            renames,
          }),
      );
      results.forEach((result, index) => {
        if (result.status === "rejected")
          logger.warn(
            {
              organizationId: organizationIds[index],
              catalogId: params.catalogId,
              error: result.reason,
            },
            "OpenAPPA alias reconciliation after a catalog rename failed",
          );
      });
    }
    await this.recompileOrganizations(organizationIds);
  }

  /**
   * Include a battery and point its namespaces at one catalog's tool prefixes. A
   * battery made of annotators alone governs the organization, so it is included
   * with no catalog.
   */
  async createInstall(params: {
    userId: string;
    organizationId: string;
    install: CreateBatteryInstall;
  }): Promise<BatteryWriteResult> {
    const { userId, organizationId, install } = params;
    const entry = install.packageHash
      ? uploadedEntry({
          name: install.batteryName,
          contentHash: install.packageHash,
        })
      : bundledEntry(install.batteryName);
    const battery = await openappaDeclarations.resolveInstalled({
      organizationId,
      name: install.batteryName,
      packageHash: install.packageHash,
    });
    if (!battery)
      throw new ApiError(404, `Unknown battery ${install.batteryName}`);
    const catalog = await this.installCatalog({
      organizationId,
      battery,
      catalogId: install.catalogId ?? null,
    });
    if (install.connection === "own") {
      if (catalog === null || install.packageHash !== null)
        throw new ApiError(
          400,
          "An environment connects a bundled battery for its own MCP servers. An uploaded battery, or one that governs the organization, is included in the organization's policy.",
        );
      await this.connectInEnvironment({
        organizationId,
        userId,
        battery,
        catalog,
      });
      return this.batteryView({
        organizationId,
        name: install.batteryName,
        catalogId: catalog.id,
      });
    }
    await this.editRoot({
      organizationId,
      userId,
      edits: async (latest) => {
        const resolution = await openappaDeclarations.resolve({
          organizationId,
          content: latest.content,
        });
        // A battery is included once. The editor would keep the entry the text
        // already has and quietly bind this catalog under bytes the request did
        // not name, so the request has to name the included entry.
        const included = resolution.entries.find(
          (candidate) =>
            candidate.name === install.batteryName && candidate.entry !== entry,
        );
        if (included)
          throw new ApiError(
            409,
            `${install.batteryName} is already included as ${included.entry}. Install it under that entry, or upload the bytes it should run.`,
          );
        if (catalog === null) return [{ kind: "addInclude", entry }];
        // SPDX-SnippetBegin
        // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
        // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
        if (battery.name === WORKSPACE_BATTERY) {
          const { prefix } = await requireDriveCatalog(
            organizationId,
            catalog.id,
          );
          if (
            resolution.aliases.some(
              (alias) =>
                alias.namespace === WORKSPACE_BATTERY &&
                alias.servers.some((server) => server !== prefix),
            )
          ) {
            throw new ApiError(
              409,
              "Attach Google Workspace to only one Drive catalog per organization.",
            );
          }
        }
        // SPDX-SnippetEnd
        const { targets, readiness } = await this.attachTargets({
          organizationId,
          catalogId: catalog.id,
        });
        assertAttachable({ catalog: catalog.name, readiness });
        return [
          { kind: "addInclude", entry },
          ...bindEdits({ resolution, namespaces: battery.namespaces, targets }),
        ];
      },
    });
    return this.batteryView({
      organizationId,
      name: install.batteryName,
      catalogId: catalog?.id ?? null,
    });
  }

  /**
   * Bind or unbind one catalog's prefixes for an included battery. The include
   * entry stays either way.
   */
  async updateInstall(params: {
    userId: string;
    organizationId: string;
    id: string;
    changes: UpdateBatteryInstall;
  }): Promise<BatteryWriteResult> {
    const { userId, organizationId, id, changes } = params;
    const existing = await OpenAppaBatteryInstallModel.find({
      id,
      organizationId,
    });
    if (!existing) throw new ApiError(404, "Battery install not found");
    const catalog =
      existing.catalogId === null
        ? null
        : await this.requireCatalog({
            organizationId,
            catalogId: existing.catalogId,
          });
    if (catalog === null && changes.enabled === false)
      throw new ApiError(
        409,
        `${existing.batteryName} governs the organization, not a catalog, so there is nothing to detach. Remove the install to drop it.`,
      );
    const battery = await openappaDeclarations.resolveInstalled({
      organizationId,
      name: existing.batteryName,
      packageHash: existing.packageHash,
    });
    await this.editRoot({
      organizationId,
      userId,
      edits: async (latest) => {
        const resolution = await openappaDeclarations.resolve({
          organizationId,
          content: latest.content,
        });
        if (catalog === null) return [];
        return this.catalogBindingEdits({
          organizationId,
          content: latest.content,
          resolution,
          catalog,
          batteryName: existing.batteryName,
          namespaces: battery?.namespaces ?? [],
          enabled: changes.enabled,
        });
      },
    });
    return this.batteryView({
      organizationId,
      name: existing.batteryName,
      catalogId: existing.catalogId,
    });
  }

  /**
   * Bind a helper variable to an organization credential, or unbind it, for
   * every battery that reads it. The binding is stored beside the policy text,
   * so it needs no text write and is open while the repository owns the text;
   * a variable the text binds itself is the text's, since its line wins.
   */
  async setCredentialBinding(params: {
    userId: string;
    organizationId: string;
    variable: string;
    key: string | null;
    /**
     * A named environment's id: the binding is then that environment's own,
     * read by the batteries it connects for its own servers.
     */
    environment?: string;
  }): Promise<PolicyDeclarationsView> {
    const { userId, organizationId, variable, key } = params;
    if (
      params.environment !== undefined &&
      environmentKey(params.environment) !== DEFAULT_ENVIRONMENT_KEY
    ) {
      await this.setEnvironmentCredentialBinding({
        userId,
        organizationId,
        variable,
        key,
        environment: params.environment,
      });
      await this.recompose(organizationId);
      return this.policyDeclarations(organizationId);
    }
    const root = await guardrailsPolicyService.get(organizationId);
    const { credentials } = await openappaDeclarations.resolve({
      organizationId,
      content: root.content,
    });
    if (variable in credentials)
      throw new ApiError(
        409,
        `${variable} is set by a [credentials] line in the policy text. Remove its line there to manage it here.`,
      );
    if (key === null) {
      // Unbinding is a credential change too: it takes use on what is bound.
      const bound = await OpenAppaCredentialBindingModel.find({
        organizationId,
        variable,
      });
      if (bound)
        await CredentialAccess.requireUseOfKey({
          organizationId,
          userId,
          key: bound.credentialKey,
          message: `Use access to ${bound.credentialKey} is required to unbind it`,
        });
      await OpenAppaCredentialBindingModel.delete({ organizationId, variable });
    } else {
      if (!(await this.bindableKeys(organizationId)).has(key))
        throw new ApiError(
          400,
          `${key} is not a credential with an organization value`,
        );
      // Binding hands the credential's value to helper code.
      await CredentialAccess.requireByKey({
        organizationId,
        userId,
        key,
        action: "use",
      });
      await OpenAppaCredentialBindingModel.upsert({
        organizationId,
        variable,
        credentialKey: key,
        // `updated_by` references users; a service account has no users row.
        updatedBy: isServiceAccountUserId(userId) ? null : userId,
      });
    }
    await this.recompose(organizationId);
    return this.policyDeclarations(organizationId);
  }

  /**
   * Bind a helper variable for one named environment's own connections, or
   * unbind it. It takes the right to change that environment's policy, and
   * use of the credential: the binding hands its value to the bundled helper
   * code of the batteries that environment connects.
   */
  private async setEnvironmentCredentialBinding(params: {
    userId: string;
    organizationId: string;
    variable: string;
    key: string | null;
    environment: string;
  }): Promise<void> {
    const { userId, organizationId, variable, key } = params;
    const environmentRef = await this.requireConnectionChange({
      organizationId,
      userId,
      environment: params.environment,
      variable,
    });
    if (key === null) {
      const bound = await OpenAppaEnvironmentCredentialBindingModel.find({
        organizationId,
        environmentRef,
        variable,
      });
      if (bound)
        await CredentialAccess.requireUseOfKey({
          organizationId,
          userId,
          key: bound.credentialKey,
          message: `Use access to ${bound.credentialKey} is required to unbind it`,
        });
      await OpenAppaEnvironmentCredentialBindingModel.delete({
        organizationId,
        environmentRef,
        variable,
      });
      return;
    }
    if (!(await this.bindableKeys(organizationId)).has(key))
      throw new ApiError(
        400,
        `${key} is not a credential with an organization value`,
      );
    await CredentialAccess.requireByKey({
      organizationId,
      userId,
      key,
      action: "use",
    });
    await OpenAppaEnvironmentCredentialBindingModel.upsert({
      organizationId,
      environmentRef,
      variable,
      credentialKey: key,
      updatedBy: isServiceAccountUserId(userId) ? null : userId,
    });
  }

  /**
   * The key of a named environment whose own connections the caller may bind
   * a variable for. Who may update guardrails needs the right to change that
   * environment's policy. Without that permission, while MCP Guardrails
   * Self-Service is on, a server's editor may: they must be able to see the
   * environment, edit a server in it, and edit every server there whose
   * battery reads the variable, so nobody swaps a credential under a server
   * they could not change.
   */
  private async requireConnectionChange(params: {
    organizationId: string;
    userId: string;
    environment: string;
    variable: string;
  }): Promise<string> {
    const { organizationId, userId, variable } = params;
    if (
      await userHasPermission(
        userId,
        organizationId,
        "guardrailsPolicy",
        "update",
      )
    )
      return guardrailsPolicyService.requireNamedEnvironment({
        ...params,
        change: true,
      });
    const environmentRef =
      await guardrailsPolicyService.requireNamedEnvironment(params);
    const { getAppaSelfService } =
      await import("@/services/openappa-github-sync");
    if (!(await getAppaSelfService(organizationId)).enabled)
      throw new ApiError(
        403,
        "Choosing a battery's credential takes permission to update guardrails.",
      );
    const [{ batteries }, { environmentOf }] = await Promise.all([
      this.current(organizationId),
      guardrailsPolicyService.levels({ organizationId }),
    ]);
    const here = [...environmentOf]
      .filter(([, key]) => key === environmentRef)
      .map(([catalogId]) => catalogId);
    const reading = batteries.flatMap((battery) =>
      battery.credentials.some((credential) => credential.variable === variable)
        ? (battery.connections
            .find(({ environment }) => environment === environmentRef)
            ?.servers.flatMap(({ catalogId }) => catalogId ?? []) ?? [])
        : [],
    );
    const editable = await ResourcePermissions.getPermittedIds({
      organizationId,
      userId,
      resource: "mcpRegistry",
      scopes: [...new Set([...here, ...reading])],
      action: "update",
    });
    if (!here.some((catalogId) => editable.has(catalogId)))
      throw new ApiError(
        403,
        "Choosing a battery's credential for this environment takes edit access to one of its MCP servers in the MCP registry.",
      );
    if (reading.some((catalogId) => !editable.has(catalogId)))
      throw new ApiError(
        403,
        "Another MCP server in this environment uses this credential through the same battery. Changing it takes edit access to that server too, or permission to update guardrails.",
      );
    return environmentRef;
  }

  /**
   * Connect a bundled battery for one MCP server in its named environment's
   * own policy: the battery's `include` entry and the alias line that binds
   * it to the server are written there, and the organization's policy is not
   * changed. The environment's servers then read the credentials bound for
   * that environment.
   */
  private async connectInEnvironment(params: {
    organizationId: string;
    userId: string;
    battery: NativeBatteryPackage;
    catalog: { id: string; name: string; environmentId?: string | null };
  }): Promise<void> {
    const { organizationId, userId, battery, catalog } = params;
    const environment = environmentKey(catalog.environmentId);
    if (environment === DEFAULT_ENVIRONMENT_KEY)
      throw new ApiError(
        400,
        `${catalog.name} is in the built-in environment, whose connection is the organization's own. Include the battery in the organization's policy instead.`,
      );
    const { targets, readiness } = await this.attachTargets({
      organizationId,
      catalogId: catalog.id,
    });
    assertAttachable({ catalog: catalog.name, readiness });
    await this.editLevel({
      organizationId,
      userId,
      environment,
      edits: async (latest) => {
        const resolution = await openappaDeclarations.resolve({
          organizationId,
          content: latest,
        });
        return [
          { kind: "addInclude", entry: bundledEntry(battery.name) },
          ...bindEdits({ resolution, namespaces: battery.namespaces, targets }),
        ];
      },
    });
  }

  /**
   * A named environment's own policy text with one bundled battery connected
   * for one of its MCP servers, or taken off it, edited as
   * `connectInEnvironment` edits it but not saved: what a server's editor
   * proposes as a pull request while Git sync owns the policy. The
   * organization's policy is not part of the change.
   */
  async environmentChangeContent(params: {
    organizationId: string;
    /** The environment's own policy as it stands. */
    content: string;
    batteryName: string;
    catalogId: string;
    change: "attach" | "detach";
  }): Promise<string> {
    const { organizationId, batteryName, catalogId, change } = params;
    const battery = await openappaDeclarations.resolveInstalled({
      organizationId,
      name: batteryName,
      packageHash: null,
    });
    if (!battery) throw new ApiError(404, `Unknown battery ${batteryName}`);
    if (batteryScope(battery) === "organization")
      throw new ApiError(
        403,
        `${batteryName} governs every tool call in the organization, not one MCP server's, so changing it takes permission to update guardrails.`,
      );
    const catalog = await this.requireCatalog({ organizationId, catalogId });
    const content =
      params.content.trim() === ""
        ? await this.emptyLevel(organizationId)
        : params.content;
    const resolution = await openappaDeclarations.resolve({
      organizationId,
      content,
    });
    const { targets, readiness } = await this.attachTargets({
      organizationId,
      catalogId: catalog.id,
    });
    const entry = bundledEntry(batteryName);
    let edits: PolicyEditInput[];
    if (change === "attach") {
      assertAttachable({ catalog: catalog.name, readiness });
      edits = [
        { kind: "addInclude", entry },
        ...bindEdits({ resolution, namespaces: battery.namespaces, targets }),
      ];
    } else {
      if (!levelBatteries(content).includes(batteryName))
        throw new ApiError(
          409,
          `${catalog.name}'s environment does not connect ${batteryName} itself, so there is nothing to detach there.`,
        );
      const remaining = battery.namespaces.some(
        (namespace) =>
          remainingTargets({ resolution, namespace, targets }).length > 0,
      );
      edits = [
        ...(remaining ? [] : [{ kind: "removeInclude" as const, entry }]),
        ...unbindEdits({
          resolution,
          namespaces: battery.namespaces,
          targets,
          keep: new Set<string>(),
        }),
      ];
    }
    const native = await loadNative();
    const edited = await native.editOpenappaPolicy(content, edits);
    if (edited.content === undefined || edited.content === null)
      throw new ApiError(400, edited.errors.join("\n"));
    if (edited.content === params.content)
      throw new ApiError(
        409,
        change === "attach"
          ? `${batteryName} is already connected for ${catalog.name}.`
          : `${batteryName} is not connected for ${catalog.name}.`,
      );
    return edited.content;
  }

  /**
   * Take one MCP server off the battery its named environment connects for
   * itself: its prefixes leave that environment's alias lines, and the
   * battery's entry leaves with the last server it was bound to there. False
   * when the server's environment does not connect the battery itself.
   */
  private async disconnectInEnvironment(params: {
    organizationId: string;
    userId: string;
    batteryName: string;
    namespaces: readonly string[];
    catalog: { id: string; name: string; environmentId?: string | null };
  }): Promise<boolean> {
    const { organizationId, userId, batteryName, namespaces, catalog } = params;
    const environment = environmentKey(catalog.environmentId);
    if (environment === DEFAULT_ENVIRONMENT_KEY) return false;
    const level = await guardrailsPolicyService.getLevel({
      organizationId,
      environment,
    });
    if (!levelBatteries(level.content).includes(batteryName)) return false;
    const { targets } = await this.attachTargets({
      organizationId,
      catalogId: catalog.id,
    });
    await this.editLevel({
      organizationId,
      userId,
      environment,
      edits: async (latest) => {
        const resolution = await openappaDeclarations.resolve({
          organizationId,
          content: latest,
        });
        const remaining = namespaces.some(
          (namespace) =>
            remainingTargets({ resolution, namespace, targets }).length > 0,
        );
        return [
          ...(remaining
            ? []
            : [
                {
                  kind: "removeInclude" as const,
                  entry: bundledEntry(batteryName),
                },
              ]),
          ...unbindEdits({
            resolution,
            namespaces,
            targets,
            keep: new Set<string>(),
          }),
        ];
      },
    });
    return true;
  }

  /**
   * `editRoot` for a named environment's own policy: apply declaration edits
   * to its latest revision and save them, with the caller's access to that
   * environment.
   */
  private async editLevel(params: {
    organizationId: string;
    userId: string;
    environment: string;
    edits: (latest: string) => Promise<PolicyEditInput[]>;
  }): Promise<void> {
    const { organizationId, userId, environment } = params;
    const native = await loadNative();
    for (let attempt = 0; attempt < EDIT_ATTEMPTS; attempt++) {
      const latest = await guardrailsPolicyService.getLevel({
        organizationId,
        environment,
      });
      // A level with no text yet starts as the policy's version alone.
      const content =
        latest.content.trim() === ""
          ? await this.emptyLevel(organizationId)
          : latest.content;
      const edits = await params.edits(content);
      if (edits.length === 0) return;
      const edited = await native.editOpenappaPolicy(content, edits);
      if (edited.content === undefined || edited.content === null)
        throw new ApiError(400, edited.errors.join("\n"));
      if (edited.content === latest.content) return;
      try {
        await guardrailsPolicyService.updateLevel({
          organizationId,
          userId,
          environment,
          content: edited.content,
          expectedRevision: latest.revision,
        });
        return;
      } catch (error) {
        if (
          !(error instanceof ApiError) ||
          error.internalCode !== GUARDRAILS_REVISION_CONFLICT
        )
          throw error;
      }
    }
    throw new ApiError(
      409,
      "This policy is being changed by someone else. Retry shortly.",
    );
  }

  /** The text a named environment's policy starts from: the policy's version. */
  private async emptyLevel(organizationId: string): Promise<string> {
    const root = await guardrailsPolicyService.get(organizationId);
    const version = /^\s*version\s*=\s*(\d+)/m.exec(root.content)?.[1] ?? "2";
    return `[policy]\nversion = ${version}\n`;
  }

  /**
   * The batteries the environment a server is in connects for itself and
   * binds to it, with what moving the server to another environment means
   * for each: the connection it reads there, and whether the caller may
   * bring the credentials along. None for a server of the built-in
   * environment, whose connections are the organization's: every
   * environment without its own follows them already.
   */
  async connectionsFollowing(params: {
    organizationId: string;
    userId: string;
    catalogId: string;
    /** The environment it would be in; null for the built-in one. */
    environmentId: string | null;
  }): Promise<MovedBattery[]> {
    const { organizationId, userId, catalogId } = params;
    const catalog = await this.requireCatalog({ organizationId, catalogId });
    const from = environmentKey(catalog.environmentId);
    const to = environmentKey(params.environmentId);
    if (from === to || from === DEFAULT_ENVIRONMENT_KEY) return [];
    const { batteries } = await this.current(organizationId);
    const following = batteries.flatMap((battery) => {
      const connection = battery.connections.find(
        ({ environment, servers }) =>
          environment === from &&
          servers.some((server) => server.catalogId === catalogId),
      );
      return connection ? [{ battery, connection }] : [];
    });
    if (following.length === 0) return [];
    const [access, usable] = await Promise.all([
      to === DEFAULT_ENVIRONMENT_KEY
        ? null
        : levelAccess({ organizationId, userId, environmentIds: [to] }),
      CredentialAccess.usableKeys({
        organizationId,
        userId,
        keys: following.flatMap(({ connection }) =>
          connection.credentials.flatMap(({ key }) => key ?? []),
        ),
      }),
    ]);
    return following.map(({ battery, connection }) => {
      const there = battery.connections.find(
        ({ environment }) => environment === to,
      );
      const target = there
        ? ("own" as const)
        : battery.organization
          ? ("organization" as const)
          : ("none" as const);
      const keys = connection.credentials.flatMap(({ key }) => key ?? []);
      return {
        battery: battery.name,
        credentials: keys,
        target,
        targetCredentials: (there
          ? there.credentials
          : battery.organization
            ? battery.credentials
            : []
        ).flatMap(({ key }) => key ?? []),
        // The connection the environment already has is never replaced.
        canBring:
          target !== "own" &&
          access?.changeable(to) === true &&
          keys.length > 0 &&
          keys.length === connection.credentials.length &&
          keys.every((key) => usable.has(key)),
      };
    });
  }

  /**
   * Bind, in the environment a server moved to, the credentials its
   * batteries read where it came from: what `connectionsFollowing` answered
   * before the move, for the batteries the caller may bring. The environment
   * gets the battery's entry in its own policy, so its servers read these
   * credentials from then on. A variable already bound there stays as it is.
   */
  async bringConnections(params: {
    organizationId: string;
    userId: string;
    /** The environment the server left, and the one it is in now. */
    from: string | null;
    to: string | null;
    following: readonly MovedBattery[];
  }): Promise<void> {
    const { organizationId, userId } = params;
    const from = environmentKey(params.from);
    const to = environmentKey(params.to);
    const brought = params.following.filter(({ canBring }) => canBring);
    if (brought.length === 0 || to === DEFAULT_ENVIRONMENT_KEY) return;
    const [left, held] = await Promise.all([
      OpenAppaEnvironmentCredentialBindingModel.listForEnvironment({
        organizationId,
        environmentRef: from,
      }),
      OpenAppaEnvironmentCredentialBindingModel.listForEnvironment({
        organizationId,
        environmentRef: to,
      }),
    ]);
    const bound = new Set(held.map(({ variable }) => variable));
    for (const { battery: name } of brought) {
      const battery = await openappaDeclarations.resolveInstalled({
        organizationId,
        name,
        packageHash: null,
      });
      if (!battery) continue;
      for (const variable of declaredCredentials(battery)) {
        const key = left.find(
          (binding) => binding.variable === variable,
        )?.credentialKey;
        if (!key || bound.has(variable)) continue;
        await this.setEnvironmentCredentialBinding({
          userId,
          organizationId,
          variable,
          key,
          environment: to,
        });
      }
      // An environment that followed the organization's connection gets one
      // of its own: the battery's entry in its own policy.
      await this.editLevel({
        organizationId,
        userId,
        environment: to,
        edits: async () => [
          { kind: "addInclude", entry: bundledEntry(battery.name) },
        ],
      });
    }
    await this.recompose(organizationId);
  }

  /**
   * Stop governing one catalog with a battery: its prefixes leave the battery's
   * namespaces, and the entry itself goes once no target is left for it.
   */
  async deleteInstall(params: {
    userId: string;
    organizationId: string;
    id: string;
  }): Promise<void> {
    const { userId, organizationId, id } = params;
    const existing = await OpenAppaBatteryInstallModel.find({
      id,
      organizationId,
    });
    if (!existing) throw new ApiError(404, "Battery install not found");
    const catalog =
      existing.catalogId === null
        ? null
        : await this.requireCatalog({
            organizationId,
            catalogId: existing.catalogId,
          });
    const battery = await openappaDeclarations.resolveInstalled({
      organizationId,
      name: existing.batteryName,
      packageHash: existing.packageHash,
    });
    // A server whose environment connects the battery for itself leaves that
    // environment's own policy, and the organization's stays as it is.
    if (
      catalog !== null &&
      (await this.disconnectInEnvironment({
        organizationId,
        userId,
        batteryName: existing.batteryName,
        namespaces: battery?.namespaces ?? [],
        catalog,
      }))
    ) {
      await this.recompile(organizationId);
      return;
    }
    await this.editRoot({
      organizationId,
      userId,
      edits: async (latest) => {
        const resolution = await openappaDeclarations.resolve({
          organizationId,
          content: latest.content,
        });
        const included = resolution.entries.find(
          (entry) => entry.name === existing.batteryName,
        );
        if (!included) return [];
        // An organization-wide row stands for the include alone.
        if (catalog === null)
          return [{ kind: "removeInclude", entry: included.entry }];
        const namespaces = battery?.namespaces ?? [];
        const { targets } = await this.attachTargets({
          organizationId,
          catalogId: catalog.id,
        });
        const remaining = namespaces.some(
          (namespace) =>
            remainingTargets({ resolution, namespace, targets }).length > 0,
        );
        const keep = await keptNamespaces({
          organizationId,
          content: latest.content,
          resolution,
          batteryName: existing.batteryName,
          namespaces,
        });
        const edits: PolicyEditInput[] = [
          // With no target left anywhere the battery governs nothing, so the
          // entry that declares it goes with its last catalog.
          ...(remaining
            ? []
            : [{ kind: "removeInclude" as const, entry: included.entry }]),
          ...unbindEdits({ resolution, namespaces, targets, keep }),
        ];
        assertDetaches({
          edits,
          battery: existing.batteryName,
          catalog: catalog.name,
        });
        return edits;
      },
    });
    await this.recompile(organizationId);
  }

  /**
   * Take a battery out of the policy: its include entry and every alias its
   * namespaces bind, whether or not a catalog still answers to them. An alias
   * another included battery declares stays that battery's.
   */
  async removeInclude(params: {
    userId: string;
    organizationId: string;
    name: string;
  }): Promise<void> {
    const { userId, organizationId, name } = params;
    await this.editRoot({
      organizationId,
      userId,
      edits: async (latest) => {
        const resolution = await openappaDeclarations.resolve({
          organizationId,
          content: latest.content,
        });
        // A stored text may spell one battery twice; the battery goes as a whole.
        const included = resolution.entries.filter(
          (entry) => entry.name === name,
        );
        if (included.length === 0)
          throw new ApiError(404, `The policy includes no ${name} battery`);
        const namespaces = [
          ...new Set(
            included.flatMap((entry) => entry.battery?.namespaces ?? []),
          ),
        ];
        const targets = new Set(
          namespaces.flatMap((namespace) =>
            boundTargets({ resolution, namespace }),
          ),
        );
        return [
          ...included.map(
            (entry) => ({ kind: "removeInclude", entry: entry.entry }) as const,
          ),
          ...unbindEdits({
            resolution,
            namespaces,
            targets,
            keep: await keptNamespaces({
              organizationId,
              content: latest.content,
              resolution,
              batteryName: name,
              namespaces,
            }),
          }),
        ];
      },
    });
    await this.recompile(organizationId);
  }

  /**
   * The policy text with one bundled battery attached to, or detached from,
   * one MCP server's catalog, edited as the Batteries page edits it but not
   * saved: what a server's editor proposes as a pull request while Git sync
   * owns the policy. A battery that governs the organization is refused here,
   * since attaching it changes every server, not one.
   */
  async serverChangeContent(params: {
    organizationId: string;
    content: string;
    batteryName: string;
    catalogId: string;
    change: "attach" | "detach";
  }): Promise<string> {
    const { organizationId, content, batteryName, catalogId, change } = params;
    // A server's editor proposes bundled batteries only: an uploaded package
    // runs code someone with the credential permission vouched for.
    const battery = await openappaDeclarations.resolveInstalled({
      organizationId,
      name: batteryName,
      packageHash: null,
    });
    if (!battery) throw new ApiError(404, `Unknown battery ${batteryName}`);
    if (batteryScope(battery) === "organization")
      throw new ApiError(
        403,
        `${batteryName} governs every tool call in the organization, not one MCP server's, so changing it takes permission to update guardrails.`,
      );
    const catalog = await this.requireCatalog({ organizationId, catalogId });
    const resolution = await openappaDeclarations.resolve({
      organizationId,
      content,
    });
    const included = resolution.entries.find(
      (entry) => entry.name === batteryName,
    );
    // The policy check passes a server's editor only for the bundled
    // battery's own entry, so an uploaded package of that name stays theirs
    // to change who may update guardrails.
    if (included && included.entry !== bundledEntry(batteryName))
      throw new ApiError(
        403,
        `The policy includes ${batteryName} as an uploaded package, not the bundled battery, so changing which servers it governs takes permission to update guardrails.`,
      );
    // A namespace's binding is the server list of every included battery
    // that declares it, so moving it moves another battery's servers too. A
    // battery that cannot be read may declare any of them: the policy check
    // refuses the change, so it is refused here first.
    const unreadable = resolution.entries.find(
      (entry) => entry.name !== batteryName && entry.battery === null,
    );
    if (unreadable)
      throw new ApiError(
        409,
        `The policy includes ${unreadable.entry}, which cannot be read, so ${batteryName} can change servers only once it is fixed or removed, or through someone who may update guardrails.`,
      );
    const others = otherNamespaces(resolution, batteryName);
    const shared = battery.namespaces.find((namespace) =>
      others.has(namespace),
    );
    if (shared !== undefined)
      throw new ApiError(
        403,
        `Another battery the policy includes also declares the namespace ${shared}, so changing which servers ${batteryName} governs changes that battery's servers too, which takes permission to update guardrails.`,
      );
    const { targets, readiness } = await this.attachTargets({
      organizationId,
      catalogId: catalog.id,
    });
    let edits: PolicyEditInput[];
    if (change === "attach") {
      assertAttachable({ catalog: catalog.name, readiness });
      const entry = included?.entry ?? bundledEntry(batteryName);
      edits = [
        ...(included ? [] : [{ kind: "addInclude" as const, entry }]),
        ...bindEdits({ resolution, namespaces: battery.namespaces, targets }),
      ];
    } else {
      if (!included)
        throw new ApiError(
          409,
          `The policy does not include ${batteryName}, so there is nothing to detach from ${catalog.name}.`,
        );
      const remaining = battery.namespaces.some(
        (namespace) =>
          remainingTargets({ resolution, namespace, targets }).length > 0,
      );
      edits = [
        // With no target left anywhere the battery governs nothing, so the
        // entry that declares it goes with its last server.
        ...(remaining
          ? []
          : [{ kind: "removeInclude" as const, entry: included.entry }]),
        ...unbindEdits({
          resolution,
          namespaces: battery.namespaces,
          targets,
          keep: await keptNamespaces({
            organizationId,
            content,
            resolution,
            batteryName,
            namespaces: battery.namespaces,
          }),
        }),
      ];
      assertDetaches({ edits, battery: batteryName, catalog: catalog.name });
    }
    const native = await loadNative();
    const edited = await native.editOpenappaPolicy(content, edits);
    if (edited.content === undefined || edited.content === null)
      throw new ApiError(400, edited.errors.join("\n"));
    if (edited.content === content)
      throw new ApiError(
        409,
        change === "attach"
          ? `${batteryName} is already attached to ${catalog.name}.`
          : `${batteryName} is not attached to ${catalog.name}.`,
      );
    return edited.content;
  }

  /**
   * Store uploaded bytes under their hash and answer the entry that spells them.
   * A battery already included under another spelling has its entry replaced in
   * the same request, since one battery is included once.
   */
  async uploadPackage(params: {
    userId: string;
    organizationId: string;
    name: string;
    files: BatteryPackageFile[];
  }): Promise<UploadedBatteryPackage> {
    const { userId, organizationId, name, files } = params;
    const contentHash = packageContentHash(files);
    let inspected: NativeBatteryPackage;
    try {
      inspected = await openappaDeclarations.inspectFiles({
        contentHash,
        files,
      });
    } catch (error) {
      throw new ApiError(
        400,
        error instanceof Error ? error.message : String(error),
      );
    }
    if (inspected.name !== name)
      throw new ApiError(
        400,
        `The package manifest names the battery ${inspected.name}, not ${name}`,
      );
    // Helper code runs with whatever credentials get bound to it later, so
    // supplying it takes the permission binding a credential takes.
    if (
      declaredCredentials(inspected).length > 0 ||
      (inspected.multiUser?.externals ?? inspected.externals).length > 0
    )
      await CredentialAccess.requireOnEvery({
        userId,
        organizationId,
        action: "use",
        message:
          "Use access to every credential is required to upload a battery with helper scripts",
      });
    await OpenAppaBatteryPackageModel.insert({
      organizationId,
      name: inspected.name,
      description: inspected.description,
      contentHash,
      files,
    });
    const entry = uploadedEntry({ name: inspected.name, contentHash });
    await this.editRoot({
      organizationId,
      userId,
      edits: async (latest) => {
        const resolution = await openappaDeclarations.resolve({
          organizationId,
          content: latest.content,
        });
        const included = resolution.entries.find(
          (candidate) => candidate.name === inspected.name,
        );
        if (!included || included.entry === entry) return [];
        return [
          { kind: "removeInclude", entry: included.entry },
          { kind: "addInclude", entry },
        ];
      },
    });
    await this.recompile(organizationId);
    return {
      name: inspected.name,
      description: inspected.description,
      contentHash,
      entry,
      namespaces: inspected.namespaces,
      annotators: declaredAnnotators(inspected),
      helpers: inspected.helpers,
      credentials: declaredCredentials(inspected),
      setup: inspected.setup ?? null,
    };
  }

  /** Delete stored bytes nothing spells: the policy keeps every version it names. */
  async deletePackage(params: {
    organizationId: string;
    contentHash: string;
  }): Promise<void> {
    const { organizationId, contentHash } = params;
    if (await this.spellsHash({ organizationId, contentHash }))
      throw new ApiError(
        409,
        "Remove this package from the policy before deleting it",
      );
    // A refused text keeps an earlier composition enforced, and its helpers
    // run from the packages that composition used.
    const stored =
      await OpenAppaEffectivePolicyModel.findServed(organizationId);
    const served = stored?.served;
    if (
      stored?.lastError != null &&
      served?.kind === "composition" &&
      served.contentHash === stored.contentHash &&
      served.batteries?.some((battery) => battery.packageHash === contentHash)
    )
      throw new ApiError(
        409,
        "The composition the runtime still enforces uses this package. Delete it once a revision composes without it.",
      );
    if (!(await OpenAppaBatteryPackageModel.delete(params)))
      throw new ApiError(404, "Battery package not found");
  }

  private async readEffectivePolicy(
    organizationId: string,
  ): Promise<EffectivePolicy> {
    const root = await guardrailsPolicyService.get(organizationId);
    const effective = await OpenAppaEffectivePolicyModel.find(organizationId);
    if (effective && answersRoot(effective, root)) return effective;
    logger.info(
      {
        organizationId,
        reason: !effective
          ? "nothing stored"
          : effective.rootRevision !== root.revision
            ? "root revision"
            : "composition inputs",
      },
      "OpenAPPA effective policy recomposes",
    );
    return this.recompile(organizationId);
  }

  /** Whether the latest revision spells these bytes. */
  private async spellsHash(params: {
    organizationId: string;
    contentHash: string;
  }): Promise<boolean> {
    const { organizationId, contentHash } = params;
    const latest = await guardrailsPolicyService.get(organizationId);
    const resolution = await openappaDeclarations.resolve({
      organizationId,
      content: latest.content,
    });
    return resolution.entries.some(
      (entry) => entry.packageHash === contentHash,
    );
  }

  private async recompose(organizationId: string): Promise<Recomposition> {
    return coalesce(this.recomposing, organizationId, () =>
      this.recomposeNow(organizationId).catch(async (error) => {
        // Whatever the caller does with the failure, the stored row may be
        // behind the write that triggered this; the next read recomposes.
        await OpenAppaEffectivePolicyModel.invalidate(organizationId).catch(
          (invalidation) => {
            logger.warn(
              { organizationId, error: invalidation },
              "OpenAPPA effective policy could not be marked stale",
            );
          },
        );
        throw error;
      }),
    );
  }

  /**
   * What the panel reads: the stored composition when it still answers the root
   * and the rows it derived, recomposed when it does not. A reading writes
   * nothing - a policy nobody edited is served from what the last write stored.
   */
  private async current(organizationId: string): Promise<Recomposition> {
    const stored = await OpenAppaEffectivePolicyModel.find(organizationId);
    const root = await guardrailsPolicyService.get(organizationId);
    if (!stored || stored.rootRevision !== root.revision)
      return this.recompose(organizationId);
    const installs = await OpenAppaBatteryInstallModel.list(organizationId);
    const planned = await this.plan({
      organizationId,
      root,
      governed: installs.flatMap((install) => install.catalogId ?? []),
    });
    const fingerprint = compositionFingerprint({
      planned,
      batteries: this.composeInputs({ planned, installs }),
      root,
    });
    // Catalogs, credentials or stored packages moved under the policy; only a
    // recomposition can say what the root composes to now.
    if (fingerprint !== stored.installFingerprint)
      return this.recompose(organizationId);
    return { ...planned, policy: stored, installs };
  }

  private async recomposeNow(organizationId: string): Promise<Recomposition> {
    for (let attempt = 0; attempt < RECOMPILE_ATTEMPTS; attempt++) {
      const expected = await OpenAppaEffectivePolicyModel.find(organizationId);
      const root = await guardrailsPolicyService.get(organizationId);
      const previous = await OpenAppaBatteryInstallModel.list(organizationId);
      const planned = await this.plan({
        organizationId,
        root,
        governed: previous.flatMap((install) => install.catalogId ?? []),
      });
      // Rows the plan already agrees with are left alone: rewriting them would
      // touch every row of the organization on a call that changed nothing.
      const held = expected?.lastError ?? null;
      const settled = rowsSettled({ previous, rows: planned.rows, held });
      let installs = settled
        ? previous
        : await OpenAppaBatteryInstallModel.replaceAll({
            organizationId,
            rows: planned.rows,
          });
      const composed = this.composeInputs({ planned, installs });
      const installFingerprint = compositionFingerprint({
        planned,
        batteries: composed,
        root,
      });
      // Same inputs give the same bytes, so the stored row already is the answer.
      if (
        expected &&
        expected.rootRevision === root.revision &&
        expected.installFingerprint === installFingerprint
      ) {
        // A rewrite put the plan's statuses back on rows a stored refusal owns;
        // the composition it refused is still the one held.
        if (held === null || settled)
          return { ...planned, policy: expected, installs };
        await OpenAppaBatteryInstallModel.markRefused({
          organizationId,
          lastError: held,
        });
        return {
          ...planned,
          policy: expected,
          installs: await OpenAppaBatteryInstallModel.list(organizationId),
        };
      }
      const now = new Date();
      const values = await this.compose({
        root: planned.root,
        roster: planned.roster,
        serverName: planned.serverName,
        planned: planned.batteries,
        composed,
        installFingerprint,
        expected,
        previousInstalls: previous,
        installs,
        now,
        foldErrors: planned.foldErrors,
        lowered: planned.lowered.content,
      });
      const policy = await OpenAppaEffectivePolicyModel.save({
        organizationId,
        values,
        expected,
        now,
      });
      // Rows are marked only for the composition that was stored: a lost
      // store says nothing about what the next attempt composes.
      if (policy) {
        if (values.error === null) {
          // The kept rows still carry the refusal this composition lifts.
          if (settled && held !== null)
            installs = await OpenAppaBatteryInstallModel.replaceAll({
              organizationId,
              rows: planned.rows,
            });
          if (expected)
            this.logGrantGrowth({
              organizationId,
              previous,
              next: planned.rows,
            });
        } else if (!settled || held !== values.error) {
          await OpenAppaBatteryInstallModel.markRefused({
            organizationId,
            lastError: values.error,
          });
        }
        logComposition({ organizationId, held, policy });
        return {
          ...planned,
          policy,
          installs:
            values.error === null
              ? installs
              : await OpenAppaBatteryInstallModel.list(organizationId),
        };
      }
      // Another composition stored its result between this attempt's read and
      // its write. Reading again at once tends to lose the same race, so wait
      // first, jittered so simultaneous losers do not line up again. The last
      // attempt waits for nothing: the caller, and the follow-up queued behind
      // it, would only sit out the delay before the refusal.
      if (attempt + 1 < RECOMPILE_ATTEMPTS)
        await sleep(recomposeBackoffMs(attempt));
    }
    // Exhaustion is contention, not a fault: the inputs are fine and the next
    // call composes them. Callers relay this as "retry later", the way every
    // other saturated OpenAPPA path does.
    throw new ApiError(
      503,
      "The effective policy is being recomposed; retry shortly",
    );
  }

  /**
   * A battery composes its own policy only while it is active: a battery held
   * back by a missing credential, an unresolved server or a naming conflict
   * composes as the empty battery, exactly as an unresolved entry does, so the
   * runtime never consults a helper the host cannot serve. An organization-wide
   * battery composes while unrouted or missing its credential: a rule that routes
   * to its annotator has to find it declared, and a helper run without its
   * credential answers nothing, which refuses the calls routed to it.
   */
  private composeInputs(params: {
    planned: PlannedComposition;
    installs: BatteryInstall[];
  }): ComposeBatteryInput[] {
    const { planned, installs } = params;
    const tokenEnv = openappaDeclarations.publishBridgeToken();
    const byName = new Map(
      planned.batteries.map((battery) => [battery.name, battery]),
    );
    return openappaDeclarations.composeInputs({
      entries: planned.resolution.entries,
      deployed: planned.deployed,
      helpers: (entry, deployed) => {
        const planned = byName.get(entry.name);
        if (!planned?.composed) return "stub";
        if (deployed.externals.length === 0) return null;
        const owner = helperOwner(installs, entry.name);
        return owner ? { urlBase: helperUrlBase(owner.id), tokenEnv } : "stub";
      },
    });
  }

  /**
   * Compose the root with its batteries. The resulting host-composed document
   * is validated by the runtime.
   */
  private async compose(params: {
    root: GuardrailsPolicy;
    roster: HostMemberRoster;
    serverName: string;
    planned: readonly PlannedBattery[];
    composed: ComposeBatteryInput[];
    installFingerprint: string;
    /** The stored row this composition replaces, and the install rows it read. */
    expected: EffectivePolicy | null;
    previousInstalls: readonly BatteryInstall[];
    installs: readonly BatteryInstall[];
    /** When this composition is stored; its record says it was composed then. */
    now: Date;
    /**
     * Why the repository files of the root, or of a level, could not be
     * read: the composition is refused, and they are named in the refusal.
     */
    foldErrors?: readonly string[];
    /** The root with the environments' levels written in. */
    lowered: string;
  }): Promise<EffectivePolicyValues> {
    const {
      root,
      planned,
      composed,
      installFingerprint,
      expected,
      serverName,
    } = params;
    const native = await loadNative();
    const rosters = memberRosters(params.roster);
    // The environments' levels are never left out of a composition: their
    // rules, and the root's for every server told apart, would rule nothing.
    const environmentRoot = params.lowered;
    const augmentedRoot = withHostClientToolRules({
      root: withHostClientCodingAliases({
        root: environmentRoot,
        batteries: composed,
      }),
      batteries: composed,
      originalRoot: root.content,
    });
    let result = await native.composeOpenappaPolicy({
      root: augmentedRoot,
      batteries: composed,
      memberRosters: rosters,
    });
    if (
      (result.content ?? null) === null &&
      augmentedRoot !== environmentRoot
    ) {
      result = await native.composeOpenappaPolicy({
        root: environmentRoot,
        batteries: composed,
        memberRosters: rosters,
      });
    }
    // A root refused as written says so in its own words: its errors name
    // the text the organization saved, not the one composed from it.
    if ((result.content ?? null) === null && environmentRoot !== root.content) {
      const written = await native.composeOpenappaPolicy({
        root: root.content,
        batteries: composed,
        memberRosters: rosters,
      });
      if ((written.content ?? null) === null) result = written;
    }
    // A refused composition carries no document. napi renders that absence as
    // `undefined`, not the `null` the generated typing spells, so normalize it
    // before deciding whether the runtime refused: an identity test against
    // `null` alone silently stores a refusal as a clean composition. Files a
    // level includes that cannot be read refuse it too: the level's rules
    // would compose without them, where the root's unread files are refused
    // by the runtime itself.
    const composedContent =
      (params.foldErrors?.length ?? 0) > 0 ? null : (result.content ?? null);
    const accepted =
      composedContent === null
        ? null
        : await withHostToolRules({
            composed: composedContent,
            serverName,
            validate: (text) => native.validateHostedOpenappaPolicy(text),
          });
    const values = (
      content: string,
      error: string | null,
      served: (contentHash: string) => ServedComposition,
    ) => {
      const contentHash = hash(content);
      return {
        content,
        contentHash,
        rootRevision: root.revision,
        installFingerprint,
        error,
        served: served(contentHash),
      };
    };
    if (accepted === null) {
      const error = [
        ...(params.foldErrors ?? []),
        ...result.errors,
        ...heldBack(planned).map(heldBackNote),
      ].join("\n");
      // The root alone is no longer enforceable — its include entries are the
      // host's to answer — so a refusal keeps the last composition that
      // opened, and says which one that is.
      const carried = expected
        ? carriedServed({ expected, installs: params.previousInstalls })
        : null;
      // A composition stored before a host rule existed takes it here too, so
      // a refusal does not strand its peer reads.
      return expected && carried
        ? values(
            await withHostToolRules({
              composed: expected.content,
              serverName,
              validate: (text) => native.validateHostedOpenappaPolicy(text),
            }),
            error,
            (contentHash) => ({ ...carried, contentHash }),
          )
        : values(root.content, error, (contentHash) => ({
            v: 1,
            kind: "root_only",
            contentHash,
            rootRevision: root.revision,
          }));
    }
    return values(accepted, null, (contentHash) =>
      servedRecord({
        batteries: planned,
        installs: params.installs,
        contentHash,
        rootRevision: root.revision,
        composedAt: params.now,
      }),
    );
  }

  /**
   * Resolve what the root declares, with the stored credential bindings applied,
   * into the batteries it composes and the install rows that composition
   * implies, without writing anything. The planned root carries the bound text.
   */
  private async plan(params: {
    organizationId: string;
    root: GuardrailsPolicy;
    /** Catalogs the organization already governs; read even if no target names them. */
    governed: readonly string[];
    /** Levels read as these texts, for a check before a save. */
    level?: LevelReplacement | readonly LevelReplacement[];
  }): Promise<PlannedComposition> {
    const { organizationId, governed } = params;
    const bound = await openappaDeclarations.resolveWithBindings({
      organizationId,
      content: params.root.content,
    });
    const { credentialSource } = bound;
    // A root whose repository files cannot be read composes as written: the
    // runtime refuses its unanswered entries, and the last composition stays.
    const root = {
      ...params.root,
      content: bound.foldErrors ? params.root.content : bound.content,
    };
    // The environments' levels are written into the root before anything
    // reads what it binds: a level binds a battery to its environment's
    // servers, and every server told apart is a target of its own.
    const {
      levels,
      environmentOf,
      foldErrors: levelFoldErrors,
    } = await guardrailsPolicyService.levels({
      organizationId,
      root: params.root.content,
      ...(params.level ? { replacing: params.level } : {}),
    });
    const foldErrors = [
      ...(bound.foldErrors ?? []),
      ...(levelFoldErrors ?? []),
    ];
    const bindable = await this.bindableKeys(organizationId);
    // The batteries the named environments connect for their own servers:
    // the entries only they include, and the keys each of them binds.
    const connections = await this.environmentConnections({
      organizationId,
      entries: bound.resolution.entries,
      levels,
      bindable,
    });
    const resolution: PolicyResolution = {
      ...bound.resolution,
      entries: [...bound.resolution.entries, ...connections.entries],
    };
    const inPolicy = new Set(
      bound.resolution.entries.map((entry) => entry.name),
    );
    const { deployed, scoped } = deployConnections({
      resolution,
      inPolicy,
      own: connections.own,
      keyOf: (variable) => resolution.credentials[variable] ?? null,
      bindable,
    });
    const lowered = lowerEnvironmentLevels({
      root: root.content,
      written: params.root.content,
      levels,
      ...(connections.own.size > 0
        ? {
            batteries: {
              include: connections.entries.map((entry) => entry.entry),
              scoped,
            },
          }
        : {}),
    });
    const toldApart = new Set(lowered.keys);
    const prefixes = await catalogToolPrefixes(organizationId, {
      // A target may name one environment's server: its prefix carries the tools.
      targets: [...lowered.aliases.values()].flatMap((targets) =>
        targets.map((target) => namespaceParts(target).prefix),
      ),
      catalogIds: governed,
    });
    const toldApartIn = new Map(
      levels.flatMap((level) =>
        toldApart.has(level.key)
          ? [[level.key, new Set(level.servers)] as const]
          : [],
      ),
    );
    const toldApartServers = new Set(
      [...toldApartIn.values()].flatMap((servers) => [...servers]),
    );
    // A server no environment tells apart keeps its plain name: a built-in
    // one, which serves every environment, one in the built-in environment,
    // whose servers the policy itself rules, and tools under a prefix other
    // than their server's own.
    const plain = (catalogId: string, prefix: string) => {
      const key = environmentOf.get(catalogId);
      return key === undefined || !toldApartIn.get(key)?.has(prefix);
    };
    const roster = await this.hostMemberRoster({
      organizationId,
      resolution,
      deployed,
    });
    const aliases = lowered.aliases;
    const reads = (entry: (typeof resolution.entries)[number]) =>
      entry.battery ? declaredCredentials(entry.battery) : [];
    const readers = new Map<string, string[]>();
    for (const entry of resolution.entries)
      for (const variable of reads(entry))
        readers.set(variable, [...(readers.get(variable) ?? []), entry.name]);
    // Two entries answering one name compose to nothing the runtime accepts and
    // derive one row apiece for the same battery. `validate` refuses such a
    // document; one already stored resolves to nothing rather than to whichever
    // entry happens to be read last.
    const duplicated = new Set(
      resolution.entries
        .filter(
          (entry, index) =>
            resolution.entries.findIndex(
              (other) => other.name === entry.name,
            ) !== index,
        )
        .map((entry) => entry.name),
    );
    const drafts = resolution.entries.map((entry) => {
      const scope = batteryScope(entry.battery);
      const organizationWide = scope === "organization";
      const namespaces = entry.battery?.namespaces ?? [];
      const own = connections.own.get(entry.name);
      // A battery the policy itself includes reaches every server its names
      // stand for. One only named environments connect reaches their
      // servers alone, under the names it is written for there.
      const reached = inPolicy.has(entry.name)
        ? namespaces.flatMap((namespace) => aliases.get(namespace) ?? [])
        : [...(own?.keys() ?? [])].flatMap((key) =>
            namespaces.flatMap((namespace) => {
              const name = serverIdentity({
                prefix: namespace,
                environmentKey: key,
              });
              return aliases.get(name) ?? [name];
            }),
          );
      const bound = reached.map((written) => {
        const { prefix, environmentKey: key } = namespaceParts(written);
        const carrying = [...(prefixes.byPrefix.get(prefix) ?? [])];
        // A target that names one environment's server is that one's
        // alone; a plain name is the server of every environment that is
        // not told apart.
        const catalogs = new Set(
          carrying.filter((id) =>
            key === null ? plain(id, prefix) : environmentOf.get(id) === key,
          ),
        );
        // Servers of one name are told apart by environment: only two
        // under one name leave a target ambiguous.
        return {
          target: prefix,
          environment: key,
          catalogs,
          ambiguous: catalogs.size > 1,
        };
      });
      // A plain name whose servers are each told apart stands for no server
      // itself: its environments' servers answer for it, or their own lines
      // say what the name stands for there.
      const servers = bound.filter(
        (server, index) =>
          !(
            server.environment === null &&
            server.catalogs.size === 0 &&
            toldApartServers.has(server.target)
          ) &&
          bound.findIndex(
            (other) =>
              other.target === server.target &&
              other.environment === server.environment,
          ) === index,
      );
      // A battery with targets is missing its credentials until every variable
      // its multi-user target reads is bound, though its base alone composes.
      const credentials = reads(entry).map((variable) => ({
        variable,
        key: resolution.credentials[variable] ?? null,
        source: credentialSource[variable] ?? null,
        readers: readers.get(variable) ?? [],
      }));
      const catalogIds = [
        ...new Set(servers.flatMap(({ catalogs }) => [...catalogs])),
      ];
      const statusOf = (
        read: ReadonlyArray<{ variable: string; key: string | null }>,
      ) =>
        batteryStatus({
          resolved: entry.battery !== null && !duplicated.has(entry.name),
          credentials: read,
          bindable,
          governs: organizationWide
            ? { kind: "organization" }
            : {
                kind: "catalogs",
                servers,
                conflicting: catalogIds.some((catalogId) =>
                  prefixes.conflicting.has(catalogId),
                ),
              },
        });
      // Whether it composes depends only on what the chosen deployment reads:
      // a base waiting on its target's credentials still composes. With
      // connections of their own, its lookups are written only for the
      // environments whose credentials are ready, so it waits on none.
      const deploysWith = new Set(deployed.get(entry.entry)?.credentials);
      const composed = composes({
        status: statusOf(
          own
            ? []
            : credentials.filter(({ variable }) => deploysWith.has(variable)),
        ),
        scope,
      });
      // A battery only environments connect reads no key of the
      // organization: it is active once one of them is ready.
      const status = statusOf(
        !inPolicy.has(entry.name) &&
          [...(own?.values() ?? [])].some((connection) => connection.ready)
          ? []
          : credentials,
      );
      const serverViews = servers.map(({ target, environment, catalogs }) => ({
        target,
        environment,
        catalogId: catalogs.size === 1 ? ([...catalogs][0] as string) : null,
      }));
      const environmentConnections = [...(own ?? [])]
        .map(([key, connection]) => {
          const reachedHere = servers.filter(
            (server) => server.environment === key,
          );
          return {
            environment: key,
            ready: connection.ready,
            status: batteryStatus({
              resolved: entry.battery !== null && !duplicated.has(entry.name),
              credentials: connection.credentials,
              bindable,
              governs: {
                kind: "catalogs",
                servers: reachedHere,
                conflicting: reachedHere.some(({ catalogs }) =>
                  [...catalogs].some((catalogId) =>
                    prefixes.conflicting.has(catalogId),
                  ),
                ),
              },
            }),
            credentials: connection.credentials,
            servers: serverViews.filter((server) => server.environment === key),
          };
        })
        .sort((a, b) => a.environment.localeCompare(b.environment));
      return {
        entry,
        scope,
        servers,
        serverViews,
        credentials,
        catalogIds,
        status,
        composed,
        connections: environmentConnections,
      };
    });
    // A tool rule routes to an annotator from the root or from a battery that
    // composes its own rules; a stubbed battery's rules route nothing.
    const routed = new Set([
      ...resolution.routedAnnotators,
      ...lowered.routedAnnotators,
      ...drafts
        .filter(({ composed }) => composed)
        .flatMap(
          ({ entry }) => deployed.get(entry.entry)?.routedAnnotators ?? [],
        ),
    ]);
    const batteries: PlannedBattery[] = [];
    const rows = new Map<string, BatteryInstallRow>();
    for (const draft of drafts) {
      const { entry, scope, servers, serverViews, credentials, catalogIds } =
        draft;
      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      // A root file can bind aliases without going through createInstall. Keep
      // the blocking base in force if the catalog no longer matches the target.
      if (entry.name === WORKSPACE_BATTERY && draft.composed && entry.battery) {
        const [id] = catalogIds;
        const valid =
          id &&
          catalogIds.length === 1 &&
          (await requireDriveCatalog(organizationId, id)
            .then(({ prefix }) =>
              servers.every((server) => server.target === prefix),
            )
            .catch((error) => {
              if (error instanceof ApiError) return false;
              throw error;
            }));
        if (!valid) {
          draft.status = "unavailable";
          deployed.set(
            entry.entry,
            deployBattery({
              battery: entry.battery,
              isBound: () => false,
              sandboxEnabled: false,
            }),
          );
        }
      }
      // SPDX-SnippetEnd
      const organizationWide = scope === "organization";
      // Nothing consults an organization-wide battery no rule routes to.
      const status =
        organizationWide &&
        draft.status === "active" &&
        !(deployed.get(entry.entry)?.annotators ?? []).some((annotator) =>
          routed.has(annotator),
        )
          ? "unrouted"
          : draft.status;
      const bindings: BatteryCredentialBindings = Object.fromEntries(
        credentials
          .filter((credential) => credential.key !== null)
          .map((credential) => [credential.variable, credential.key as string]),
      );
      batteries.push({
        entry: entry.entry,
        name: entry.name,
        source: entry.source,
        packageHash: entry.packageHash,
        line: entry.line,
        status,
        scope,
        composed: draft.composed,
        helpers: entry.battery?.helpers ?? [],
        servers: serverViews,
        credentials,
        organization: inPolicy.has(entry.name),
        connections: draft.connections,
      });
      for (const catalogId of organizationWide ? [null] : catalogIds) {
        const key = rowKey({ batteryName: entry.name, catalogId });
        if (rows.has(key)) continue;
        // A server reads its environment's own connection once that one is
        // ready, and the organization's until then.
        const connection =
          catalogId === null
            ? undefined
            : draft.connections.find(
                ({ environment }) =>
                  environment === environmentOf.get(catalogId),
              );
        rows.set(key, {
          batteryName: entry.name,
          catalogId,
          status: connection ? connection.status : status,
          target: deployed.get(entry.entry)?.target?.name ?? null,
          packageHash: entry.packageHash,
          lastError: null,
          credentialBindings: connection?.ready
            ? boundKeys(connection.credentials)
            : bindings,
        });
      }
    }
    const declared = new Set(
      resolution.entries.flatMap((entry) => entry.battery?.namespaces ?? []),
    );
    // The names the environments' own rules and lines are written under.
    const namedByLevels = new Set(
      levels.flatMap((level) => levelNamespaces(level.content)),
    );
    return {
      root,
      resolution,
      deployed,
      roster,
      serverName: archestraMcpBranding.serverName,
      batteries,
      rows: [...rows.values()],
      lowered,
      levels: levels.map((level) => ({
        key: level.key,
        content: level.content,
      })),
      // A line the policy's own rules are written under binds them to a
      // server, as a rename leaves one, and so does one an environment's
      // rules are written under: neither is unused.
      unusedAliases: resolution.aliases.filter(
        (alias) =>
          !declared.has(alias.namespace) &&
          !namedByLevels.has(alias.namespace) &&
          !namesServerGuardrails({
            content: root.content,
            prefix: alias.namespace,
            aliasTargets: false,
          }),
      ),
      ...(bound.included ? { included: bound.included } : {}),
      ...(foldErrors.length > 0 ? { foldErrors } : {}),
    };
  }

  /**
   * The batteries the named environments connect for their own servers: each
   * bundled battery a level includes, with the keys that environment binds
   * for it. A battery the policy does not include itself is resolved here,
   * as the bundled battery of that name. One the policy includes as an
   * uploaded package stays the policy's: an environment's own connection
   * runs bundled helper code only, so it follows the policy's there.
   */
  private async environmentConnections(params: {
    organizationId: string;
    /** The entries the policy itself includes. */
    entries: readonly EntryResolution[];
    levels: readonly EnvironmentLevel[];
    bindable: ReadonlySet<string>;
  }): Promise<EnvironmentConnections> {
    const { organizationId, bindable } = params;
    const connecting = new Map<string, string[]>();
    for (const level of params.levels) {
      if (level.key === DEFAULT_ENVIRONMENT_KEY) continue;
      for (const name of levelBatteries(level.written ?? level.content))
        connecting.set(name, [...(connecting.get(name) ?? []), level.key]);
    }
    const own: EnvironmentConnections["own"] = new Map();
    const entries: EntryResolution[] = [];
    if (connecting.size === 0) return { own, entries };
    const stored =
      await OpenAppaEnvironmentCredentialBindingModel.list(organizationId);
    for (const [name, keys] of [...connecting].sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      const included = params.entries.find((entry) => entry.name === name);
      if (included && included.entry !== bundledEntry(name)) continue;
      const battery = included
        ? included.battery
        : await openappaDeclarations.resolveInstalled({
            organizationId,
            name,
            packageHash: null,
          });
      // A battery made of annotators alone rules the organization, not an
      // environment's servers: it is the policy's to include.
      if (battery && batteryScope(battery) === "organization") continue;
      if (!included)
        entries.push({
          entry: bundledEntry(name),
          name,
          line: 0,
          source: "bundled",
          packageHash: null,
          battery,
        });
      const variables = battery ? declaredCredentials(battery) : [];
      own.set(
        name,
        new Map(
          keys.sort().map((key) => {
            const credentials = variables.map((variable) => ({
              variable,
              key:
                stored.find(
                  (binding) =>
                    binding.environmentRef === key &&
                    binding.variable === variable,
                )?.credentialKey ?? null,
            }));
            return [
              key,
              {
                credentials,
                ready: credentials.every(
                  (credential) =>
                    credential.key !== null && bindable.has(credential.key),
                ),
              },
            ] as const;
          }),
        ),
      );
    }
    return { own, entries };
  }

  /** Keys of the organization's credential definitions holding an organization value. */
  /**
   * The organization's members by the GitHub account they connected, for the
   * member roster deployed targets look people up in. A GitHub App bound to
   * one of their audience helpers that is not GitHub.com's answers for other
   * accounts, so then nobody is known.
   */
  async hostMemberRoster(params: {
    organizationId: string;
    resolution: PolicyResolution;
    deployed: DeployedEntries;
  }): Promise<HostMemberRoster> {
    const { organizationId, resolution } = params;
    const targets = [...params.deployed.values()].filter(
      (deployed) => deployed.target !== null,
    );
    if (targets.length === 0) return new Map();
    const keys = targets.flatMap(({ externals }) =>
      externals.flatMap(({ kind, tokenEnv }) => {
        const key = tokenEnv && resolution.credentials[tokenEnv];
        return kind === "audience" && key ? [key] : [];
      }),
    );
    const definitions = await RuntimeCredentialDefinitionModel.findByKeys({
      organizationId,
      keys,
    });
    const foreign = [...definitions.values()].some(
      ({ kind, githubUrl }) =>
        kind === "github_app" &&
        (githubUrl ?? GITHUB_COM_API_URL) !== GITHUB_COM_API_URL,
    );
    return foreign
      ? new Map()
      : RuntimeCredentialConnectionModel.listGitHubRoster(organizationId);
  }

  private async bindableKeys(
    organizationId: string,
  ): Promise<ReadonlySet<string>> {
    const [connected, definitions] = await Promise.all([
      RuntimeCredentialConnectionModel.listOrganizationCredentialIds(
        organizationId,
      ),
      RuntimeCredentialDefinitionModel.list(organizationId),
    ]);
    return new Set(
      definitions
        .filter(
          (definition) =>
            definition.allowOrganization && connected.includes(definition.key),
        )
        .map((definition) => definition.key),
    );
  }

  /** Bundled batteries and the newest stored package of every uploaded name. */
  private async availableBatteries(
    organizationId: string,
  ): Promise<AvailableBatteries> {
    const available: AvailableBatteries = new Map();
    for (const bundled of await openappaDeclarations.bundledBatteries())
      available.set(bundled.name, {
        source: "bundled",
        contentHash: null,
        package: bundled,
      });
    // One stored package's bytes say nothing about another's, so the newest
    // version of every name is inspected concurrently, bounded like a recompile.
    const newest =
      await OpenAppaBatteryPackageModel.listNewestPerName(organizationId);
    const inspected = await mapWithConcurrency(
      newest,
      RECOMPILE_CONCURRENCY,
      (stored) =>
        openappaDeclarations.resolveNewestStored({
          organizationId,
          name: stored.name,
          newest: stored.contentHash,
        }),
    );
    inspected.forEach((result, index) => {
      const name = newest[index]?.name;
      if (result.status === "rejected" || !result.value || !name) return;
      available.set(name, {
        source: "upload",
        contentHash: result.value.contentHash,
        package: result.value.battery,
      });
    });
    return available;
  }

  /**
   * The battery as the latest composition sees it, after the write that changed
   * it, with the derived row that write stands for when the composition kept
   * one: the audit trail records the write against that row.
   */
  private async batteryView(params: {
    organizationId: string;
    name: string;
    catalogId: string | null;
  }): Promise<BatteryWriteResult> {
    const { batteries, installs } = await this.recompose(params.organizationId);
    const battery = batteries.find(
      (candidate) => candidate.name === params.name,
    );
    if (!battery)
      throw new ApiError(404, `The policy does not include ${params.name}`);
    const row = installs.find(
      (install) =>
        install.batteryName === params.name &&
        install.catalogId === params.catalogId,
    );
    return { battery, installId: row?.id ?? null };
  }

  /**
   * Apply declaration edits to the latest revision and save them. A save that
   * lost the revision race re-reads and re-edits, so an edit is never computed
   * against a document that is no longer the latest.
   */
  private async editRoot(params: {
    organizationId: string;
    userId: string;
    edits: (latest: GuardrailsPolicy) => Promise<PolicyEditInput[]>;
  }): Promise<void> {
    const { organizationId, userId } = params;
    const native = await loadNative();
    for (let attempt = 0; attempt < EDIT_ATTEMPTS; attempt++) {
      const latest = await guardrailsPolicyService.get(organizationId);
      const edits = await params.edits(latest);
      if (edits.length === 0) return;
      const edited = await native.editOpenappaPolicy(latest.content, edits);
      if (edited.content === undefined || edited.content === null)
        throw new ApiError(400, edited.errors.join("\n"));
      // The editor is idempotent: a document that already says what the edits
      // ask for comes back byte for byte and needs no revision.
      if (edited.content === latest.content) return;
      try {
        await guardrailsPolicyService.update({
          organizationId,
          userId,
          content: edited.content,
          expectedRevision: latest.revision,
        });
        return;
      } catch (error) {
        if (
          !(error instanceof ApiError) ||
          error.internalCode !== GUARDRAILS_REVISION_CONFLICT
        )
          throw error;
      }
    }
    throw new ApiError(
      409,
      "This policy is being changed by someone else. Retry shortly.",
    );
  }

  private async reconcileAliases(params: {
    organizationId: string;
    catalogId: string;
    userId: string;
    renames: ReadonlyMap<string, string>;
  }): Promise<void> {
    const { organizationId, catalogId, userId } = params;
    // A prefix another server still carries stays that server's alias
    // target: the renamed one was named beside it with its guardrails.
    const carried = await catalogToolPrefixes(organizationId, {
      targets: [...params.renames.keys()],
      catalogIds: [],
    });
    const renames = new Map(
      [...params.renames].filter(([from]) => !carried.byPrefix.get(from)?.size),
    );
    if (renames.size === 0) return;
    const latest = await guardrailsPolicyService.get(organizationId);
    const resolution = await openappaDeclarations.resolve({
      organizationId,
      content: latest.content,
    });
    const stale = resolution.aliases.filter((alias) =>
      alias.servers.some((target) => renames.has(target)),
    );
    if (stale.length === 0) return;
    if ((await OpenAppaGithubSyncModel.find(organizationId))?.interval) {
      logger.warn(
        {
          organizationId,
          catalogId,
          staleTargets: stale.flatMap((alias) =>
            alias.servers.filter((target) => renames.has(target)),
          ),
        },
        "OpenAPPA alias targets still spell a renamed catalog; the repository owns this policy",
      );
      return;
    }
    try {
      await this.editRoot({
        organizationId,
        userId,
        edits: async (current) => {
          const declarations = await openappaDeclarations.resolve({
            organizationId,
            content: current.content,
          });
          return declarations.aliases
            .filter((alias) =>
              alias.servers.some((target) => renames.has(target)),
            )
            .map((alias) => ({
              kind: "bindServers",
              namespace: alias.namespace,
              servers: [
                ...new Set(
                  alias.servers.map((target) => renames.get(target) ?? target),
                ),
              ],
            }));
        },
      });
    } catch (error) {
      logger.warn(
        {
          organizationId,
          catalogId,
          staleTargets: stale.flatMap((alias) =>
            alias.servers.filter((target) => renames.has(target)),
          ),
          error,
        },
        "OpenAPPA alias targets could not follow a catalog rename",
      );
    }
  }

  /**
   * A bundled battery's bytes move with the platform, not with the text, so a
   * pin bump can widen what an included battery reads with no user write. Every
   * grant the new composition holds that the previous one did not is logged, so
   * the growth is in the audit trail even though no one authored it.
   */
  private logGrantGrowth(params: {
    organizationId: string;
    previous: BatteryInstall[];
    next: BatteryInstallRow[];
  }): void {
    const grants = (
      rows: ReadonlyArray<{
        batteryName: string;
        credentialBindings: BatteryCredentialBindings;
      }>,
    ) =>
      [
        ...new Map(
          rows.flatMap((row) =>
            Object.entries(row.credentialBindings).map(
              ([variable, key]) =>
                [
                  grantKey({ battery: row.batteryName, variable }),
                  { battery: row.batteryName, variable, key },
                ] as const,
            ),
          ),
        ).values(),
      ].sort((a, b) => a.battery.localeCompare(b.battery));
    const added = addedGrants(grants(params.previous), grants(params.next));
    if (added.length === 0) return;
    logger.warn(
      { organizationId: params.organizationId, grants: added },
      "OpenAPPA composition grants credentials the previous composition did not",
    );
  }

  /** The alias targets an attach to one catalog binds: its synced tool prefixes. */
  private async attachTargets(params: {
    organizationId: string;
    catalogId: string;
  }): Promise<{ targets: ReadonlySet<string>; readiness: AttachReadiness }> {
    const { organizationId, catalogId } = params;
    const prefixes = await catalogToolPrefixes(organizationId, {
      targets: [],
      catalogIds: [catalogId],
    });
    const targets = prefixes.byCatalog.get(catalogId) ?? new Set<string>();
    const readiness: AttachReadiness = prefixes.conflicting.has(catalogId)
      ? "conflicting"
      : targets.size === 0
        ? "unsynced"
        : "ready";
    return { targets, readiness };
  }

  /**
   * The catalog an install governs, or null for a battery made of annotators
   * alone, which governs the organization. Each kind refuses the other's request.
   */
  private async installCatalog(params: {
    organizationId: string;
    battery: NativeBatteryPackage;
    catalogId: string | null;
  }) {
    const { organizationId, battery, catalogId } = params;
    const organizationWide = batteryScope(battery) === "organization";
    if (organizationWide && catalogId !== null)
      throw new ApiError(
        400,
        `${battery.name} is made of annotators alone and governs the organization, not a catalog. Install it without one.`,
      );
    if (!organizationWide && catalogId === null)
      throw new ApiError(
        400,
        `${battery.name} governs MCP servers. Name the catalog to attach it to.`,
      );
    return catalogId === null
      ? null
      : this.requireCatalog({ organizationId, catalogId });
  }

  /** The alias edits that attach or detach one catalog from an included battery. */
  private async catalogBindingEdits(params: {
    organizationId: string;
    /** The policy text the resolution was read from. */
    content: string;
    resolution: PolicyResolution;
    catalog: { id: string; name: string };
    batteryName: string;
    namespaces: readonly string[];
    enabled: boolean | undefined;
  }): Promise<PolicyEditInput[]> {
    const { organizationId, resolution, catalog, batteryName, namespaces } =
      params;
    const { targets, readiness } = await this.attachTargets({
      organizationId,
      catalogId: catalog.id,
    });
    switch (params.enabled) {
      case true:
        assertAttachable({ catalog: catalog.name, readiness });
        return bindEdits({ resolution, namespaces, targets });
      case false: {
        const unbind = unbindEdits({
          resolution,
          namespaces,
          targets,
          keep: await keptNamespaces({
            organizationId,
            content: params.content,
            resolution,
            batteryName,
            namespaces,
          }),
        });
        assertDetaches({
          edits: unbind,
          battery: batteryName,
          catalog: catalog.name,
        });
        return unbind;
      }
      case undefined:
        return [];
    }
  }

  private async requireCatalog(params: {
    organizationId: string;
    catalogId: string;
  }) {
    const catalog = await InternalMcpCatalogModel.findById(params.catalogId, {
      expandSecrets: false,
    });
    if (
      !catalog ||
      (catalog.organizationId !== null &&
        catalog.organizationId !== params.organizationId)
    )
      throw new ApiError(404, "MCP catalog entry not found");
    return catalog;
  }
}

export const openappaBatteriesService = new OpenAppaBatteriesService();

/**
 * Every tool prefix the organization's catalogs carry: which catalog carries a
 * prefix, and which catalogs a composed alias could not tell apart.
 */
export async function catalogToolPrefixes(
  organizationId: string,
  /**
   * What the reading needs to cover: the alias targets a policy declares and the
   * catalogs it already governs. Without it every visible catalog is read, which
   * only the migration step and a bare listing need.
   */
  scope?: { targets: readonly string[]; catalogIds: readonly string[] },
): Promise<CatalogPrefixes> {
  const visible =
    await InternalMcpCatalogModel.findIdsVisibleToOrganization(organizationId);
  return prefixesOf(
    await ToolModel.getToolNamesByCatalogIds(
      scope ? await scopedCatalogIds({ visible, scope }) : visible,
    ),
  );
}

/**
 * The catalogs a scoped reading covers: those carrying a tool under one of the
 * declared targets, plus the ones already governed. Whether a catalog is a
 * naming conflict depends on every tool it carries, so the catalogs are settled
 * first and their tools read afterwards.
 */
async function scopedCatalogIds(params: {
  visible: string[];
  scope: { targets: readonly string[]; catalogIds: readonly string[] };
}): Promise<string[]> {
  const { visible, scope } = params;
  const governed = scope.catalogIds.filter((catalogId) =>
    visible.includes(catalogId),
  );
  const matched = await ToolModel.getToolNamesByPrefixes({
    scopeCatalogIds: visible,
    prefixes: [...scope.targets],
    catalogIds: governed,
  });
  return [...new Set([...matched.map((tool) => tool.catalogId), ...governed])];
}

/**
 * Whether the stored rows already are what the plan derives. A refusal the
 * stored policy holds is the truth of every row while it holds, so rows
 * carrying it answer a plan they differ from only in status.
 */
function rowsSettled(params: {
  previous: BatteryInstall[];
  rows: readonly BatteryInstallRow[];
  held: string | null;
}): boolean {
  const { previous, rows, held } = params;
  if (previous.length !== rows.length) return false;
  const stored = new Map(previous.map((row) => [rowKey(row), row]));
  return rows.every((row) => {
    const seen = stored.get(rowKey(row));
    if (!seen || !seen.enabled) return false;
    if (seen.packageHash !== row.packageHash || seen.target !== row.target)
      return false;
    if (
      JSON.stringify(sortedBindings(seen.credentialBindings)) !==
      JSON.stringify(sortedBindings(row.credentialBindings))
    )
      return false;
    return held === null
      ? seen.status === row.status && seen.lastError === null
      : seen.status === "refused" && seen.lastError === held;
  });
}

function rowKey(row: {
  batteryName: string;
  catalogId: string | null;
}): string {
  return `${row.batteryName}\u0000${row.catalogId ?? ""}`;
}

function sortedBindings(
  bindings: BatteryCredentialBindings,
): Array<[string, string]> {
  return Object.entries(bindings).sort(([a], [b]) => a.localeCompare(b));
}

function prefixesOf(
  toolNames: ReadonlyArray<{ name: string; catalogId: string }>,
): CatalogPrefixes {
  const byCatalog = new Map<string, Set<string>>();
  const byPrefix = new Map<string, Set<string>>();
  const conflicting = new Set<string>();
  for (const tool of toolNames) {
    const { serverName } = parseFullToolName(tool.name);
    if (serverName === null) continue;
    // The adapter splits a spelled name at its last `__`; a namespace holding
    // one is no connection identity the runtime accepts as an alias target, so
    // it is never bound and the catalog carrying it is refused.
    if (serverName.includes("__")) {
      conflicting.add(tool.catalogId);
      continue;
    }
    byCatalog.set(
      tool.catalogId,
      (byCatalog.get(tool.catalogId) ?? new Set()).add(serverName),
    );
    byPrefix.set(
      serverName,
      (byPrefix.get(serverName) ?? new Set()).add(tool.catalogId),
    );
  }
  return { byCatalog, byPrefix, conflicting };
}

type AvailableBatteries = Map<
  string,
  {
    source: BatterySummary["source"];
    contentHash: string | null;
    package: NativeBatteryPackage;
  }
>;

type BatterySetup = {
  benefit: string | null;
  setup: string[];
  credentials: string[];
};

/** A catalog's battery: its install, or the match it could install. */
type CatalogBattery =
  | { battery: string; status: BatteryInstallStatus }
  | {
      battery: string;
      status: "available";
      evidence: BatteryMatchEvidence;
      /** The `include` entry that declares it. */
      include: string;
      description: string;
      namespaces: string[];
      /** Credential variables that need a runtime credential key bound. */
      credentials: string[];
      benefit: string | null;
      setup: string[];
      /** Its policy files in compose order, the target before its base. */
      files: DeployedFile[];
    };

type CatalogPrefixes = {
  byCatalog: Map<string, Set<string>>;
  byPrefix: Map<string, Set<string>>;
  /** Catalogs whose prefix holds `__`, which a composed alias cannot tell apart. */
  conflicting: Set<string>;
};

type PlannedBattery = PolicyBatteryView;

/** Members by the GitHub account they connected: the host's member roster. */
type HostMemberRoster = ReadonlyMap<GitHubUserId, string>;

/** The rosters composition fills, by the lookup name the battery targets use. */
export function memberRosters(
  roster: HostMemberRoster,
): Record<string, Record<string, string>> {
  return {
    "host-members": Object.fromEntries(
      [...roster].map(([id, email]) => [`github:${id}`, email]),
    ),
  };
}

type PlannedComposition = {
  root: GuardrailsPolicy;
  /** The root's text before its repository files were folded in. */
  resolution: PolicyResolution;
  deployed: DeployedEntries;
  roster: HostMemberRoster;
  serverName: string;
  batteries: PlannedBattery[];
  rows: BatteryInstallRow[];
  unusedAliases: PolicyDeclarationsView["unusedAliases"];
  /** The root with the environments' levels written in, as it is composed. */
  lowered: LoweredRoot;
  /** Each environment's level as it was read, by the environment's key. */
  levels: Array<{ key: string; content: string }>;
  /** The repository files folded into the root, when it includes any. */
  included?: Array<{ path: string; sha256: string; tools?: string[] }>;
  /**
   * Why the repository files of the root, or of a level, could not be read;
   * the composition is then refused.
   */
  foldErrors?: string[];
};

type Recomposition = PlannedComposition & {
  policy: EffectivePolicy;
  installs: BatteryInstall[];
};

type Slot<T> = { running: Promise<T>; queued: Promise<T> | null };

/**
 * The status precedence of the design: an entry that resolves to nothing first,
 * then a variable no key can be bound to, then an ambiguous prefix (two servers
 * in one environment carry it; the servers of one name in different
 * environments are told apart), then a target no catalog carries. A battery governing the organization has no server to
 * resolve: after its credentials, `plan` checks a rule routes to its annotators.
 */
function batteryStatus(params: {
  resolved: boolean;
  credentials: ReadonlyArray<{ variable: string; key: string | null }>;
  bindable: ReadonlySet<string>;
  governs: BatteryGovernance;
}): BatteryInstallStatus {
  const { resolved, credentials, bindable, governs } = params;
  if (!resolved) return "unavailable";
  if (
    credentials.some(
      (credential) => !credential.key || !bindable.has(credential.key),
    )
  )
    return "missing_credentials";
  switch (governs.kind) {
    case "organization":
      return "active";
    case "catalogs": {
      const { servers, conflicting } = governs;
      if (conflicting || servers.some((server) => server.ambiguous))
        return "naming_conflict";
      if (
        servers.length === 0 ||
        servers.some((server) => server.catalogs.size === 0)
      )
        return "server_missing";
      return "active";
    }
  }
}

/**
 * What a battery governs, with what its status depends on: the catalogs its
 * namespaces' aliases resolve to, or the organization, where a policy rule has
 * to route a tool to one of its annotators.
 */
type BatteryGovernance =
  | { kind: "organization" }
  | {
      kind: "catalogs";
      servers: ReadonlyArray<{
        target: string;
        catalogs: ReadonlySet<string>;
        /** Two of its catalogs answer to the name: rules cannot tell them apart. */
        ambiguous: boolean;
      }>;
      conflicting: boolean;
    };

type HeldBackStatus = Exclude<
  BatteryInstallStatus,
  "active" | "unrouted" | "refused"
>;
type HeldBackBattery = PlannedBattery & { status: HeldBackStatus };

/** The batteries a plan composes as the empty battery. */
function heldBack(batteries: readonly PlannedBattery[]): HeldBackBattery[] {
  return batteries.filter(
    (battery): battery is HeldBackBattery => !battery.composed,
  );
}

/**
 * What a held-back battery declares is absent from the composition, so a
 * refusal naming one of its declarations is fixed where the status says, not in
 * the root, which may not redeclare what an included battery declares.
 */
function heldBackNote(battery: HeldBackBattery): string {
  return `battery ${JSON.stringify(battery.name)} is held back (${battery.status}), so nothing it declares is composed; bring it back rather than redeclaring what it declares in the root: ${heldBackRemedy(battery)}`;
}

function heldBackRemedy(battery: HeldBackBattery): string {
  switch (battery.status) {
    case "unavailable":
      return "no battery package answers its include entry, or another entry answers the same battery";
    case "missing_credentials":
      return "bind each credential it reads to a runtime credential key with an organization value";
    case "naming_conflict":
      return "point its aliases.mcp targets at tool prefixes exactly one MCP server carries";
    case "server_missing": {
      const unserved = battery.servers
        .filter((server) => server.catalogId === null)
        .map((server) => JSON.stringify(server.target));
      return unserved.length === 0
        ? "point a aliases.mcp target at its namespaces"
        : `no MCP server in this deployment carries the tool prefix ${unserved.join(", ")}; install or restore that server, or point the alias at one that exists`;
    }
  }
}

// Recompose legacy rows with implicit 64 KiB limits (v2), rows that do not
// record their deployed battery target (v3), rows before host member rosters
// (v4), rows without retained original annotator bindings (v5), rows a
// same-name rebinding refused and pinned to an earlier composition (v6), and
// rows whose retirement suffix covers credential keys but not the stored
// opening policies (v7), rows that do not record what they serve (v8),
// rows that leave `yell` to the catch-all (v9), rows that dropped a retired
// name live opening policies bound differently (v10), rows that keep
// retired annotators for conversations opened under earlier policies (v11),
// rows without the empty peer read rule (v12), rows that rule the peer read
// under the default server name on a white-labeled deployment (v13), rows
// composed before host client coding tool aliases were supplied to saved
// revisions (v14), rows composed before client web_search aliases and
// session-local built-in rules were supplied to saved revisions (v15), and
// rows composed before Kilo Code built-ins, background_process management
// selectors and posture-gated subagent parity rules were supplied (v16).
const COMPOSITION_VERSION = "v16:";

/**
 * Whether a stored composition answers `root`. Revision zero is shipped policy
 * text and can change without a database revision.
 */
function answersRoot(
  stored: Pick<EffectivePolicy, "rootRevision" | "installFingerprint">,
  root: Pick<GuardrailsPolicy, "revision" | "contentHash">,
): boolean {
  return (
    stored.rootRevision === root.revision &&
    stored.installFingerprint.startsWith(COMPOSITION_VERSION) &&
    stored.installFingerprint.endsWith(
      root.revision === 0 ? `:${root.contentHash}` : "",
    )
  );
}

/**
 * What a stored composition answers: the batteries it composed, the credential
 * table and, when any is held back, the statuses its refusal explains.
 */
function compositionFingerprint(params: {
  planned: PlannedComposition;
  batteries: ComposeBatteryInput[];
  root: GuardrailsPolicy;
}): string {
  const { planned, batteries, root } = params;
  const held = heldBack(planned.batteries).map(heldBackNote);
  return (
    COMPOSITION_VERSION +
    hash(
      JSON.stringify({
        batteries,
        credentials: planned.resolution.credentials,
        roster: [...planned.roster].sort(([a], [b]) => a - b),
        serverName: planned.serverName,
        // A base composes while its target waits on a credential; the rows still move.
        statuses: planned.batteries.map(({ name, status }) => [name, status]),
        ...(held.length > 0 ? { held } : {}),
        // Absent unless the root includes repository files, so every other
        // organization keeps the fingerprint its stored composition carries.
        ...(planned.included ? { included: planned.included } : {}),
        ...(planned.foldErrors ? { foldErrors: planned.foldErrors } : {}),
        // Absent while no environment's servers are told apart, likewise.
        ...(planned.lowered.keys.length > 0
          ? { lowered: hash(planned.lowered.content) }
          : {}),
        // Absent while no environment connects a battery of its own, likewise.
        ...(planned.batteries.some(({ connections }) => connections.length > 0)
          ? {
              connections: planned.batteries.map(({ name, connections }) => [
                name,
                connections.map(({ environment, ready, credentials }) => [
                  environment,
                  ready,
                  credentials,
                ]),
              ]),
            }
          : {}),
      }),
    ) +
    (root.revision === 0 ? `:${root.contentHash}` : "")
  );
}

/**
 * How each resolved entry deploys, given the key each variable is bound to
 * and the keys that hold an organization value. Native helpers need no sandbox.
 */
function deployEntries(params: {
  resolution: PolicyResolution;
  keyOf: (variable: string) => string | null;
  bindable: ReadonlySet<string>;
  deploy?: typeof deployBattery;
}): Map<string, ReturnType<typeof deployBattery>> {
  const { resolution, keyOf, bindable, deploy = deployBattery } = params;
  const isBound = (variable: string) => {
    const key = keyOf(variable);
    return key !== null && bindable.has(key);
  };
  return new Map(
    resolution.entries.flatMap((entry) =>
      entry.battery
        ? [
            [
              entry.entry,
              deploy({
                battery: entry.battery,
                isBound,
                sandboxEnabled: sandboxRuntimeService.isEnabled,
              }),
            ] as const,
          ]
        : [],
    ),
  );
}

/**
 * What the named environments connect for their own servers: the entries
 * only they include, and, by battery name and environment key, the keys an
 * environment binds and whether every variable has one with a value.
 */
type EnvironmentConnections = {
  entries: EntryResolution[];
  own: Map<
    string,
    Map<
      string,
      {
        credentials: Array<{ variable: string; key: string | null }>;
        ready: boolean;
      }
    >
  >;
};

/** The keys of the variables that have one. */
function boundKeys(
  credentials: ReadonlyArray<{ variable: string; key: string | null }>,
): BatteryCredentialBindings {
  return Object.fromEntries(
    credentials.flatMap(({ variable, key }) =>
      key === null ? [] : [[variable, key]],
    ),
  );
}

/**
 * How each resolved entry deploys once environments connect batteries of
 * their own, and the battery namespaces written for single environments.
 *
 * The composed policy holds one copy of a battery. So one the policy does
 * not include is written for the environments that connect it, and nowhere
 * else. Its lookups, which read a credential, run where a connection is
 * ready: everywhere once the organization's is, and otherwise only in the
 * environments whose own is. Everywhere else the battery's base rules apply.
 * A battery no environment connects deploys as it always did.
 */
function deployConnections(params: {
  resolution: PolicyResolution;
  /** The names of the batteries the policy itself includes. */
  inPolicy: ReadonlySet<string>;
  own: EnvironmentConnections["own"];
  keyOf: (variable: string) => string | null;
  bindable: ReadonlySet<string>;
}): {
  deployed: Map<string, ReturnType<typeof deployBattery>>;
  scoped: Array<{ namespace: string; key: string }>;
} {
  const { resolution, inPolicy, own } = params;
  const organization = deployEntries(params);
  if (own.size === 0) return { deployed: organization, scoped: [] };
  const sandboxEnabled = sandboxRuntimeService.isEnabled;
  const deployed = new Map(organization);
  const scoped: Array<{ namespace: string; key: string }> = [];
  for (const entry of resolution.entries) {
    const connections = own.get(entry.name);
    const battery = entry.battery;
    if (!connections || !battery) continue;
    const keys = [...connections.keys()].sort();
    const ready = keys.filter((key) => connections.get(key)?.ready);
    const everywhere =
      inPolicy.has(entry.name) && organization.get(entry.entry)?.target;
    const looksUp =
      battery.multiUser !== undefined &&
      sandboxEnabled &&
      battery.multiUser.targetCredentials.length > 0;
    const lookups: readonly string[] | "everywhere" | null = everywhere
      ? "everywhere"
      : looksUp && ready.length > 0
        ? ready
        : null;
    const base: readonly string[] | "everywhere" = inPolicy.has(entry.name)
      ? "everywhere"
      : keys;
    const shape = deployedFromRow(
      battery,
      lookups === null ? null : "multi-user",
    );
    deployed.set(entry.entry, {
      ...shape,
      basePolicy:
        base === "everywhere"
          ? shape.basePolicy
          : scopeBatteryPolicy({ policy: shape.basePolicy, keys: base }),
      target:
        shape.target && lookups !== null && lookups !== "everywhere"
          ? {
              ...shape.target,
              policy: scopeBatteryPolicy({
                policy: shape.target.policy,
                keys: lookups,
              }),
            }
          : shape.target,
    });
    const written = new Set([
      ...(base === "everywhere" ? [] : base),
      ...(lookups === null || lookups === "everywhere" ? [] : lookups),
    ]);
    for (const key of written)
      for (const namespace of battery.namespaces)
        scoped.push({ namespace, key });
  }
  return { deployed, scoped };
}

/**
 * A battery with no tool namespace and at least one annotator, in its base or
 * its target, governs the organization.
 */
function batteryScope(battery: NativeBatteryPackage | null): BatteryScope {
  return battery !== null &&
    battery.namespaces.length === 0 &&
    declaredAnnotators(battery).length > 0
    ? "organization"
    : "catalogs";
}

/**
 * An include with no alias would compose as a stub governing nothing, so a
 * catalog with no prefix an alias can point at takes no battery.
 */
function assertAttachable(params: {
  catalog: string;
  readiness: AttachReadiness;
}): void {
  const { catalog, readiness } = params;
  switch (readiness) {
    case "conflicting":
      throw new ApiError(
        409,
        `The tools of ${catalog} carry a prefix holding "__", which a composed alias cannot target.`,
      );
    case "unsynced":
      throw new ApiError(
        409,
        `${catalog} has no synced tools, so there is no tool prefix to alias. Sync its tools first.`,
      );
    case "ready":
      return;
  }
}

/**
 * A derived row outlives the prefixes it was derived from until the next
 * recompose, so a detach can find nothing to edit: the aliases it would drop
 * are stale, or another included battery's. Answering success would leave the
 * text as it is, so the caller is sent to the removal that drops them.
 */
function assertDetaches(params: {
  edits: readonly PolicyEditInput[];
  battery: string;
  catalog: string;
}): void {
  const { edits, battery, catalog } = params;
  if (edits.length > 0) return;
  throw new ApiError(
    409,
    `Detaching ${catalog} leaves the policy as it is: the aliases ${battery} binds are stale or another battery's. Remove the ${battery} include to drop them.`,
  );
}

/** The alias edits that add `targets` to every namespace, keeping what is bound. */
function bindEdits(params: {
  resolution: PolicyResolution;
  namespaces: readonly string[];
  targets: ReadonlySet<string>;
}): PolicyEditInput[] {
  const { resolution, namespaces, targets } = params;
  if (targets.size === 0) return [];
  return namespaces.map((namespace) => ({
    kind: "bindServers",
    namespace,
    servers: [
      ...new Set([...boundTargets({ resolution, namespace }), ...targets]),
    ],
  }));
}

/**
 * The alias edits that take `targets` out of every namespace. An alias another
 * included battery declares is that battery's server list too, so emptying it
 * would silently un-govern it: such a namespace is left as it stands, as is
 * one that keeps a server's own rules on it (see {@link keptNamespaces}).
 */
function unbindEdits(params: {
  resolution: PolicyResolution;
  namespaces: readonly string[];
  targets: ReadonlySet<string>;
  /** Namespaces whose line stays when its last target goes. */
  keep?: ReadonlySet<string>;
}): PolicyEditInput[] {
  const { resolution, namespaces, targets, keep } = params;
  const edits: PolicyEditInput[] = [];
  const emptied: string[] = [];
  for (const namespace of namespaces) {
    const bound = boundTargets({ resolution, namespace });
    const remaining = bound.filter((target) => !targets.has(target));
    if (remaining.length === bound.length) continue;
    if (remaining.length === 0) {
      if (!keep?.has(namespace)) emptied.push(namespace);
    } else edits.push({ kind: "bindServers", namespace, servers: remaining });
  }
  if (emptied.length > 0)
    edits.push({ kind: "unbindServers", namespaces: emptied });
  return edits;
}

/**
 * The namespaces whose alias line stays when a battery lets go of its last
 * server there: the ones another included battery declares, and the ones
 * that keep a server's own rules on it. Rules the policy writes under a name
 * no server carries reach a server through that line alone, as after a
 * rename, and would name nothing without it.
 */
async function keptNamespaces(params: {
  organizationId: string;
  /** The policy text the resolution was read from. */
  content: string;
  resolution: PolicyResolution;
  batteryName: string;
  namespaces: readonly string[];
}): Promise<ReadonlySet<string>> {
  const { organizationId, content } = params;
  const kept = new Set(otherNamespaces(params.resolution, params.batteryName));
  const ruled = params.namespaces.filter(
    (namespace) =>
      !kept.has(namespace) &&
      namesServerGuardrails({
        content,
        prefix: namespace,
        aliasTargets: false,
      }),
  );
  if (ruled.length === 0) return kept;
  const carried = await catalogToolPrefixes(organizationId, {
    targets: ruled,
    catalogIds: [],
  });
  for (const namespace of ruled)
    if (!carried.byPrefix.has(namespace)) kept.add(namespace);
  return kept;
}

/** The namespaces the included batteries other than `name` declare. */
function otherNamespaces(
  resolution: PolicyResolution,
  name: string,
): ReadonlySet<string> {
  return new Set(
    resolution.entries
      .filter((entry) => entry.name !== name)
      .flatMap((entry) => entry.battery?.namespaces ?? []),
  );
}

function remainingTargets(params: {
  resolution: PolicyResolution;
  namespace: string;
  targets: ReadonlySet<string>;
}): string[] {
  return boundTargets(params).filter((target) => !params.targets.has(target));
}

function boundTargets(params: {
  resolution: PolicyResolution;
  namespace: string;
}): string[] {
  return (
    params.resolution.aliases.find(
      (alias) => alias.namespace === params.namespace,
    )?.servers ?? []
  );
}

/** Which tool prefix each renamed tool left behind and which one it carries now. */
function prefixRenames(
  renamedTools: ReadonlyArray<{ oldName: string; newName: string }>,
): Map<string, string> {
  const renames = new Map<string, string>();
  for (const { oldName, newName } of renamedTools) {
    const before = parseFullToolName(oldName).serverName;
    const after = parseFullToolName(newName).serverName;
    if (before !== null && after !== null && before !== after)
      renames.set(before, after);
  }
  return renames;
}

/**
 * Runs `work` for `key` unless a run is in flight. A call during a run queues
 * exactly one follow-up, which starts after the run ends and so sees every
 * write made before the call; a caller never joins a run that began before
 * its own write.
 */
function coalesce<T>(
  slots: Map<string, Slot<T>>,
  key: string,
  work: () => Promise<T>,
): Promise<T> {
  const slot = slots.get(key);
  if (slot) {
    slot.queued ??= slot.running
      .catch(() => undefined)
      .then(() => coalesce(slots, key, work));
    return slot.queued;
  }
  const running = work().finally(() => {
    slots.delete(key);
  });
  slots.set(key, { running, queued: null });
  return running;
}

const loadNative = () => import("@archestra/openappa-rs");

const RECOMPILE_ATTEMPTS = 3;
const RECOMPILE_CONCURRENCY = 4;
/** One read-edit-save, plus the two retries a lost revision race is allowed. */
const EDIT_ATTEMPTS = 3;
/** Base wait after a lost store, doubled per attempt and jittered on top. */
const RECOMPILE_BACKOFF_MS = 25;

function credentialBindingView(
  binding: CredentialBinding,
  bindable: ReadonlySet<string>,
): CredentialBindingView {
  return {
    variable: binding.variable,
    credentialKey: binding.credentialKey,
    hasValue: bindable.has(binding.credentialKey),
    updatedBy: binding.updatedBy,
    createdAt: binding.createdAt,
    updatedAt: binding.updatedAt,
  };
}

function recomposeBackoffMs(attempt: number): number {
  const delay = RECOMPILE_BACKOFF_MS * 2 ** attempt;
  return delay + Math.random() * delay;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function hash(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

/**
 * How the enforced composition holds a battery the current text declares;
 * null when it does not hold it, or when nothing is enforced.
 */
function servedOf(
  composition: CompositionView,
  battery: PolicyBatteryView,
): { status: BatteryInstallStatus; composed: boolean } | null {
  if (composition.served.kind === "root_only") return null;
  const enforced = enforcedBattery(composition, battery);
  return enforced.status === "pending"
    ? null
    : { status: enforced.status, composed: enforced.composed };
}

/**
 * One line when a stored composition is refused or opens again: a refusal
 * keeps serving an earlier composition, or, with none, refuses every governed
 * call. Repeating the same refusal logs nothing.
 */
function logComposition(params: {
  organizationId: string;
  held: string | null;
  policy: EffectivePolicy;
}): void {
  const { organizationId, held, policy } = params;
  if (policy.lastError === null) {
    if (held !== null)
      logger.info(
        { organizationId, rootRevision: policy.rootRevision },
        "OpenAPPA composition opened again",
      );
    return;
  }
  if (held === policy.lastError) return;
  const { served } = compositionView(policy);
  logger.warn(
    {
      organizationId,
      refusedRootRevision: policy.rootRevision,
      servedRootRevision:
        served.kind === "previous" ? served.rootRevision : null,
      error: policy.lastError,
    },
    served.kind === "root_only"
      ? "OpenAPPA composition refused; no earlier composition exists, so governed calls are refused"
      : "OpenAPPA composition refused; the runtime keeps enforcing an earlier composition",
  );
}
