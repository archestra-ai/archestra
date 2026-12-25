import { CLAUDE_CODE_CUSTOM_HEADERS_ENV_KEY } from "@archestra/shared";
import type * as k8s from "@kubernetes/client-node";
import type {
  AgentRunEgress,
  AgentRunLaunchSpec,
} from "@/services/agent-runtime/backends/types";
import type { HostCredentialBinding } from "@/services/agent-runtime/credential-hosts";
import { parseSshPrivateKey } from "@/services/agent-runtime/ssh-key";
import type { RenewableCredential } from "@/types/renewable-credential";

/**
 * The egress sidecar holds a run's credentials next to the agent container
 * (docker_images/runtime_egress): Archestra's own, and the third-party
 * credentials whose hosts are known (a GitHub or GitLab token). The agent's
 * environment keeps the same variable names with placeholders. Its LLM proxy
 * and MCP gateway URLs point at the sidecar, which puts Archestra's
 * credentials back only on requests it forwards to the platform, and its
 * HTTPS_PROXY is the sidecar, which puts a third-party credential back only
 * on requests to that credential's hosts. A credential read from the agent's
 * environment or files is worthless anywhere else.
 */
export const AGENT_RUNTIME_EGRESS_CONTAINER_NAME = "runtime-egress";
/** The Secret key, and file name, of the bundle a new Pod starts with. */
export const AGENT_RUNTIME_EGRESS_SECRET_KEY = "bundle.json";

// Loopback only: on the Pod's address, other Pods could spend the run's
// credentials through it. An unusual port, so it does not collide with a
// development server the agent starts in the same network namespace.
const EGRESS_PORT = 39391;
const EGRESS_ORIGIN = `http://127.0.0.1:${EGRESS_PORT}`;
const EGRESS_PROXY_PORT = 39392;
const EGRESS_UID = 65532;
const LIVE_DIR = "/var/run/archestra-egress/live";
const SECRET_DIR = "/var/run/archestra-egress/secret";
/**
 * Shared with the agent container: the sidecar writes its authority's
 * certificate here, and the agent adds it to the roots it trusts.
 */
export const AGENT_RUNTIME_EGRESS_CA_DIR = "/var/run/archestra-egress/ca";
const LIVE_VOLUME = "runtime-egress-live";
const SECRET_VOLUME = "runtime-egress-credentials";
export const AGENT_RUNTIME_EGRESS_CA_VOLUME = "runtime-egress-ca";
/**
 * Where ssh finds the sidecar's SSH agent, for a workload with SSH keys. The
 * socket is in the directory the workload already shares with the sidecar.
 */
export const EGRESS_SSH_AGENT_ENV: Record<string, string> = {
  SSH_AUTH_SOCK: `${AGENT_RUNTIME_EGRESS_CA_DIR}/ssh-agent.sock`,
};
const EGRESS_COMMAND = ["node", "/app/egress.mjs"];

type CredentialKind = "virtual-key" | "gateway-token" | "runtime-binding";

/**
 * Where each Archestra credential is issued. Every other variable holding the
 * same value is an alias of it (the provider-native key variables, Claude
 * Code's token); one an Agent declares for itself holds its own value and
 * stays in the agent's environment, as any third-party credential does.
 */
const CREDENTIAL_SOURCE_ENV: Record<CredentialKind, string> = {
  "virtual-key": "ARCHESTRA_VIRTUAL_KEY",
  "gateway-token": "ARCHESTRA_MCP_GATEWAY_TOKEN",
  "runtime-binding": "ARCHESTRA_AGENT_RUNTIME_BINDING",
};

type PlatformEndpoint = "llm-proxy" | "mcp-gateway";

/** Every variable that names a platform address the agent calls. */
const PLATFORM_URL_ENV: Record<string, PlatformEndpoint> = {
  ARCHESTRA_LLM_PROXY_URL: "llm-proxy",
  ANTHROPIC_BASE_URL: "llm-proxy",
  ANTHROPIC_BEDROCK_BASE_URL: "llm-proxy",
  OPENAI_BASE_URL: "llm-proxy",
  ARCHESTRA_MCP_GATEWAY_URL: "mcp-gateway",
};

/** The endpoints each credential is sent to; no other platform path gets it. */
const CREDENTIAL_ENDPOINTS: Record<CredentialKind, PlatformEndpoint[]> = {
  "virtual-key": ["llm-proxy"],
  "gateway-token": ["mcp-gateway"],
  "runtime-binding": ["llm-proxy", "mcp-gateway"],
};

