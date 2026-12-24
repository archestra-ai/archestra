import { CLAUDE_CODE_CUSTOM_HEADERS_ENV_KEY } from "@archestra/shared";
import type * as k8s from "@kubernetes/client-node";
import type {
  AgentRunEgress,
  AgentRunLaunchSpec,
} from "@/services/agent-runtime/backends/types";

/**
 * The egress sidecar holds a run's Archestra credentials next to the agent
 * container (docker_images/runtime_egress). The agent's environment keeps the
 * same variable names with placeholders, and its LLM proxy and MCP gateway
 * URLs point at the sidecar, which puts the real values back only on requests
 * it forwards to the platform. A credential read from the agent's environment
 * or files is worthless anywhere else.
 */
export const AGENT_RUNTIME_EGRESS_CONTAINER_NAME = "runtime-egress";
/** The Secret key, and file name, of the bundle a new Pod starts with. */
export const AGENT_RUNTIME_EGRESS_SECRET_KEY = "bundle.json";

// Loopback only: on the Pod's address, other Pods could spend the run's
// credentials through it. An unusual port, so it does not collide with a
// development server the agent starts in the same network namespace.
const EGRESS_PORT = 39391;
const EGRESS_ORIGIN = `http://127.0.0.1:${EGRESS_PORT}`;
const EGRESS_UID = 65532;
const LIVE_DIR = "/var/run/archestra-egress/live";
const SECRET_DIR = "/var/run/archestra-egress/secret";
const LIVE_VOLUME = "runtime-egress-live";
const SECRET_VOLUME = "runtime-egress-credentials";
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
  upstream: string;
  replacements: Array<
    [placeholder: string, value: string, paths: string[], headers: string[]]
  >;
};

/**
 * A turn's placeholder for one credential. Derived from the turn's task, so a
 * process left over from an earlier turn holds a placeholder the sidecar no
 * longer knows, just as it held a revoked credential before.
 */
function egressPlaceholder(kind: CredentialKind, taskId: string): string {
  return `archestra-egress-${kind}-${taskId}`;
}

/**
 * The agent's environment with placeholders, and the sidecar's bundle.
 * A variable is rewritten only when its whole value is a credential, and the
 * result is checked: a credential still visible to the agent throws rather
 * than launching a run the sidecar does not protect.
 */
export function applyEgressSidecar(
  spec: Pick<AgentRunLaunchSpec, "taskId" | "env" | "secretEnv">,
  egress: AgentRunEgress,
): {
  env: Record<string, string>;
  secretEnv: Record<string, string>;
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

  const secretEnv = Object.fromEntries(
    Object.entries(spec.secretEnv).map(([name, value]) => [
      name,
      placeholders.get(value) ?? value,
    ]),
  );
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

  const visible = [...Object.values(env), ...Object.values(secretEnv)];
  for (const credential of placeholders.keys())
    if (visible.some((value) => value.includes(credential)))
      throw new Error(
        "A run credential would reach the agent outside the egress sidecar",
      );

  return {
    env,
    secretEnv,
    bundle: {
      taskId: spec.taskId,
      upstream: egress.upstream,
      replacements: [...placeholders].map(([value, placeholder]) => {
        const kind = credentials.get(value) as CredentialKind;
        const paths = CREDENTIAL_ENDPOINTS[kind].flatMap((endpoint) => [
          ...endpointPaths[endpoint],
        ]);
        return [placeholder, value, paths, CREDENTIAL_HEADERS[kind]];
      }),
    },
  };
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
      { name: "ARCHESTRA_EGRESS_LIVE_DIR", value: LIVE_DIR },
      { name: "ARCHESTRA_EGRESS_SECRET_DIR", value: SECRET_DIR },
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
      ...(params.credentialsSecret
        ? [{ name: SECRET_VOLUME, mountPath: SECRET_DIR, readOnly: true }]
        : []),
    ],
  };
}

/**
 * The sidecar's own volumes; the agent container mounts neither. The live
 * bundle is in memory, so credentials never reach the node's disk. The Pod's
 * fsGroup is one of the sidecar's groups, which lets it read the Secret.
 */
export function buildEgressVolumes(params: {
  credentialsSecretName: string | null;
}): k8s.V1Volume[] {
  return [
    { name: LIVE_VOLUME, emptyDir: { medium: "Memory", sizeLimit: "1Mi" } },
    ...(params.credentialsSecretName
      ? [
          {
            name: SECRET_VOLUME,
            secret: {
              secretName: params.credentialsSecretName,
              defaultMode: 0o440,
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
