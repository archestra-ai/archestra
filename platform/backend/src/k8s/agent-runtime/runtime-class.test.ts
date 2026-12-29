import { CoreV1Api, KubeConfig } from "@kubernetes/client-node";
import { HttpResponse, http } from "msw";
import { afterEach, beforeEach, expect, test } from "vitest";
import { classifyAgentRunFailure } from "@/services/agent-runtime/run-failure";
import { useMswServer } from "@/test/msw";
import { agentRuntimeClassDetector } from "./runtime-class";

const server = useMswServer();

const ORIGIN = "https://kubernetes.example.test";
const PODS_URL = `${ORIGIN}/api/v1/namespaces/:namespace/pods`;
const namespace = "agent-runtimes";

beforeEach(() => {
  agentRuntimeClassDetector.reset(coreApi());
});

afterEach(() => {
  agentRuntimeClassDetector.reset();
});

test("refuses a launch at once when its RuntimeClass does not exist, and only that class", async () => {
  server.use(
    http.post(PODS_URL, async ({ request }) => {
      const body = (await request.json()) as {
        spec?: { runtimeClassName?: string };
      };
      if (body.spec?.runtimeClassName !== "gvisor") {
        return HttpResponse.json(body, { status: 201 });
      }
      // What the API server's RuntimeClass admission answers.
      return HttpResponse.json(
        {
          kind: "Status",
          status: "Failure",
          code: 403,
          reason: "Forbidden",
          message:
            'pods "archestra-runtime-class-check-" is forbidden: pod rejected: RuntimeClass "gvisor" not found',
        },
        { status: 403 },
      );
    }),
  );

  const error = await agentRuntimeClassDetector
    .assertUsable({ runtimeClassName: "gvisor", namespace })
    .catch((caught: unknown) => caught);

  expect(error).toMatchObject({
    statusCode: 409,
    message: expect.stringContaining(
      'The RuntimeClass "gvisor" a node pool of this deployment names does not exist',
    ),
  });
  expect(classifyAgentRunFailure(error)).toEqual({
    code: "launch.misconfigured",
    retriable: false,
  });
  // A privileged run on gVisor never uses the RuntimeClass.
  await expect(
    agentRuntimeClassDetector.assertUsable({
      runtimeClassName: undefined,
      namespace,
    }),
  ).resolves.toBeUndefined();
  // A run on a node pool with another RuntimeClass is checked on its own.
  await expect(
    agentRuntimeClassDetector.assertUsable({
      runtimeClassName: "kata-qemu",
      namespace,
    }),
  ).resolves.toBeUndefined();
});

test("refuses a privileged launch too when its Kata RuntimeClass does not exist", async () => {
  server.use(
    http.post(PODS_URL, () =>
      HttpResponse.json(
        {
          kind: "Status",
          status: "Failure",
          code: 403,
          reason: "Forbidden",
          message:
            'pods "archestra-runtime-class-check-" is forbidden: pod rejected: RuntimeClass "kata-vm-isolation" not found',
        },
        { status: 403 },
      ),
    ),
  );

  await expect(
    agentRuntimeClassDetector.assertUsable({
      runtimeClassName: "kata-vm-isolation",
      namespace,
    }),
  ).rejects.toMatchObject({ statusCode: 409 });
});

test("checks with a dry-run pod in the run's namespace, and launches when it is admitted", async () => {
  const seen: Array<{
    namespace: string;
    dryRun: string | null;
    runtimeClassName?: string;
  }> = [];
  server.use(
    http.post(PODS_URL, async ({ params, request }) => {
      const body = (await request.json()) as {
        spec?: { runtimeClassName?: string };
      };
      seen.push({
        namespace: String(params.namespace),
        dryRun: new URL(request.url).searchParams.get("dryRun"),
        runtimeClassName: body.spec?.runtimeClassName,
      });
      return HttpResponse.json(body, { status: 201 });
    }),
  );

  await expect(
    agentRuntimeClassDetector.assertUsable({
      runtimeClassName: "gvisor",
      namespace,
    }),
  ).resolves.toBeUndefined();
  expect(seen).toEqual([
    { namespace: "agent-runtimes", dryRun: "All", runtimeClassName: "gvisor" },
  ]);
});

test("launches when the check is rejected for another reason", async () => {
  server.use(
    http.post(PODS_URL, () =>
      HttpResponse.json(
        {
          kind: "Status",
          code: 403,
          reason: "Forbidden",
          message:
            'pods is forbidden: User "system:serviceaccount:archestra:platform" cannot create resource "pods"',
        },
        { status: 403 },
      ),
    ),
  );
  await expect(
    agentRuntimeClassDetector.assertUsable({
      runtimeClassName: "gvisor",
      namespace,
    }),
  ).resolves.toBeUndefined();
});

test("checks nothing for a run without a RuntimeClass", async () => {
  // Any request would be unhandled by MSW and fail the test.
  await expect(
    agentRuntimeClassDetector.assertUsable({
      runtimeClassName: undefined,
      namespace,
    }),
  ).resolves.toBeUndefined();
});

function coreApi(): CoreV1Api {
  const kubeConfig = new KubeConfig();
  kubeConfig.loadFromOptions({
    clusters: [{ name: "test", server: ORIGIN }],
    users: [{ name: "test" }],
    contexts: [{ name: "test", cluster: "test", user: "test" }],
    currentContext: "test",
  });
  return kubeConfig.makeApiClient(CoreV1Api);
}