/**
 * The headers each credential is sent in. The gateway passes headers an
 * Agent allows on to its MCP servers, so the gateway token goes only in
 * Authorization, and the runtime binding only in its own header, which the
 * gateway never passes on.
 */
const CREDENTIAL_HEADERS: Record<CredentialKind, string[]> = {
  "virtual-key": ["authorization", "x-api-key", "x-archestra-virtual-key"],
  "gateway-token": ["authorization"],
  "runtime-binding": ["x-archestra-runtime-binding"],
};

export type AgentRuntimeEgressBundle = {
  taskId: string;
  /** The platform; absent for an MCP server, which sends nothing there through the sidecar. */
  upstream?: string;
  replacements: Array<
    [placeholder: string, value: string, paths: string[], headers: string[]]
  >;
  /** Third-party credentials, each for the hosts it belongs to. */
  hosts?: Array<
    [placeholder: string, value: string, hosts: string[], headers: string[]]
  >;
  /** SSH keys the sidecar signs in with: public key line, PKCS#8 PEM. */
  sshKeys?: Array<[publicKey: string, privateKey: string]>;
  /** The HTTP proxy the run's environment names, which the sidecar uses. */
  proxy?: string;
  /** Extra CA certificates (PEM) the sidecar trusts for those hosts. */
  ca?: string;
};

/** The proxy variables a client may read, in both spellings. */
const PROXY_ENV = ["HTTPS_PROXY", "https_proxy"];
const NO_PROXY_ENV = ["NO_PROXY", "no_proxy"];
/** Requests to the sidecar itself, and anything on loopback, go direct. */
const LOOPBACK = ["127.0.0.1", "localhost", "::1"];

/**
 * A turn's placeholder for one credential. Derived from the turn's task, so a
 * process left over from an earlier turn holds a placeholder the sidecar no
 * longer knows, just as it held a revoked credential before.
 */
function egressPlaceholder(kind: CredentialKind, taskId: string): string {
  return `${PLACEHOLDER_PREFIX}${kind}-${taskId}`;
}

const PLACEHOLDER_PREFIX = "archestra-egress-";

/** Whether a value is one of the sidecar's placeholders. */
export function isEgressPlaceholder(value: string): boolean {
  return value.startsWith(PLACEHOLDER_PREFIX);
}

/**
 * A workload's placeholder for a third-party credential, named for its
 * variable; `id` is the turn or the MCP server.
 */
export function hostPlaceholder(key: string, id: string): string {
  return `${PLACEHOLDER_PREFIX}${key.toLowerCase()}-${id}`;
}

/**
 * The agent's environment with placeholders, and the sidecar's bundle.
 * A variable is rewritten only when its whole value is a credential, and the
 * result is checked: a credential still visible to the agent throws rather
 * than launching a run the sidecar does not protect.
 */
