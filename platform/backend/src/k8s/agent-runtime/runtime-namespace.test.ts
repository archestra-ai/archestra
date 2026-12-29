import { afterEach, beforeEach, expect, test } from "vitest";
import config from "@/config";
import {
  resolveAgentRuntimeNamespace,
  unlistedAgentRuntimeNamespace,
} from "./runtime-namespace";

const previous = {
  namespace: config.orchestrator.kubernetes.namespace,
  environmentNamespaces: config.orchestrator.kubernetes.environmentNamespaces,
};

beforeEach(() => {
  config.orchestrator.kubernetes.namespace = "platform";
  config.orchestrator.kubernetes.environmentNamespaces = ["runs", "untrusted"];
});

afterEach(() => {
  Object.assign(config.orchestrator.kubernetes, previous);
});

test("a run goes to the Agent's namespace, then its Environment's, then the organization's for runs, then its default, then the orchestrator's", () => {
  const all = {
    agentNamespace: "untrusted",
    environmentNamespace: "team",
    organizationRuntimeNamespace: "runs",
    organizationNamespace: "org-default",
  };
  expect(resolveAgentRuntimeNamespace(all)).toBe("untrusted");
  expect(resolveAgentRuntimeNamespace({ ...all, agentNamespace: null })).toBe(
    "team",
  );
  expect(
    resolveAgentRuntimeNamespace({
      organizationRuntimeNamespace: "runs",
      organizationNamespace: "org-default",
    }),
  ).toBe("runs");
  expect(
    resolveAgentRuntimeNamespace({ organizationNamespace: "org-default" }),
  ).toBe("org-default");
  expect(resolveAgentRuntimeNamespace({})).toBe("platform");
});

test("a namespace an Agent or organization chose is refused once the deployment stops listing it", () => {
  expect(unlistedAgentRuntimeNamespace({ agentNamespace: "gone" })).toBe(
    "gone",
  );
  expect(
    unlistedAgentRuntimeNamespace({ organizationRuntimeNamespace: "gone" }),
  ).toBe("gone");
  expect(
    unlistedAgentRuntimeNamespace({
      agentNamespace: "untrusted",
      organizationRuntimeNamespace: "runs",
    }),
  ).toBeNull();
  // The Environment's namespace wins over the organization's, so the
  // organization's is not the one in use.
  expect(
    unlistedAgentRuntimeNamespace({
      environmentNamespace: "team",
      organizationRuntimeNamespace: "gone",
    }),
  ).toBeNull();
});
