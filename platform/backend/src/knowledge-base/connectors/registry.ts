import { isK8sConfigured } from "@/k8s/shared";
import type {
  Connector,
  ConnectorType,
  UserSelectableConnectorType,
} from "@/types";

/**
 * The implementation of a connector type. Each one is loaded on first use:
 * together they bring in every source system's SDK, and a deployment uses a
 * few of them at most, so the server does not load them all at startup.
 */
export async function getConnector(type: string): Promise<Connector> {
  const load = connectorLoaders[type as UserSelectableConnectorType];
  if (!load) {
    throw new Error(`Unknown connector type: ${type}`);
  }
  return load();
}

/**
 * Whether a connector type implements permission sync, answered without
 * loading its implementation. Mirrors each connector's own
 * `supportsPermissionSync`; the registry test holds the two together.
 */
export function connectorSupportsPermissionSync(type: string): boolean {
  if (!(type in connectorLoaders)) {
    throw new Error(`Unknown connector type: ${type}`);
  }
  if (type === "perforce") return isK8sConfigured();
  return !WITHOUT_PERMISSION_SYNC.has(type as UserSelectableConnectorType);
}

/**
 * The connector types that implement permission sync, so the scheduler can ask
 * the database for exactly the connectors it could schedule instead of loading
 * the fleet and filtering in memory.
 */
export function getPermissionSyncConnectorTypes(): ConnectorType[] {
  return (
    Object.keys(connectorLoaders) as UserSelectableConnectorType[]
  ).filter(connectorSupportsPermissionSync);
}

// === Internal helpers

/**
 * Only the types that actually pull from a source system. `file_upload` is
 * absent by design — its documents are pushed in by the knowledge-files page,
 * so there is nothing to sync FROM and no implementation to register.
 * `getConnector` throws for it, which is the correct answer to "sync this".
 */
const connectorLoaders: Record<
  UserSelectableConnectorType,
  () => Promise<Connector>
> = {
  jira: async () => new (await import("./jira/jira-connector")).JiraConnector(),
  confluence: async () =>
    new (
      await import("./confluence/confluence-connector")
    ).ConfluenceConnector(),
  github: async () =>
    new (await import("./github/github-connector")).GithubConnector(),
  gitlab: async () =>
    new (await import("./gitlab/gitlab-connector")).GitlabConnector(),
  servicenow: async () =>
    new (
      await import("./servicenow/servicenow-connector")
    ).ServiceNowConnector(),
  notion: async () =>
    new (await import("./notion/notion-connector")).NotionConnector(),
  sharepoint: async () =>
    new (
      await import("./sharepoint/sharepoint-connector")
    ).SharePointConnector(),
  gdrive: async () =>
    new (await import("./gdrive/gdrive-connector")).GoogleDriveConnector(),
  dropbox: async () =>
    new (await import("./dropbox/dropbox-connector")).DropboxConnector(),
  onedrive: async () =>
    new (await import("./onedrive/onedrive-connector")).OneDriveConnector(),
  outline: async () =>
    new (await import("./outline/outline-connector")).OutlineConnector(),
  asana: async () =>
    new (await import("./asana/asana-connector")).AsanaConnector(),
  linear: async () =>
    new (await import("./linear/linear-connector")).LinearConnector(),
  salesforce: async () =>
    new (
      await import("./salesforce/salesforce-connector")
    ).SalesforceConnector(),
  web_crawler: async () =>
    new (
      await import("./web-crawler/web-crawler-connector")
    ).WebCrawlerConnector(),
  perforce: async () =>
    new (await import("./perforce/perforce-connector")).PerforceConnector(),
  mfiles: async () =>
    new (await import("./mfiles/mfiles-connector")).MFilesConnector(),
  zendesk: async () =>
    new (await import("./zendesk/zendesk-connector")).ZendeskConnector(),
};

const WITHOUT_PERMISSION_SYNC: ReadonlySet<UserSelectableConnectorType> =
  new Set(["web_crawler", "zendesk"]);