export function applyEgressSidecar(
  spec: Pick<
    AgentRunLaunchSpec,
    | "taskId"
    | "env"
    | "secretEnv"
    | "hostCredentials"
    | "sshKeys"
    | "renewableCredentials"
  >,
  egress: AgentRunEgress,
): {
  env: Record<string, string>;
  secretEnv: Record<string, string>;
  renewableCredentials: Record<string, RenewableCredential> | undefined;
  bundle: AgentRuntimeEgressBundle;
} {
  const credentials = new Map<string, CredentialKind>();
  const placeholders = new Map<string, string>();
  for (const [kind, name] of Object.entries(CREDENTIAL_SOURCE_ENV) as Array<
    [CredentialKind, string]
  >) {
    const value = spec.secretEnv[name];
    if (!value || placeholders.has(value)) continue;
    credentials.set(value, kind);
    placeholders.set(value, egressPlaceholder(kind, spec.taskId));
  }
  // A third-party credential under two names (GITHUB_TOKEN and its GH_TOKEN
  // alias) is one credential: one placeholder, every host either name allows.
  const hostBindings = new Map<string, HostCredentialBinding>();
  for (const [key, binding] of Object.entries(spec.hostCredentials ?? {})) {
    const value = spec.secretEnv[key];
    if (!value || credentials.has(value)) continue;
    const current = hostBindings.get(value);
    hostBindings.set(value, {
      hosts: [...new Set([...(current?.hosts ?? []), ...binding.hosts])],
      headers: [...new Set([...(current?.headers ?? []), ...binding.headers])],
    });
    if (!placeholders.has(value))
      placeholders.set(value, hostPlaceholder(key, spec.taskId));
  }

  const secretEnv = Object.fromEntries(
    Object.entries(spec.secretEnv).map(([name, value]) => [
      name,
      placeholders.get(value) ?? value,
    ]),
  );
  const sshKeys = holdSshKeys(secretEnv, spec.sshKeys ?? []);
  const customHeaders = secretEnv[CLAUDE_CODE_CUSTOM_HEADERS_ENV_KEY];
  if (customHeaders !== undefined) {
    secretEnv[CLAUDE_CODE_CUSTOM_HEADERS_ENV_KEY] = customHeaders
      .split("\n")
      .map((line) => {
        const separator = line.indexOf(":");
        if (separator < 0) return line;
        const placeholder = placeholders.get(line.slice(separator + 1).trim());
        return placeholder
          ? `${line.slice(0, separator)}: ${placeholder}`
          : line;
      })
      .join("\n");
  }
  // The image's renewal readers check expiry; the value is the placeholder,
  // which stays the same while the sidecar's copy is renewed.
  const renewableCredentials = spec.renewableCredentials
    ? Object.fromEntries(
        Object.entries(spec.renewableCredentials).map(([key, credential]) => [
          key,
          {
            ...credential,
            value: placeholders.get(credential.value) ?? credential.value,
          },
        ]),
      )
    : undefined;

  const env = { ...spec.env };
  const endpointPaths: Record<PlatformEndpoint, Set<string>> = {
    "llm-proxy": new Set(),
    "mcp-gateway": new Set(),
  };
  for (const [name, endpoint] of Object.entries(PLATFORM_URL_ENV)) {
    const value = env[name];
    if (value === undefined) continue;
    if (!value.startsWith(`${egress.upstream}/`))
      throw new Error(`${name} does not point at a platform endpoint`);
    env[name] = `${EGRESS_ORIGIN}${value.slice(egress.upstream.length)}`;
    endpointPaths[endpoint].add(new URL(value).pathname.replace(/\/+$/, ""));
  }
  const hosts = [...hostBindings].map(
    ([value, binding]): [string, string, string[], string[]] => [
      placeholders.get(value) as string,
      value,
      binding.hosts,
      binding.headers,
    ],
  );
  // Only a turn that holds a third-party credential goes through the proxy.
  let proxy: string | null = null;
  if (hosts.length) {
    const proxied = egressProxyEnvironment(
      { ...env, ...secretEnv },
      hosts.flatMap(([, , names]) => names),
    );
    proxy = proxied.proxy;
    for (const name of EGRESS_PROXY_ENV_NAMES) delete secretEnv[name];
    Object.assign(env, proxied.env);
  }

  if (sshKeys.length) {
    for (const name of Object.keys(EGRESS_SSH_AGENT_ENV))
      delete secretEnv[name];
    Object.assign(env, EGRESS_SSH_AGENT_ENV);
  }

  const visible = [
    ...Object.values(env),
    ...Object.values(secretEnv),
    ...Object.values(renewableCredentials ?? {}).map(({ value }) => value),
  ];
  for (const credential of [
    ...placeholders.keys(),
    ...(spec.sshKeys ?? []).map((name) => spec.secretEnv[name]),
  ])
    if (visible.some((value) => value.includes(credential)))
      throw new Error(
        "A run credential would reach the agent outside the egress sidecar",
      );

  return {
    env,
    secretEnv,
    renewableCredentials,
    bundle: {
      taskId: spec.taskId,
      upstream: egress.upstream,
      replacements: [...credentials].map(([value, kind]) => {
        const paths = CREDENTIAL_ENDPOINTS[kind].flatMap((endpoint) => [
          ...endpointPaths[endpoint],
        ]);
        return [
          placeholders.get(value) as string,
          value,
          paths,
          CREDENTIAL_HEADERS[kind],
        ];
      }),
      ...(hosts.length ? { hosts } : {}),
      ...(sshKeys.length ? { sshKeys } : {}),
      ...(proxy ? { proxy } : {}),
      ...(hosts.length && egress.ca ? { ca: egress.ca } : {}),
    },
  };
}

