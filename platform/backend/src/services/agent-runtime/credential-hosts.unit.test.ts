import { describe, expect, it } from "vitest";
import { hostCredentialBinding } from "./credential-hosts";

const GITHUB_COM = [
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

function definition(
  overrides: Partial<{
    kind: "secret" | "github_app" | "github_app_user" | "gitlab_token";
    githubUrl: string | null;
    gitlabUrl: string | null;
    allowedHosts: string[];
  }>,
) {
  return {
    kind: "secret" as const,
    githubUrl: null,
    gitlabUrl: null,
    allowedHosts: [],
    ...overrides,
  };
}

const hostsOf = (credential: ReturnType<typeof definition>) =>
  hostCredentialBinding(credential)?.hosts ?? null;

describe("hostCredentialBinding", () => {
  it("binds a secret to the hosts its definition allows, in every credential header", () => {
    expect(
      hostCredentialBinding(
        definition({ allowedHosts: ["api.openai.com", "*.openai.azure.com"] }),
      ),
    ).toEqual({
      hosts: ["api.openai.com", "*.openai.azure.com"],
      headers: [
        "authorization",
        "x-api-key",
        "api-key",
        "x-goog-api-key",
        "private-token",
      ],
    });
  });

  it("leaves a secret without allowed hosts unbound", () => {
    expect(hostCredentialBinding(definition({}))).toBeNull();
    expect(hostCredentialBinding(null)).toBeNull();
  });

  it.for([
    [
      "a github.com App",
      definition({ kind: "github_app", githubUrl: "https://api.github.com" }),
    ],
    [
      "a github.com App with a trailing slash",
      definition({ kind: "github_app", githubUrl: "https://api.github.com/" }),
    ],
    ["a GitHub user connection", definition({ kind: "github_app_user" })],
  ] as const)(
    "binds %s to github.com without any setting",
    ([, credential]) => {
      expect(hostsOf(credential)).toEqual(GITHUB_COM);
    },
  );

  it("binds a GitHub Enterprise Server App to its host and its isolated subdomains", () => {
    expect(
      hostsOf(
        definition({
          kind: "github_app",
          githubUrl: "https://GHE.example.com/api/v3",
        }),
      ),
    ).toEqual([
      "ghe.example.com",
      "uploads.ghe.example.com",
      "raw.ghe.example.com",
      "containers.ghe.example.com",
      "docker.ghe.example.com",
      "npm.ghe.example.com",
      "maven.ghe.example.com",
      "nuget.ghe.example.com",
      "rubygems.ghe.example.com",
    ]);
  });

  it("binds a GitLab token to its instance", () => {
    expect(
      hostsOf(
        definition({
          kind: "gitlab_token",
          gitlabUrl: "https://gitlab.example.com",
        }),
      ),
    ).toEqual(["gitlab.example.com"]);
  });

  it("binds a GitLab.com token to GitLab.com and its container registry", () => {
    expect(
      hostsOf(
        definition({ kind: "gitlab_token", gitlabUrl: "https://gitlab.com" }),
      ),
    ).toEqual(["gitlab.com", "registry.gitlab.com"]);
  });

  it("adds a definition's own hosts to its service's", () => {
    expect(
      hostsOf(
        definition({
          kind: "github_app_user",
          allowedHosts: ["copilot-proxy.githubusercontent.com", "github.com"],
        }),
      ),
    ).toEqual([
      "copilot-proxy.githubusercontent.com",
      "github.com",
      ...GITHUB_COM.filter((host) => host !== "github.com"),
    ]);
  });

  it.for([
    // The sidecar reads HTTPS on port 443 only.
    [
      "a GitLab instance over HTTP",
      definition({ kind: "gitlab_token", gitlabUrl: "http://gitlab.internal" }),
    ],
    [
      "a GitLab instance on another port",
      definition({
        kind: "gitlab_token",
        gitlabUrl: "https://gitlab.internal:8443",
      }),
    ],
    ["a GitHub App without a URL", definition({ kind: "github_app" })],
  ] as const)("leaves %s unbound", ([, credential]) => {
    expect(hostCredentialBinding(credential)).toBeNull();
  });
});
