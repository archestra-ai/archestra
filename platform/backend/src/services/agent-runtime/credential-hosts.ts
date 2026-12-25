import { GITHUB_COM_API_URL } from "@archestra/shared";
import type { RuntimeCredentialDefinition } from "@/types";

/**
 * Where a credential may be sent. A workload's egress sidecar holds a
 * credential with a binding and puts it in place of its placeholder only on
 * HTTPS requests to these hosts and only in these headers, so the workload
 * never holds it. A credential without one reaches the workload as its real
 * value: put in place for any host, it could be sent anywhere.
 */
export type HostCredentialBinding = {
  /** Lowercase host names; `*.example.com` matches any name under it. */
  hosts: string[];
  headers: CredentialHeader[];
};

/**
 * The headers APIs read a credential from. `authorization` takes it after any
 * scheme (or inside Basic); the others take it as their whole value.
 */
const CREDENTIAL_HEADERS = [
  "authorization",
  "x-api-key",
  "api-key",
  "x-goog-api-key",
  "private-token",
] as const;
type CredentialHeader = (typeof CREDENTIAL_HEADERS)[number];

/**
 * github.com as `gh`, git and package managers use it: the API, git over
 * HTTPS, release uploads, raw files of private repositories, and GitHub
 * Packages (the container registry and the npm, Maven, NuGet and RubyGems
 * registries).
 */
const GITHUB_COM_HOSTS = [
  "api.github.com",
  "github.com",
  "uploads.github.com",
  "raw.githubusercontent.com",
  "ghcr.io",
  "npm.pkg.github.com",
  "maven.pkg.github.com",
  "nuget.pkg.github.com",
  "rubygems.pkg.github.com",
];

/**
 * The names GitHub Enterprise Server serves beside its own with subdomain
 * isolation on: uploads, raw files and its package registries.
 */
const GITHUB_ENTERPRISE_SUBDOMAINS = [
  "uploads",
  "raw",
  "containers",
  "docker",
  "npm",
  "maven",
  "nuget",
  "rubygems",
];

/**
 * A credential's binding: the hosts its definition allows, plus, for a
 * credential made for GitHub or GitLab, the hosts of the instance it names.
 * A credential with neither has none.
 */
export function hostCredentialBinding(
  definition: Pick<
    RuntimeCredentialDefinition,
    "kind" | "githubUrl" | "gitlabUrl" | "allowedHosts"
  > | null,
): HostCredentialBinding | null {
  if (!definition) return null;
  const hosts = [...definition.allowedHosts, ...serviceHosts(definition)];
  if (hosts.length === 0) return null;
  return { hosts: [...new Set(hosts)], headers: [...CREDENTIAL_HEADERS] };
}

/** The hosts of the service a GitHub or GitLab credential is made for. */
function serviceHosts(
  definition: Pick<
    RuntimeCredentialDefinition,
    "kind" | "githubUrl" | "gitlabUrl"
  >,
): string[] {
  switch (definition.kind) {
    case "github_app_user":
      // A GitHub user connection is made only through a github.com App.
      return GITHUB_COM_HOSTS;
    case "github_app": {
      if (definition.githubUrl?.replace(/\/+$/, "") === GITHUB_COM_API_URL)
        return GITHUB_COM_HOSTS;
      // GitHub Enterprise Server serves its API and git from one host.
      const host = httpsHost(definition.githubUrl);
      return host
        ? [
            host,
            ...GITHUB_ENTERPRISE_SUBDOMAINS.map(
              (subdomain) => `${subdomain}.${host}`,
            ),
          ]
        : [];
    }
    case "gitlab_token": {
      const host = httpsHost(definition.gitlabUrl);
      if (!host) return [];
      // GitLab.com's container registry has a name of its own; a
      // self-managed instance's registry is wherever its admin put it.
      return host === "gitlab.com" ? [host, "registry.gitlab.com"] : [host];
    }
    default:
      return [];
  }
}

/** The host of an https URL on the default port; anything else has none. */
function httpsHost(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    // The sidecar reads only HTTPS on port 443.
    if (parsed.protocol !== "https:" || parsed.port) return null;
    return parsed.hostname.toLowerCase();
  } catch {
    return null;
  }
}
