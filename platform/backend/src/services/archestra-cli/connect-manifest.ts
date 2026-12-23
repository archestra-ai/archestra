import { DEFAULT_APP_NAME } from "@archestra/shared";
import {
  CONNECT_APP_COMMAND,
  CONNECT_APP_DETECT,
  CONNECT_APP_FOOTPRINT,
  CONNECT_APP_MIN_PROGRAM_VERSION,
  CONNECT_APP_PLAN_PLATFORMS,
  CONNECT_APP_QUITS,
  CONNECT_FORMAT,
  CONNECT_MIN_PROGRAM_VERSION,
  CONNECTION_SETUP_REVISION,
  type ConnectContextFile,
  type ConnectManifest,
  connectCommandReady,
  programAcceptsDeploymentUrl,
  programVersionAtLeast,
} from "@archestra/shared/connect";
import {
  INSTALLER_CLIENT_IDS,
  INSTALLER_CLIENT_LABELS,
  type InstallerClientId,
  needsAdminProxyKey,
} from "@archestra/shared/connection-setup";
import { getAppReleaseVersion } from "@/app-version";
import { archestraMcpBranding } from "@/archestra-mcp-server/branding";
import logger from "@/logging";
import OrganizationModel from "@/models/organization";
import { CONNECT_PLAN_BUILDERS } from "@/services/agent-connection-setup/plans";
import { servedProgramService } from "@/services/archestra-cli/served-program";
import type { ConnectionSetupPlatform, Organization } from "@/types";

/**
 * What `archestra connect` needs before it asks for anything: the apps this
 * deployment offers, how to find each one on the computer and which paths
 * its setup may change, and the program version and hash this deployment
 * serves. Nothing in it is secret.
 */
export async function buildConnectManifest(params: {
  platform: ConnectionSetupPlatform;
  /** The program's `<system>-<cpu>`, for the hash of its file. */
  target: string | null;
  /**
   * The version of the program that asks, from its `User-Agent`. Null: a
   * browser, or a client that does not say.
   */
  callerVersion?: string | null;
}): Promise<ConnectManifest> {
  const [organization, programVersion, served, appTargets] = await Promise.all([
    OrganizationModel.getFirst(),
    servedProgramService.getVersion(),
    servedProgramService.getServedProgram(params.target),
    servedProgramService.getAppTargets(),
  ]);
  const shown = organization?.connectionShownClientIds ?? null;
  // A plan counts only for a program that can run it, on a system the plan
  // is for: the program that asks, or else the one this deployment serves.
  // A tray icon connects every app with a plan on its own, and one too old
  // for an app's plan would fail at each try; for it the app is one of the
  // Connect page, as before the plan.
  const version = params.callerVersion ?? programVersion;
  const forPlatform = (id: InstallerClientId) => {
    const platforms = CONNECT_APP_PLAN_PLATFORMS[id];
    return platforms === undefined || platforms.includes(params.platform);
  };
  const runsPlan = (id: InstallerClientId) => {
    const minimum = CONNECT_APP_MIN_PROGRAM_VERSION[id];
    return (
      forPlatform(id) &&
      (minimum === undefined ||
        version === null ||
        programVersionAtLeast(version, minimum))
    );
  };
  return {
    format: CONNECT_FORMAT,
    ...deploymentNames(organization),
    programVersion,
    programSha256: served?.sha256 ?? null,
    appTargets,
    platformVersion: getAppReleaseVersion(),
    minProgramVersion: CONNECT_MIN_PROGRAM_VERSION,
    mcpToolPrefix: archestraMcpBranding.toolPrefix,
    resultFields: ["parts", "signIn"],
    startFields: ["exclude"],
    grantFields: ["lifetimeSeconds"],
    setupRefresh: true,
    cliGrant: true,
    grantDevice: true,
    apps: INSTALLER_CLIENT_IDS.map((id) => ({
      id,
      label: INSTALLER_CLIENT_LABELS[id],
      enabled: shown === null || shown.includes(id),
      hasPlan: Boolean(CONNECT_PLAN_BUILDERS[id]) && runsPlan(id),
      revision: CONNECTION_SETUP_REVISION[id],
      ...proxyOffer(id, organization),
      // None where the plan is not for this system: an update of the
      // program would not bring the app's setup.
      minProgramVersion: forPlatform(id)
        ? (CONNECT_APP_MIN_PROGRAM_VERSION[id] ?? null)
        : null,
      command: CONNECT_APP_COMMAND[id],
      detect: CONNECT_APP_DETECT[id].filter(
        (probe) =>
          probe.kind !== "path" ||
          !probe.os ||
          probe.os.includes(params.platform),
      ),
      footprint: CONNECT_APP_FOOTPRINT[id] ?? [],
      quitsApp: CONNECT_APP_QUITS[id] ?? false,
    })),
  };
}