/**
 * Replace each SSH private key among `values` with its public key, which ssh
 * uses to choose a key from the agent, and return the pairs the sidecar holds.
 */
export function holdSshKeys(
  values: Record<string, string>,
  names: string[],
): NonNullable<AgentRuntimeEgressBundle["sshKeys"]> {
  const held = new Map<string, string>();
  for (const name of names) {
    const value = values[name];
    if (!value) continue;
    const { publicKey, privateKey } = parseSshPrivateKey(value);
    // Under every name that holds it (GH_TOKEN is an alias of GITHUB_TOKEN).
    for (const [alias, current] of Object.entries(values))
      if (current === value) values[alias] = publicKey;
    held.set(publicKey, privateKey);
  }
  return [...held];
}

/** The variables {@link egressProxyEnvironment} sets. */
const EGRESS_PROXY_ENV_NAMES = [
  ...PROXY_ENV,
  ...NO_PROXY_ENV,
  "NODE_USE_ENV_PROXY",
];

/**
 * A workload's proxy variables, pointing every HTTPS request at the sidecar
 * and keeping the hosts the workload already reached directly, except those
 * of its credentials (`credentialHosts`), and the HTTP proxy the workload's
 * own environment named, which the sidecar then uses.
 */
export function egressProxyEnvironment(
  existing: Record<string, string>,
  credentialHosts: string[],
): {
  env: Record<string, string>;
  proxy: string | null;
} {
  const noProxy = [
    ...new Set([
      ...NO_PROXY_ENV.flatMap((name) =>
        (existing[name] ?? "")
          .split(",")
          .map((entry) => entry.trim())
          .filter(
            (entry) =>
              entry &&
              !credentialHosts.some((host) => noProxyCovers(entry, host)),
          ),
      ),
      ...LOOPBACK,
    ]),
  ].join(",");
  return {
    proxy: runProxy(existing),
    env: {
      HTTPS_PROXY: `http://127.0.0.1:${EGRESS_PROXY_PORT}`,
      https_proxy: `http://127.0.0.1:${EGRESS_PROXY_PORT}`,
      NO_PROXY: noProxy,
      no_proxy: noProxy,
      // Node's fetch and http modules read the proxy variables only with this.
      NODE_USE_ENV_PROXY: "1",
    },
  };
}

/**
 * Whether a NO_PROXY entry would send requests to a credential's host (or,
 * for `*.example.com`, to some name under it) past the sidecar.
 */
function noProxyCovers(entry: string, credentialHost: string): boolean {
  if (entry === "*") return true;
  const name = entry
    .toLowerCase()
    .replace(/:\d+$/, "")
    .replace(/^\*?\./, "");
  const host = credentialHost.replace(/^\*\./, "");
  return (
    host === name ||
    host.endsWith(`.${name}`) ||
    (credentialHost.startsWith("*.") && name.endsWith(`.${host}`))
  );
}

/** The variables a TLS client reads its trusted roots from. */
const TRUST_ENV = [
  "SSL_CERT_FILE",
  "REQUESTS_CA_BUNDLE",
  "CURL_CA_BUNDLE",
  "GIT_SSL_CAINFO",
  "NODE_EXTRA_CA_CERTS",
] as const;

/**
 * The CA variables for a workload that cannot build its own root bundle (it
 * has no shell at start): the sidecar's public roots plus its authority, and
 * for Node, which adds to its own roots, the authority alone.
 */
export const EGRESS_PUBLIC_TRUST_ENV: Record<string, string> =
  Object.fromEntries(
    TRUST_ENV.map((name) => [
      name,
      `${AGENT_RUNTIME_EGRESS_CA_DIR}/${name === "NODE_EXTRA_CA_CERTS" ? "ca" : "roots"}.pem`,
    ]),
  );

/**
 * The HTTP proxy the run's own environment names (a company proxy the agent
 * would have used). The sidecar connects through it; it reads a proxy that
 * speaks plain HTTP only.
 */
function runProxy(env: Record<string, string>): string | null {
  const value = PROXY_ENV.map((name) => env[name]).find(Boolean);
  if (!value) return null;
  const url = new URL(value.includes("://") ? value : `http://${value}`);
  if (url.protocol !== "http:")
    throw new Error(
      "The run's HTTPS_PROXY must be an http:// proxy for the egress sidecar to use it",
    );
  return url.href.replace(/\/$/, "");
}

