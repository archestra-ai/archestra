/** What a catalog entry was matched on; a name alone is a weak signal. */
type BatteryMatchEvidence = "host" | "image" | "name";

type BatteryMatchCatalog = {
  name: string;
  serverUrl?: string | null;
  localConfig?: { dockerImage?: string } | null;
};

type BatteryMatch = { battery: string; evidence: BatteryMatchEvidence };

/** Google's MCP servers whose tools the `google-workspace` battery checks. */
const GOOGLE_WORKSPACE_MCP_URLS: ReadonlySet<string> = new Set([
  "https://drivemcp.googleapis.com/mcp/v1",
  "https://docsmcp.googleapis.com/mcp/v1",
  "https://sheetsmcp.googleapis.com/mcp/v1",
  "https://slidesmcp.googleapis.com/mcp/v1",
]);

/**
 * The batteries a catalog entry stands for, strongest evidence first: a known
 * server URL host or container image outweighs a name, and a name match only
 * counts when no stronger match exists. Only batteries in `available` qualify.
 */
export function matchBatteries(
  catalog: BatteryMatchCatalog,
  available: ReadonlySet<string>,
): BatteryMatch[] {
  // Only Google's own endpoints implement these tool and account contracts.
  if (
    catalog.serverUrl &&
    GOOGLE_WORKSPACE_MCP_URLS.has(catalog.serverUrl) &&
    available.has("google-workspace")
  )
    return [{ battery: "google-workspace", evidence: "host" }];
  const host = urlHost(catalog.serverUrl);
  const image = imageRepository(catalog.localConfig?.dockerImage);
  const name = ` ${normalizeName(catalog.name)} `;
  const strong: BatteryMatch[] = [];
  const weak: BatteryMatch[] = [];
  for (const rule of BATTERY_MATCH_RULES) {
    if (!available.has(rule.battery)) continue;
    if (
      host !== null &&
      rule.hosts.some((known) => host === known || host.endsWith(`.${known}`))
    )
      strong.push({ battery: rule.battery, evidence: "host" });
    else if (
      image !== null &&
      rule.images.some((known) => imageMatches(image, known))
    )
      strong.push({ battery: rule.battery, evidence: "image" });
    else if (rule.names.some((alias) => name.includes(` ${alias} `)))
      weak.push({ battery: rule.battery, evidence: "name" });
  }
  return strong.length > 0 ? strong : weak;
}

type BatteryMatchRule = {
  battery: string;
  /** Server URL hosts, matched exactly or as a parent domain. */
  hosts: string[];
  /**
   * Container image repositories without a tag, matched exactly or as a prefix
   * path. One with a registry also matches its path under any other registry,
   * as a mirror serves it.
   */
  images: string[];
  /** Normalized catalog-name fragments (lower case, single spaces), matched on word boundaries. */
  names: string[];
};

const BATTERY_MATCH_RULES: BatteryMatchRule[] = [
  {
    battery: "cloudflare",
    hosts: ["mcp.cloudflare.com"],
    images: [],
    names: ["cloudflare"],
  },
  {
    battery: "databricks",
    hosts: ["databricks.com", "azuredatabricks.net"],
    images: [],
    names: ["databricks"],
  },
  {
    battery: "github",
    // ghe.com hosts GitHub Enterprise Cloud's remote server (copilot-api.<tenant>.ghe.com).
    hosts: ["api.githubcopilot.com", "github.com", "ghe.com"],
    images: ["ghcr.io/github/github-mcp-server", "mcp/github"],
    names: ["github"],
  },
  { battery: "grain", hosts: ["grain.com"], images: [], names: ["grain"] },
  {
    battery: "huggingface",
    hosts: ["huggingface.co", "hf.co"],
    images: [],
    names: ["hugging face", "huggingface"],
  },
  {
    battery: "kubernetes",
    hosts: [],
    images: [
      "ghcr.io/containers/kubernetes-mcp-server",
      "quay.io/containers/kubernetes_mcp_server",
    ],
    names: ["kubernetes", "openshift", "k8s"],
  },
  {
    battery: "launchdarkly",
    hosts: ["launchdarkly.com"],
    images: [],
    names: ["launchdarkly", "launch darkly"],
  },
  {
    battery: "linear",
    hosts: ["mcp.linear.app", "linear.app"],
    images: [],
    names: ["linear"],
  },
  {
    battery: "microsoft-learn",
    hosts: ["learn.microsoft.com"],
    images: [],
    names: ["microsoft learn", "ms learn", "mslearn"],
  },
  { battery: "monday", hosts: ["monday.com"], images: [], names: ["monday"] },
  {
    battery: "notion",
    hosts: ["mcp.notion.com", "notion.so", "notion.com"],
    images: ["mcp/notion"],
    names: ["notion"],
  },
  {
    battery: "pagerduty",
    hosts: ["pagerduty.com"],
    images: [],
    names: ["pagerduty", "pager duty"],
  },
  {
    battery: "posthog",
    hosts: ["mcp.posthog.com", "posthog.com"],
    images: [],
    names: ["posthog"],
  },
  {
    battery: "slack",
    hosts: ["slack.com"],
    images: ["mcp/slack"],
    names: ["slack"],
  },
];

function imageMatches(image: string, known: string): boolean {
  if (image === known || image.startsWith(`${known}/`)) return true;
  const [registry, ...rest] = known.split("/");
  const path = rest.join("/");
  return (
    registry.includes(".") && (image === path || image.endsWith(`/${path}`))
  );
}

function urlHost(serverUrl: string | null | undefined): string | null {
  if (!serverUrl) return null;
  try {
    return new URL(serverUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * The repository an image reference names, without tag or digest. A Docker Hub
 * registry prefix is dropped, since a rule names Docker Hub images bare; any
 * other registry stays part of the repository.
 */
function imageRepository(image: string | undefined): string | null {
  if (!image) return null;
  const withoutDigest = image.split("@")[0];
  const lastSlash = withoutDigest.lastIndexOf("/");
  const tagIndex = withoutDigest.indexOf(":", lastSlash + 1);
  const repository = (
    tagIndex === -1 ? withoutDigest : withoutDigest.slice(0, tagIndex)
  ).toLowerCase();
  const [registry, ...path] = repository.split("/");
  return path.length > 0 && DOCKER_HUB_REGISTRIES.has(registry)
    ? path.join("/")
    : repository;
}

const DOCKER_HUB_REGISTRIES = new Set([
  "docker.io",
  "index.docker.io",
  "registry-1.docker.io",
]);

function normalizeName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}