/**
 * The version in the `User-Agent` of the `archestra` program
 * (`archestra/<version>`). Null for every other client.
 */
export function programVersionOfUserAgent(
  userAgent: string | undefined,
): string | null {
  return /^archestra\/(\d+\.\d+\.\d+[^\s]*)/.exec(userAgent ?? "")?.[1] ?? null;
}

/**
 * `archestra-context.json`, which the Connect page saves beside the
 * downloaded program: the address the person's browser reached this
 * deployment at (`baseUrl`), with the deployment's name and id as the
 * manifest gives them.
 */
export async function buildConnectContextFile(
  baseUrl: string,
): Promise<ConnectContextFile> {
  const organization = await OrganizationModel.getFirst();
  return {
    format: CONNECT_FORMAT,
    kind: "archestra-context",
    baseUrl,
    ...deploymentNames(organization),
  };
}

/**
 * The apps this deployment sets up with `archestra connect` from a page at
 * `origin`: it has the app's plan, serves a program at least as new as the
 * deployment and the plan need, and the program accepts the address. The
 * disconnect document gives the program's command for these apps, for the
 * case that the program lists the app's setup, and today's text beside it.
 * An app whose plan is for some systems only is one of them: the document
 * is the same for every system, and the program lists a setup only where
 * it made one.
 */
export async function programConnectApps(
  origin: string,
): Promise<ReadonlySet<InstallerClientId>> {
  if (!programAcceptsDeploymentUrl(origin)) return new Set();
  const programVersion = await servedProgramService.getVersion();
  return new Set(
    INSTALLER_CLIENT_IDS.filter((id) => {
      const hasPlan = Boolean(CONNECT_PLAN_BUILDERS[id]);
      const appMinimum = CONNECT_APP_MIN_PROGRAM_VERSION[id];
      return [CONNECT_MIN_PROGRAM_VERSION, appMinimum].every(
        (minProgramVersion) =>
          minProgramVersion === undefined ||
          connectCommandReady({ programVersion, minProgramVersion, hasPlan }),
      );
    }),
  );
}

/**
 * The stable public id of this deployment, which every receipt stores: the
 * organization's analytics instance id, already public in `/api/config`.
 * Null when it cannot be read; a plan is still useful without it.
 */
export async function connectDeploymentId(
  organization?: Pick<Organization, "analyticsInstanceId"> | null,
): Promise<string | null> {
  if (organization) return organization.analyticsInstanceId ?? null;
  try {
    return (await OrganizationModel.getFirst())?.analyticsInstanceId ?? null;
  } catch (error) {
    logger.warn({ err: error }, "connect: failed to read the deployment id");
    return null;
  }
}

// === Internal helpers

/** The deployment's id and shown name, the same in the manifest and the context file. */
function deploymentNames(
  organization: Pick<Organization, "analyticsInstanceId" | "appName"> | null,
): Pick<ConnectManifest, "deploymentId" | "appName"> {
  return {
    deploymentId: organization?.analyticsInstanceId ?? null,
    appName: organization?.appName || DEFAULT_APP_NAME,
  };
}

/** Whether the admin's key that the app's LLM Proxy part needs is there. */
function proxyOffer(
  id: InstallerClientId,
  organization: Organization | null,
): Pick<ConnectManifest["apps"][number], "proxy"> {
  if (
    !needsAdminProxyKey(id) ||
    organization?.connectionLlmProxyEnabled !== true
  ) {
    return {};
  }
  const keys = organization.connectionClientProviderKeys?.[id] ?? [];
  return { proxy: keys.length > 0 ? "ready" : "needsKey" };
}
