// oxlint-disable no-template-curly-in-string -- Test file checks for placeholder strings in YAML output

import {
  type EnvironmentVariableSchema,
  PLAYWRIGHT_MCP_CATALOG_ID,
  SERVER_NAME_PLACEHOLDER,
} from "@archestra/shared";
import { load } from "js-yaml";
import { describe, expect, test } from "vitest";
import type { z } from "zod";
import {
  customYamlToDeployment,
  generateDeploymentYamlTemplate,
  mergeLocalConfigIntoYaml,
  resolvePlaceholders,
  validateDeploymentYaml,
} from "./k8s-yaml-generator";

type EnvironmentVariable = z.infer<typeof EnvironmentVariableSchema>;

describe("k8s-yaml-generator", () => {
  describe("generateDeploymentYamlTemplate", () => {
    test("generates YAML with plain text env vars", () => {
      const yaml = generateDeploymentYamlTemplate({
        serverId: "test-id",
        serverName: "test-server",
        namespace: "default",
        dockerImage: "test-image:latest",
        environment: [
          { key: "API_KEY", type: "plain_text", promptOnInstallation: false },
        ],
      });

      expect(yaml).toContain("name: API_KEY");
      expect(yaml).toContain("value: ${env.API_KEY}");
    });

    test("generates YAML with imagePullSecrets", () => {
      const yaml = generateDeploymentYamlTemplate({
        serverId: "test-id",
        serverName: "test-server",
        namespace: "default",
        dockerImage: "private-registry.example.com/test-image:latest",
        imagePullSecrets: [{ name: "my-registry-secret" }],
      });

      expect(yaml).toContain("imagePullSecrets");
      expect(yaml).toContain("name: my-registry-secret");
    });

    test("generates YAML with multiple imagePullSecrets", () => {
      const yaml = generateDeploymentYamlTemplate({
        serverId: "test-id",
        serverName: "test-server",
        namespace: "default",
        dockerImage: "private-registry.example.com/test-image:latest",
        imagePullSecrets: [
          { name: "registry-secret-1" },
          { name: "registry-secret-2" },
        ],
      });

      expect(yaml).toContain("name: registry-secret-1");
      expect(yaml).toContain("name: registry-secret-2");
    });

    test("generates YAML without imagePullSecrets when not provided", () => {
      const yaml = generateDeploymentYamlTemplate({
        serverId: "test-id",
        serverName: "test-server",
        namespace: "default",
        dockerImage: "test-image:latest",
      });

      expect(yaml).not.toContain("imagePullSecrets");
    });

    // A node that already holds the image can start a pod without the
    // registry, which is what lets a hibernated server wake during a registry
    // outage. Freshness comes from the explicit refresh-image action instead.
    test("generates YAML with imagePullPolicy IfNotPresent for pinned registry images", () => {
      const yaml = generateDeploymentYamlTemplate({
        serverId: "test-id",
        serverName: "test-server",
        namespace: "default",
        dockerImage: "registry.example.com/test-image:v1.2.0",
      });

      expect(yaml).toContain("imagePullPolicy: IfNotPresent");
      expect(yaml).not.toContain("imagePullPolicy: Always");
    });

    test("generates YAML with imagePullPolicy Always for :latest registry images", () => {
      const yaml = generateDeploymentYamlTemplate({
        serverId: "test-id",
        serverName: "test-server",
        namespace: "default",
        dockerImage: "registry.example.com/test-image:latest",
      });

      expect(yaml).toContain("imagePullPolicy: Always");
    });

    test("generates YAML with the pull policy pinned on the catalog", () => {
      const yaml = generateDeploymentYamlTemplate({
        serverId: "test-id",
        serverName: "test-server",
        namespace: "default",
        dockerImage: "registry.example.com/test-image:latest",
        imagePullPolicy: "IfNotPresent",
      });

      expect(yaml).toContain("imagePullPolicy: IfNotPresent");
    });

    test("generates YAML with imagePullPolicy Never for bare local images", () => {
      const yaml = generateDeploymentYamlTemplate({
        serverId: "test-id",
        serverName: "test-server",
        namespace: "default",
        dockerImage: "local-mcp-server:latest",
      });

      expect(yaml).toContain("imagePullPolicy: Never");
    });

    test("generates YAML with resource governance (memory limit + ephemeral-storage request/limit)", () => {
      const yaml = generateDeploymentYamlTemplate({
        serverId: "test-id",
        serverName: "test-server",
        namespace: "default",
        dockerImage: "test-image:latest",
      });

      expect(yaml).toContain("ephemeral-storage: 256Mi");
      expect(yaml).toContain("ephemeral-storage: 1Gi");
      expect(yaml).toContain("memory: 512Mi");
    });

    test("includes configured CPU and memory in the generated template", () => {
      const yaml = generateDeploymentYamlTemplate({
        serverId: "resources-id",
        serverName: "resources",
        namespace: "default",
        dockerImage: "test:latest",
        resources: {
          cpuRequest: 0.25,
          cpuLimit: 0.5,
          memoryRequestMiB: 64,
          memoryLimitMiB: 1024,
        },
      });
      expect(yaml).toContain("cpu: 250m");
      expect(yaml).toContain("cpu: 500m");
      expect(yaml).toContain("memory: 64Mi");
      expect(yaml).toContain("memory: 1Gi");
    });

    test("keeps Playwright's larger defaults unless explicitly overridden", () => {
      const context = {
        serverId: "playwright",
        serverName: "browser",
        namespace: "default",
        dockerImage: "test:latest",
        catalogId: PLAYWRIGHT_MCP_CATALOG_ID,
      };
      const defaults = generateDeploymentYamlTemplate(context);
      expect(defaults).toContain("memory: 512Mi");
      expect(defaults).toContain("memory: 2Gi");
      const overridden = generateDeploymentYamlTemplate({
        ...context,
        resources: {
          cpuRequest: 0.1,
          cpuLimit: null,
          memoryRequestMiB: 256,
          memoryLimitMiB: 1024,
        },
      });
      expect(overridden).toContain("memory: 256Mi");
      expect(overridden).toContain("memory: 1Gi");
    });

    test("generates YAML with secret env vars", () => {
      const yaml = generateDeploymentYamlTemplate({
        serverId: "test-id",
        serverName: "test-server",
        namespace: "default",
        dockerImage: "test-image:latest",
        environment: [
          { key: "DB_PASSWORD", type: "secret", promptOnInstallation: false },
        ],
      });

      expect(yaml).toContain("name: DB_PASSWORD");
      expect(yaml).toContain("secretKeyRef");
      expect(yaml).toContain("name: ${archestra.secret_name}");
      expect(yaml).toContain("key: DB_PASSWORD");
    });
  });

  describe("resolvePlaceholders", () => {
    const context = {
      deploymentName: "mcp-scalar-test",
      serverId: "scalar-test",
      serverName: "Scalar test",
      namespace: "default",
      dockerImage: "example.invalid/runtime:latest",
      secretName: "mcp-scalar-test-secret",
      command: "node",
      arguments: ["--message", "quoted: value\nnext line"],
    };

    test.each([
      "plain\n      serviceAccount: synthetic-control-plane\n      automountServiceAccountToken: true",
      '"\n      hostNetwork: true\n      ignored: "',
      "true",
      "123",
      "${archestra.service_account}",
    ])("keeps an environment value as scalar data: %j", (value) => {
      const template = generateDeploymentYamlTemplate({
        ...context,
        environment: [
          { key: "INPUT", type: "plain_text", promptOnInstallation: false },
        ],
      });
      const resolved = resolvePlaceholders(template, context, { INPUT: value });
      const deployment = customYamlToDeployment(resolved, {
        ...context,
        labels: { app: "mcp-server" },
        selectorLabels: { app: "mcp-server" },
      });

      expect(deployment).not.toBeNull();
      const podSpec = deployment?.spec?.template.spec;
      expect(podSpec?.containers[0].env?.[0].value).toBe(value);
      expect(podSpec?.serviceAccount).toBeUndefined();
      expect(podSpec?.hostNetwork).toBeUndefined();
      expect(podSpec?.automountServiceAccountToken).toBeUndefined();
    });

    test("resolves shared YAML aliases while leaving mapping keys unchanged", () => {
      const resolved = resolvePlaceholders(
        `first: &values ["\${env.INPUT}"]
second: *values
"\${env.INPUT}": mapping-key-value
`,
        context,
        { INPUT: "scalar-value" },
      );

      expect(load(resolved)).toEqual({
        first: ["scalar-value"],
        second: ["scalar-value"],
        "${env.INPUT}": "mapping-key-value",
      });
    });

    test.each(["invalid: yaml: {{", "recursive: &values [*values]"])(
      "fails closed for an invalid or recursive template: %s",
      (template) => {
        const resolved = resolvePlaceholders(template, context, {});
        expect(
          customYamlToDeployment(resolved, {
            ...context,
            labels: { app: "mcp-server" },
            selectorLabels: { app: "mcp-server" },
          }),
        ).toBeNull();
      },
    );

    test("resolves argument arrays and embedded placeholders without re-parsing their values", () => {
      const resolved = resolvePlaceholders(
        `command: ["\${archestra.command}"]
args: \${archestra.arguments}
message: "prefix \${env.INPUT} suffix"
secret: \${secret.INPUT}
`,
        context,
        { INPUT: '"quoted": value\nnext line' },
      );

      // Parse through the same YAML library used by the deployment boundary.
      expect(load(resolved)).toEqual({
        command: ["node"],
        args: context.arguments,
        message: 'prefix "quoted": value\nnext line suffix',
        secret: "${secret.INPUT}",
      });
    });
  });

  describe("mergeLocalConfigIntoYaml", () => {
    const baseYamlWithCustomizations = `# Kubernetes Deployment Spec for MCP Server
apiVersion: apps/v1
kind: Deployment
metadata:
  name: \${archestra.deployment_name}
  labels:
    app: mcp-server
    mcp-server-id: \${archestra.server_id}
    mcp-server-name: \${archestra.server_name}
    custom-label: my-custom-value
spec:
  replicas: 2
  selector:
    matchLabels:
      app: mcp-server
      mcp-server-id: \${archestra.server_id}
  template:
    metadata:
      labels:
        app: mcp-server
        mcp-server-id: \${archestra.server_id}
        mcp-server-name: \${archestra.server_name}
    spec:
      terminationGracePeriodSeconds: 10
      containers:
        - name: mcp-server
          image: \${archestra.docker_image}
          stdin: true
          tty: false
          env:
            - name: EXISTING_VAR
              value: \${env.EXISTING_VAR}
          resources:
            requests:
              memory: 256Mi
              cpu: 100m
            limits:
              memory: 512Mi
              cpu: 500m
      restartPolicy: Always
`;

    test("adds new plain text env var while preserving customizations", () => {
      const environment: EnvironmentVariable[] = [
        {
          key: "EXISTING_VAR",
          type: "plain_text",
          promptOnInstallation: false,
        },
        { key: "NEW_VAR", type: "plain_text", promptOnInstallation: false },
      ];

      const result = mergeLocalConfigIntoYaml(
        baseYamlWithCustomizations,
        environment,
      );

      // Should contain both env vars
      expect(result).toContain("name: EXISTING_VAR");
      expect(result).toContain("name: NEW_VAR");
      expect(result).toContain("value: ${env.NEW_VAR}");

      // Should preserve customizations
      expect(result).toContain("custom-label: my-custom-value");
      expect(result).toContain("replicas: 2");
      expect(result).toContain("terminationGracePeriodSeconds: 10");
      expect(result).toContain("memory: 256Mi");
      expect(result).toContain("memory: 512Mi");
    });

    test("adds new secret env var", () => {
      const environment: EnvironmentVariable[] = [
        {
          key: "EXISTING_VAR",
          type: "plain_text",
          promptOnInstallation: false,
        },
        { key: "DB_PASSWORD", type: "secret", promptOnInstallation: false },
      ];

      const result = mergeLocalConfigIntoYaml(
        baseYamlWithCustomizations,
        environment,
      );

      // Should contain secret env var with secretKeyRef
      expect(result).toContain("name: DB_PASSWORD");
      expect(result).toContain("secretKeyRef");
      expect(result).toContain("key: DB_PASSWORD");
    });

    test("adds mounted secret file to volumes", () => {
      const environment: EnvironmentVariable[] = [
        {
          key: "EXISTING_VAR",
          type: "plain_text",
          promptOnInstallation: false,
        },
        {
          key: "CERT_FILE",
          type: "secret",
          promptOnInstallation: false,
          mounted: true,
        },
      ];

      const result = mergeLocalConfigIntoYaml(
        baseYamlWithCustomizations,
        environment,
      );

      // Should contain volume mount for the secret file
      expect(result).toContain("mountPath: /secrets/CERT_FILE");
      expect(result).toContain("name: mounted-secrets");
      expect(result).toContain("readOnly: true");

      // Should contain volume definition
      expect(result).toContain("volumes:");
      expect(result).toContain("secretName: ${archestra.secret_name}");
    });

    test("preserves env vars in YAML that are not in localConfig", () => {
      const environment: EnvironmentVariable[] = [
        // Only NEW_VAR is in localConfig, EXISTING_VAR is not
        { key: "NEW_VAR", type: "plain_text", promptOnInstallation: false },
      ];

      const result = mergeLocalConfigIntoYaml(
        baseYamlWithCustomizations,
        environment,
      );

      // Should preserve EXISTING_VAR from the original YAML (not managed by localConfig)
      expect(result).toContain("name: EXISTING_VAR");

      // Should contain the new env var from localConfig
      expect(result).toContain("name: NEW_VAR");

      // Should preserve customizations
      expect(result).toContain("custom-label: my-custom-value");
    });

    test("handles empty environment array by preserving existing env vars", () => {
      const environment: EnvironmentVariable[] = [];

      const result = mergeLocalConfigIntoYaml(
        baseYamlWithCustomizations,
        environment,
      );

      // Should preserve EXISTING_VAR from the original YAML
      expect(result).toContain("custom-label: my-custom-value");
      expect(result).toContain("name: EXISTING_VAR");
    });

    test("handles YAML without existing env section", () => {
      const yamlWithoutEnv = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: \${archestra.deployment_name}
  labels:
    app: mcp-server
    custom-label: preserved
spec:
  replicas: 1
  selector:
    matchLabels:
      app: mcp-server
  template:
    metadata:
      labels:
        app: mcp-server
    spec:
      containers:
        - name: mcp-server
          image: \${archestra.docker_image}
          resources:
            requests:
              memory: 128Mi
      restartPolicy: Always
`;

      const environment: EnvironmentVariable[] = [
        { key: "NEW_VAR", type: "plain_text", promptOnInstallation: false },
      ];

      const result = mergeLocalConfigIntoYaml(yamlWithoutEnv, environment);

      // Should add env section
      expect(result).toContain("name: NEW_VAR");
      expect(result).toContain("value: ${env.NEW_VAR}");

      // Should preserve customizations
      expect(result).toContain("custom-label: preserved");
    });

    test("preserves comments in YAML", () => {
      const yamlWithComments = `# This is a custom comment
apiVersion: apps/v1
kind: Deployment
metadata:
  name: \${archestra.deployment_name}
  labels:
    app: mcp-server
spec:
  replicas: 1
  selector:
    matchLabels:
      app: mcp-server
  template:
    spec:
      containers:
        - name: mcp-server
          image: \${archestra.docker_image}
          env:
            - name: OLD_VAR
              value: \${env.OLD_VAR}
      restartPolicy: Always
`;

      const environment: EnvironmentVariable[] = [
        { key: "NEW_VAR", type: "plain_text", promptOnInstallation: false },
      ];

      const result = mergeLocalConfigIntoYaml(yamlWithComments, environment);

      // Comments at the top should be preserved
      expect(result).toContain("# This is a custom comment");
    });

    test("handles mixed env types correctly", () => {
      const environment: EnvironmentVariable[] = [
        { key: "PLAIN_VAR", type: "plain_text", promptOnInstallation: false },
        { key: "SECRET_VAR", type: "secret", promptOnInstallation: false },
        {
          key: "MOUNTED_SECRET",
          type: "secret",
          promptOnInstallation: false,
          mounted: true,
        },
        { key: "BOOL_VAR", type: "boolean", promptOnInstallation: false },
        { key: "NUM_VAR", type: "number", promptOnInstallation: false },
      ];

      const result = mergeLocalConfigIntoYaml(
        baseYamlWithCustomizations,
        environment,
      );

      // Plain text vars use ${env.KEY}
      expect(result).toContain("name: PLAIN_VAR");
      expect(result).toContain("value: ${env.PLAIN_VAR}");

      // Boolean and number are treated as plain text
      expect(result).toContain("name: BOOL_VAR");
      expect(result).toContain("value: ${env.BOOL_VAR}");
      expect(result).toContain("name: NUM_VAR");
      expect(result).toContain("value: ${env.NUM_VAR}");

      // Secret vars use secretKeyRef
      expect(result).toContain("name: SECRET_VAR");
      expect(result).toContain("key: SECRET_VAR");

      // Mounted secrets have volume mounts
      expect(result).toContain("mountPath: /secrets/MOUNTED_SECRET");
    });

    test("updates existing env var type from plain to secret", () => {
      const environment: EnvironmentVariable[] = [
        // EXISTING_VAR was plain_text, now it's a secret
        { key: "EXISTING_VAR", type: "secret", promptOnInstallation: false },
      ];

      const result = mergeLocalConfigIntoYaml(
        baseYamlWithCustomizations,
        environment,
      );

      // Should now use secretKeyRef instead of value
      expect(result).toContain("name: EXISTING_VAR");
      expect(result).toContain("secretKeyRef");
      expect(result).not.toContain("value: ${env.EXISTING_VAR}");
    });

    test("removes env vars that were previously managed but are now deleted", () => {
      // YAML has two env vars: EXISTING_VAR and CUSTOM_VAR
      const yamlWithTwoEnvVars = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: \${archestra.deployment_name}
spec:
  replicas: 1
  selector:
    matchLabels:
      app: mcp-server
  template:
    metadata:
      labels:
        app: mcp-server
    spec:
      containers:
        - name: mcp-server
          image: \${archestra.docker_image}
          env:
            - name: EXISTING_VAR
              value: \${env.EXISTING_VAR}
            - name: CUSTOM_VAR
              value: custom-value
      restartPolicy: Always
`;

      // New environment only has EXISTING_VAR (CUSTOM_VAR was removed from localConfig)
      const newEnvironment: EnvironmentVariable[] = [
        {
          key: "EXISTING_VAR",
          type: "plain_text",
          promptOnInstallation: false,
        },
      ];

      // Previously, both EXISTING_VAR and CUSTOM_VAR were managed by localConfig
      const previouslyManagedKeys = new Set(["EXISTING_VAR", "CUSTOM_VAR"]);

      const result = mergeLocalConfigIntoYaml(
        yamlWithTwoEnvVars,
        newEnvironment,
        previouslyManagedKeys,
      );

      // EXISTING_VAR should still be present
      expect(result).toContain("name: EXISTING_VAR");

      // CUSTOM_VAR should be removed because it was previously managed but now deleted
      expect(result).not.toContain("CUSTOM_VAR");
    });

    test("preserves user-added env vars that were never managed by localConfig", () => {
      // YAML has EXISTING_VAR (managed) and USER_ADDED_VAR (never managed)
      const yamlWithUserAddedEnv = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: \${archestra.deployment_name}
spec:
  replicas: 1
  selector:
    matchLabels:
      app: mcp-server
  template:
    metadata:
      labels:
        app: mcp-server
    spec:
      containers:
        - name: mcp-server
          image: \${archestra.docker_image}
          env:
            - name: EXISTING_VAR
              value: \${env.EXISTING_VAR}
            - name: USER_ADDED_VAR
              value: user-custom-value
      restartPolicy: Always
`;

      // New environment only has EXISTING_VAR
      const newEnvironment: EnvironmentVariable[] = [
        {
          key: "EXISTING_VAR",
          type: "plain_text",
          promptOnInstallation: false,
        },
      ];

      // Previously, only EXISTING_VAR was managed (USER_ADDED_VAR was added by user in YAML)
      const previouslyManagedKeys = new Set(["EXISTING_VAR"]);

      const result = mergeLocalConfigIntoYaml(
        yamlWithUserAddedEnv,
        newEnvironment,
        previouslyManagedKeys,
      );

      // EXISTING_VAR should still be present
      expect(result).toContain("name: EXISTING_VAR");

      // USER_ADDED_VAR should be preserved because it was never managed by localConfig
      expect(result).toContain("name: USER_ADDED_VAR");
      expect(result).toContain("value: user-custom-value");
    });

    test("returns original YAML if parsing fails", () => {
      const invalidYaml = "this is not: valid: yaml: {{{}}}";
      const environment: EnvironmentVariable[] = [
        { key: "NEW_VAR", type: "plain_text", promptOnInstallation: false },
      ];

      const result = mergeLocalConfigIntoYaml(invalidYaml, environment);

      // Should return original YAML unchanged
      expect(result).toBe(invalidYaml);
    });
  });

  describe("validateDeploymentYaml", () => {
    const validDeploymentYaml = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: independently-authored-server
spec:
  replicas: 1
  template:
    metadata:
      labels:
        app: mcp-server
    spec:
      containers:
        - name: mcp-server
          image: registry.example.com/mcp-server:1.0
`;

    test("accepts an independently authored Deployment manifest", () => {
      expect(validateDeploymentYaml(validDeploymentYaml)).toEqual({
        valid: true,
        errors: [],
        warnings: [],
      });
    });

    test.each([
      [
        "apiVersion",
        validDeploymentYaml.replace("apps/v1", "v1"),
        'apiVersion must be "apps/v1"',
      ],
      [
        "kind",
        validDeploymentYaml.replace("kind: Deployment", "kind: Pod"),
        'kind must be "Deployment"',
      ],
      [
        "metadata",
        validDeploymentYaml.replace(
          "metadata:\n  name: independently-authored-server\n",
          "",
        ),
        "metadata is required",
      ],
      [
        "spec",
        validDeploymentYaml.replace(
          "spec:\n  replicas",
          "configuration:\n  replicas",
        ),
        "spec is required",
      ],
      [
        "pod template",
        validDeploymentYaml.replace("  template:\n", "  podTemplate:\n"),
        "spec.template is required",
      ],
      [
        "pod spec",
        validDeploymentYaml.replace("    spec:\n", "    podSpec:\n"),
        "spec.template.spec is required",
      ],
      [
        "containers",
        validDeploymentYaml.replace(
          "      containers:",
          "      initContainers:",
        ),
        "spec.template.spec.containers must have at least one container",
      ],
    ])(
      "rejects a manifest missing required %s semantics",
      (_field, yaml, expectedError) => {
        const result = validateDeploymentYaml(yaml);
        expect(result.valid).toBe(false);
        expect(result.errors).toContain(expectedError);
      },
    );

    test("returns error for invalid YAML syntax", () => {
      const result = validateDeploymentYaml("invalid: yaml: {{");

      expect(result.valid).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
    });

    test("rejects pod fields that bypass workload isolation", () => {
      const yaml = validDeploymentYaml
        .replace(
          "    spec:\n",
          `    spec:
      hostNetwork: true
      volumes:
        - name: host-root
          hostPath:
            path: /
`,
        )
        .replace(
          "          image: registry.example.com/mcp-server:1.0",
          `          image: registry.example.com/mcp-server:1.0
          securityContext:
            privileged: true
            capabilities:
              add: [SYS_ADMIN]
          ports:
            - containerPort: 8080
              hostPort: 8080`,
        );

      const result = validateDeploymentYaml(yaml);

      expect(result.valid).toBe(false);
      expect(result.errors).toEqual(
        expect.arrayContaining([
          "spec.template.spec.hostNetwork is not allowed",
          "spec.template.spec.volumes[].hostPath is not allowed",
          "spec.template.spec.containers[].securityContext.privileged is not allowed",
          "spec.template.spec.containers[].securityContext.capabilities.add is not allowed",
          "spec.template.spec.containers[].ports[].hostPort is not allowed",
        ]),
      );
    });
  });

  // The rename flow's placeholder detection (backend PUT route + frontend
  // cascade decision) string-matches SERVER_NAME_PLACEHOLDER against
  // deploymentSpecYaml. Pin the shared constant to the exact placeholder
  // syntax this generator emits, so the two can never drift apart.
  test("SERVER_NAME_PLACEHOLDER matches the generator's server_name placeholder", () => {
    const yaml = generateDeploymentYamlTemplate({
      serverId: "test-id",
      serverName: "test-server",
      namespace: "default",
      dockerImage: "test-image:latest",
      environment: [],
    });

    expect(SERVER_NAME_PLACEHOLDER).toBe("${archestra.server_name}");
    expect(yaml).toContain(SERVER_NAME_PLACEHOLDER);
  });

  describe("customYamlToDeployment", () => {
    const systemValues = {
      deploymentName: "mcp-frozen-name",
      serverId: "server-1",
      serverName: "Display Name",
      labels: {
        app: "mcp-server",
        "mcp-server-id": "server-1",
        "mcp-server-name": "display-name",
      },
      selectorLabels: {
        app: "mcp-server",
        "mcp-server-id": "server-1",
      },
      serviceAccountName: "default",
    };

    test("forces system-owned identity, selectors, and labels", () => {
      const userYaml = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: user-name-overridden
  labels:
    custom-label: kept
spec:
  replicas: 1
  selector:
    matchLabels:
      user-selector: dropped
  template:
    metadata:
      labels:
        custom-pod-label: kept
    spec:
      serviceAccountName: platform-control-plane
      containers:
        - name: mcp-server
          image: some-image
`;

      const deployment = customYamlToDeployment(userYaml, systemValues);

      expect(deployment).not.toBeNull();
      expect(deployment?.metadata?.name).toBe("mcp-frozen-name");
      // Selector: system-managed, id-only — the mutable mcp-server-name
      // label must never be part of the immutable selector.
      expect(deployment?.spec?.selector.matchLabels).toEqual(
        systemValues.selectorLabels,
      );
      expect(deployment?.metadata?.labels).toEqual(systemValues.labels);
      expect(deployment?.spec?.template.metadata?.labels).toEqual(
        systemValues.labels,
      );
      expect(deployment?.spec?.template.spec?.serviceAccountName).toBe(
        "default",
      );
    });

    test("rejects privileged pod fields from custom YAML", () => {
      const userYaml = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: restricted-runtime-fields
spec:
  selector:
    matchLabels:
      app: ignored
  template:
    metadata:
      labels:
        app: ignored
    spec:
      serviceAccountName: request-supplied-runtime
      hostPID: true
      volumes:
        - name: host-root
          hostPath:
            path: /
      containers:
        - name: mcp-server
          image: example.invalid/runtime:latest
          securityContext:
            privileged: true
          volumeMounts:
            - name: host-root
              mountPath: /host
`;

      const deployment = customYamlToDeployment(userYaml, systemValues);

      expect(deployment).toBeNull();
    });

    test.each([undefined, "default", "approved-runtime"])(
      "removes the deprecated serviceAccount alias for catalog identity %s",
      (serviceAccountName) => {
        const userYaml = generateDeploymentYamlTemplate({
          serverId: "alias-test",
          serverName: "Alias test",
          namespace: "default",
          dockerImage: "example.invalid/runtime:latest",
        }).replace(
          "      serviceAccountName: ${archestra.service_account}",
          "      serviceAccount: synthetic-control-plane",
        );
        const deployment = customYamlToDeployment(userYaml, {
          ...systemValues,
          serviceAccountName,
        });

        expect(deployment).not.toBeNull();
        expect(deployment?.spec?.template.spec?.serviceAccount).toBeUndefined();
        expect(deployment?.spec?.template.spec?.serviceAccountName).toBe(
          serviceAccountName,
        );
      },
    );

    test("removes a custom YAML service account when the catalog uses the default identity", () => {
      const userYaml = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: catalog-owned-runtime
spec:
  selector:
    matchLabels:
      app: ignored
  template:
    metadata:
      labels:
        app: ignored
    spec:
      serviceAccountName: platform-control-plane
      containers:
        - name: mcp-server
          image: example.invalid/runtime:latest
`;

      const deployment = customYamlToDeployment(userYaml, {
        ...systemValues,
        serviceAccountName: undefined,
      });

      expect(
        deployment?.spec?.template.spec?.serviceAccountName,
      ).toBeUndefined();
    });
  });
});