/** The bundle a released run leaves: the sidecar answers without forwarding. */
export function emptyEgressBundle(
  taskId: string,
  upstream: string,
): AgentRuntimeEgressBundle {
  return { taskId, upstream, replacements: [] };
}

/** Exec command that hands the sidecar a bundle on stdin. */
export const WRITE_EGRESS_BUNDLE_COMMAND = [...EGRESS_COMMAND, "write-bundle"];

/** The same, for a renewal: refused unless the sidecar holds that turn. */
export const RENEW_EGRESS_BUNDLE_COMMAND = [
  ...WRITE_EGRESS_BUNDLE_COMMAND,
  "--renew",
];

/**
 * The sidecar, as a native sidecar: an init container that keeps running.
 * It starts, and passes its probe, before the agent container starts, and it
 * stops after the agent container, so the Pod still completes with it.
 */
export function buildEgressSidecar(params: {
  image: string;
  /** A Pod made for one run reads its first bundle from the run's Secret. */
  credentialsSecret: boolean;
}): k8s.V1Container {
  return {
    name: AGENT_RUNTIME_EGRESS_CONTAINER_NAME,
    image: params.image,
    command: EGRESS_COMMAND,
    args: ["serve"],
    restartPolicy: "Always",
    env: [
      { name: "ARCHESTRA_EGRESS_PORT", value: String(EGRESS_PORT) },
      { name: "ARCHESTRA_EGRESS_PROXY_PORT", value: String(EGRESS_PROXY_PORT) },
      { name: "ARCHESTRA_EGRESS_LIVE_DIR", value: LIVE_DIR },
      { name: "ARCHESTRA_EGRESS_SECRET_DIR", value: SECRET_DIR },
      { name: "ARCHESTRA_EGRESS_CA_DIR", value: AGENT_RUNTIME_EGRESS_CA_DIR },
    ],
    startupProbe: {
      exec: { command: [...EGRESS_COMMAND, "healthcheck"] },
      periodSeconds: 1,
      failureThreshold: 60,
    },
    resources: {
      requests: { cpu: "10m", memory: "48Mi" },
      limits: { memory: "192Mi" },
    },
    securityContext: {
      runAsUser: EGRESS_UID,
      runAsGroup: EGRESS_UID,
      runAsNonRoot: true,
      readOnlyRootFilesystem: true,
      allowPrivilegeEscalation: false,
      capabilities: { drop: ["ALL"] },
      seccompProfile: { type: "RuntimeDefault" },
    },
    volumeMounts: [
      { name: LIVE_VOLUME, mountPath: LIVE_DIR },
      {
        name: AGENT_RUNTIME_EGRESS_CA_VOLUME,
        mountPath: AGENT_RUNTIME_EGRESS_CA_DIR,
      },
      ...(params.credentialsSecret
        ? [{ name: SECRET_VOLUME, mountPath: SECRET_DIR, readOnly: true }]
        : []),
    ],
  };
}

/** The volumes that hold real credentials; only the sidecar mounts them. */
export const EGRESS_PRIVATE_VOLUMES = [LIVE_VOLUME, SECRET_VOLUME];

/**
 * The sidecar's volumes. The agent container mounts only the authority's
 * certificate directory. The live bundle and the authority's key are in
 * memory, so they never reach the node's disk. An Agent Runtime Pod's
 * fsGroup is one of the sidecar's groups, which lets it read the Secret.
 */
export function buildEgressVolumes(params: {
  credentialsSecretName: string | null;
  /**
   * Without an fsGroup for the sidecar, the Secret's files must be readable
   * by every user: only the sidecar mounts it.
   */
  secretReadableByAll?: boolean;
}): k8s.V1Volume[] {
  return [
    { name: LIVE_VOLUME, emptyDir: { medium: "Memory", sizeLimit: "1Mi" } },
    {
      name: AGENT_RUNTIME_EGRESS_CA_VOLUME,
      emptyDir: { medium: "Memory", sizeLimit: "2Mi" },
    },
    ...(params.credentialsSecretName
      ? [
          {
            name: SECRET_VOLUME,
            secret: {
              secretName: params.credentialsSecretName,
              defaultMode: params.secretReadableByAll ? 0o444 : 0o440,
              items: [
                {
                  key: AGENT_RUNTIME_EGRESS_SECRET_KEY,
                  path: AGENT_RUNTIME_EGRESS_SECRET_KEY,
                },
              ],
            },
          },
        ]
      : []),
  ];
}

