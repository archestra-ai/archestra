import * as k8s from "@kubernetes/client-node";
import config from "@/config";
import { describeK8sApiError, loadKubeConfig } from "@/k8s/shared";
import logger from "@/logging";
import { tagAgentRunFailure } from "@/services/agent-runtime/run-failure";
import { ApiError } from "@/types";

/**
 * Whether the RuntimeClass a run's node pool names exists. Kubernetes rejects
 * a pod that names a missing RuntimeClass, so a typo, or a cluster without
 * sandbox nodes, would otherwise leave every run that uses it waiting for a
 * pod that is never created until the startup timeout. A missing class
 * refuses the launch at once with a clear reason.
 *
 * The check asks the API server to admit, as a dry run, a pod that names the
 * class in the run's namespace: Kubernetes' RuntimeClass admission rejects it
 * when the class does not exist, and nothing is ever created. This needs only
 * the `create pods` the platform already has there, not the cluster-scoped
 * read of RuntimeClasses. Any other rejection (RBAC, Pod Security, a policy
 * webhook) leaves the answer unknown: launches go ahead and the platform logs
 * once that it could not check.
 */
class AgentRuntimeClassDetector {
  private readonly checks = new Map<string, RuntimeClassCheck>();
  private api: k8s.CoreV1Api | null = null;

  /** Check every declared node pool's class at startup and log the missing ones. */
  async checkAtStartup(): Promise<void> {
    const names = new Set(
      config.orchestrator.kubernetes.nodePlacements.flatMap(
        ({ runtimeClassName }) => (runtimeClassName ? [runtimeClassName] : []),
      ),
    );
    await Promise.all(
      [...names].map((name) => this.refresh({ name, force: true })),
    );
  }

  /** Refuse a launch when the RuntimeClass its pod names does not exist. */
  async assertUsable(params: {
    /** The RuntimeClass the run's pod names, if any. */
    runtimeClassName: string | undefined;
    /** The namespace the run's pod is created in. */
    namespace: string;
  }): Promise<void> {
    const name = params.runtimeClassName;
    if (!name) return;
    await this.refresh({ name, namespace: params.namespace, force: false });
    if (this.checks.get(name)?.state === "missing") {
      throw tagAgentRunFailure(
        new ApiError(409, missingMessage(name)),
        "launch.misconfigured",
      );
    }
  }

  /** @internal exported for tests */
  reset(api: k8s.CoreV1Api | null = null): void {
    this.checks.clear();
    this.api = api;
  }

  private async refresh(params: {
    name: string;
    /** Where to try the pod; the platform's own namespace when left out. */
    namespace?: string;
    force: boolean;
  }): Promise<void> {
    const check = this.checks.get(params.name) ?? newCheck();
    this.checks.set(params.name, check);
    const maxAge =
      check.state === "present" ? PRESENT_RECHECK_MS : MISSING_RECHECK_MS;
    if (
      !params.force &&
      check.state !== null &&
      Date.now() - check.lastCheckedAt < maxAge
    ) {
      return;
    }
    check.inFlight ??= this.detect(check, params).finally(() => {
      check.inFlight = null;
    });
    await check.inFlight;
  }

  private async detect(
    check: RuntimeClassCheck,
    params: { name: string; namespace?: string },
  ): Promise<void> {
    const { name } = params;
    check.lastCheckedAt = Date.now();
    try {
      const { kubeConfig, namespace } = loadKubeConfig();
      this.api ??= kubeConfig.makeApiClient(k8s.CoreV1Api);
      await this.api.createNamespacedPod({
        namespace: params.namespace ?? namespace,
        body: probePod(name),
        dryRun: "All",
      });
      if (check.state === "missing") {
        logger.info(
          { runtimeClassName: name },
          "Agent Runtime RuntimeClass is now available",
        );
      }
      check.state = "present";
    } catch (error) {
      if (isMissingRuntimeClassRejection(error, name)) {
        if (check.state !== "missing") {
          logger.error({ runtimeClassName: name }, missingMessage(name));
        }
        check.state = "missing";
        return;
      }
      // Forbidden, unreachable or anything else: say so once and do not
      // block runs on a check that could not be made.
      if (!check.warnedUnknown) {
        check.warnedUnknown = true;
        logger.warn(
          {
            runtimeClassName: name,
            reason: describeK8sApiError(error) ?? String(error),
          },
          "Could not verify that the Agent Runtime RuntimeClass exists; runs will start without the check. The check is a dry-run pod create in the run's namespace.",
        );
      }
      check.state = "unknown";
    }
  }
}

export const agentRuntimeClassDetector = new AgentRuntimeClassDetector();

// === Internal helpers ===

/** What is known about one RuntimeClass. */
type RuntimeClassCheck = {
  state: "present" | "missing" | "unknown" | null;
  lastCheckedAt: number;
  inFlight: Promise<void> | null;
  warnedUnknown: boolean;
};

function newCheck(): RuntimeClassCheck {
  return {
    state: null,
    lastCheckedAt: 0,
    inFlight: null,
    warnedUnknown: false,
  };
}

/** A class that exists rarely disappears; a missing one is re-checked soon. */
const PRESENT_RECHECK_MS = 5 * 60_000;
const MISSING_RECHECK_MS = 30_000;

/**
 * A pod that only exists to be admitted as a dry run. It meets the restricted
 * Pod Security level, so a namespace that enforces it does not reject it for
 * an unrelated reason.
 */
function probePod(runtimeClassName: string): k8s.V1Pod {
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: {
      generateName: "archestra-runtime-class-check-",
      labels: { "app.kubernetes.io/managed-by": "archestra" },
    },
    spec: {
      runtimeClassName,
      automountServiceAccountToken: false,
      securityContext: {
        runAsNonRoot: true,
        runAsUser: 65532,
        seccompProfile: { type: "RuntimeDefault" },
      },
      containers: [
        {
          name: "check",
          image: "registry.k8s.io/pause:3.10",
          securityContext: {
            allowPrivilegeEscalation: false,
            capabilities: { drop: ["ALL"] },
          },
        },
      ],
    },
  };
}

/** The RuntimeClass admission plugin's rejection: `pod rejected: RuntimeClass "x" not found`. */
function isMissingRuntimeClassRejection(error: unknown, name: string): boolean {
  return (
    describeK8sApiError(error)?.includes(`RuntimeClass "${name}" not found`) ??
    false
  );
}

function missingMessage(name: string): string {
  return `The RuntimeClass "${name}" a node pool of this deployment names does not exist in this cluster, so Kubernetes rejects the Agent Runtime pods that use it. Install the RuntimeClass (for example a gVisor or Kata Containers node pool) or correct the node pool.`;
}