/** Strip what only a Pod made for one run has: its credentials Secret. */
export function withoutEgressCredentialsSecret(pod: k8s.V1PodSpec): void {
  pod.volumes = pod.volumes?.filter((volume) => volume.name !== SECRET_VOLUME);
  for (const container of pod.initContainers ?? [])
    container.volumeMounts = container.volumeMounts?.filter(
      (mount) => mount.name !== SECRET_VOLUME,
    );
}

export function podSpecHasEgressSidecar(
  pod: k8s.V1PodSpec | undefined,
): boolean {
  return Boolean(
    pod?.initContainers?.some(
      (container) => container.name === AGENT_RUNTIME_EGRESS_CONTAINER_NAME,
    ),
  );
}

const EGRESS_TRUST_BUNDLE = `${AGENT_RUNTIME_EGRESS_CA_DIR}/bundle.pem`;

/** True in a shell whose HTTPS goes through the sidecar. */
const EGRESS_PROXIED = `[ "\${HTTPS_PROXY:-}" = "http://127.0.0.1:${EGRESS_PROXY_PORT}" ]`;

/**
 * Points every common TLS client at the bundle, once it exists, in a shell
 * whose HTTPS goes through the sidecar. Also run by interactive shells, which
 * do not inherit the bootstrap's environment. No single quotes: it is
 * embedded in a single-quoted shell word.
 */
export const EGRESS_TRUST_EXPORTS = `if ${EGRESS_PROXIED} && [ -s ${EGRESS_TRUST_BUNDLE} ]; then export ${TRUST_ENV.map(
  (name) => `${name}=${EGRESS_TRUST_BUNDLE}`,
).join(" ")}; fi`;

/**
 * Shell run in the agent container, by the bootstrap and before each turn:
 * makes one root bundle of the roots the image and the environment already
 * trust plus the sidecar's authority, and points every common TLS client at
 * it. The bootstrap's first pass saves the image's own roots, before its
 * variables point at the bundle; each turn adds the CA files the run's
 * environment names. Needs only /bin/sh and cat, which every image has.
 * Does nothing in a Pod without the sidecar, or for a turn that does not go
 * through its proxy. An image whose roots are not found gets the sidecar's
 * public roots instead.
 */
export function buildEgressTrustScript(): string {
  const dir = AGENT_RUNTIME_EGRESS_CA_DIR;
  const imageRoots = `${dir}/image-roots.pem`;
  const variables = TRUST_ENV.map((name) => `"\${${name}:-}"`).join(" ");
  const collect = (sources: string, target: string) => [
    `  egress_seen=" "; for egress_file in ${sources}; do`,
    // The CA directory's own files are never a source.
    `    case "$egress_file" in ""|${dir}/*) continue;; esac`,
    '    case "$egress_seen" in *" $egress_file "*) continue;; esac',
    '    egress_seen="$egress_seen$egress_file "',
    `    if [ -f "$egress_file" ] && [ -r "$egress_file" ]; then cat "$egress_file" >> "${target}"; echo >> "${target}"; fi`,
    "  done",
  ];
  return [
    `if ${EGRESS_PROXIED} && [ -s ${dir}/ca.pem ]; then`,
    `  if [ ! -f ${imageRoots} ]; then`,
    `    : > ${imageRoots}.$$`,
    ...collect(
      `${variables} /etc/ssl/certs/ca-certificates.crt /etc/pki/tls/certs/ca-bundle.crt /etc/ssl/cert.pem /etc/ssl/ca-bundle.pem`,
      `${imageRoots}.$$`,
    ).map((line) => `  ${line}`),
    `    if [ ! -s ${imageRoots}.$$ ]; then cat ${dir}/roots.pem > ${imageRoots}.$$; fi`,
    `    mv ${imageRoots}.$$ ${imageRoots}`,
    "  fi",
    `  cat ${imageRoots} > ${EGRESS_TRUST_BUNDLE}.$$`,
    ...collect(variables, `${EGRESS_TRUST_BUNDLE}.$$`),
    `  cat ${dir}/ca.pem >> ${EGRESS_TRUST_BUNDLE}.$$`,
    `  mv ${EGRESS_TRUST_BUNDLE}.$$ ${EGRESS_TRUST_BUNDLE}`,
    "fi",
    EGRESS_TRUST_EXPORTS,
  ].join("\n");
}
