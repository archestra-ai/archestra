import { RouteId } from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { openappaBatteriesService } from "@/openappa/batteries";
import { guardrailsPolicyService } from "@/services/guardrails-policy";
import { constructResponseSchema } from "@/types";
import {
  EnvironmentRefSchema,
  GuardrailsEnvironmentEffectivePolicySchema,
  GuardrailsEnvironmentPolicyFilesSchema,
  GuardrailsEnvironmentPolicySchema,
  GuardrailsPolicyEnvironmentSchema,
  GuardrailsPolicySchema,
  GuardrailsValidationSchema,
  UpdateGuardrailsEnvironmentPolicySchema,
  UpdateGuardrailsPolicySchema,
  ValidateGuardrailsEnvironmentPolicySchema,
  ValidateGuardrailsPolicySchema,
} from "@/types/guardrails-policy";
import noopAnnotatorRoutes from "./guardrails-noop-annotator.routes";

const routes: FastifyPluginAsyncZod = async (app) => {
  await app.register(noopAnnotatorRoutes);
  app.get(
    "/api/guardrails-policy",
    {
      schema: {
        operationId: RouteId.GetGuardrailsPolicy,
        tags: ["Guardrails"],
        response: constructResponseSchema(GuardrailsPolicySchema),
      },
    },
    async (request) => guardrailsPolicyService.get(request.organizationId),
  );
  app.post(
    "/api/guardrails-policy/validate",
    {
      schema: {
        operationId: RouteId.ValidateGuardrailsPolicy,
        tags: ["Guardrails"],
        body: ValidateGuardrailsPolicySchema,
        response: constructResponseSchema(GuardrailsValidationSchema),
      },
    },
    async (request) =>
      guardrailsPolicyService.validate(request.body.content, {
        organizationId: request.organizationId,
      }),
  );
  app.put(
    "/api/guardrails-policy",
    {
      schema: {
        operationId: RouteId.UpdateGuardrailsPolicy,
        tags: ["Guardrails"],
        body: UpdateGuardrailsPolicySchema,
        response: constructResponseSchema(GuardrailsPolicySchema),
      },
    },
    async (request) => {
      const saved = await guardrailsPolicyService.update({
        ...request.body,
        organizationId: request.organizationId,
        userId: request.user.id,
      });
      await openappaBatteriesService.recompileOrganizations([
        request.organizationId,
      ]);
      return saved;
    },
  );

  // The environments, and a named environment's own level of the policy: the
  // rules its MCP servers' tools follow on top of the policy itself, which is
  // the built-in environment's.
  app.get(
    "/api/guardrails-policy/environments",
    {
      schema: {
        operationId: RouteId.GetGuardrailsPolicyEnvironments,
        description:
          "The environments as the Guardrails policy lists them. The built-in environment comes first (`isDefault`): its policy is the policy itself, which every other environment follows, so its `revision` is the policy's and `canUpdate` says whether the caller may change the policy. Then each environment whose own policy the caller may read, with whether it holds rules of its own on top (`hasOverrides`).",
        tags: ["Guardrails"],
        response: constructResponseSchema(
          z.array(GuardrailsPolicyEnvironmentSchema),
        ),
      },
    },
    async (request) =>
      guardrailsPolicyService.listEnvironments({
        organizationId: request.organizationId,
        userId: request.user.id,
      }),
  );
  app.get(
    "/api/guardrails-policy/environments/:environment",
    {
      schema: {
        operationId: RouteId.GetGuardrailsEnvironmentPolicy,
        description:
          "One environment's own Guardrails policy: the rules for its MCP servers' tools that apply on top of the built-in environment's policy, which it follows. The environment is its id. The built-in environment (`default`) is refused with a 400: its policy is the policy itself, read with GET /api/guardrails-policy.",
        tags: ["Guardrails"],
        params: EnvironmentParamsSchema,
        response: constructResponseSchema(GuardrailsEnvironmentPolicySchema),
      },
    },
    async (request) =>
      guardrailsPolicyService.getLevel({
        organizationId: request.organizationId,
        environment: await guardrailsPolicyService.requireNamedEnvironment({
          organizationId: request.organizationId,
          userId: request.user.id,
          environment: request.params.environment,
        }),
      }),
  );
  app.get(
    "/api/guardrails-policy/environments/:environment/files",
    {
      schema: {
        operationId: RouteId.GetGuardrailsEnvironmentPolicyFiles,
        description:
          "The repository files one environment's own Guardrails policy includes from its folder, such as one rules file per MCP server, with their text as Git sync last accepted it. The environment is its id. Empty without Git sync. The built-in environment (`default`) is refused with a 400: its files are the policy's own.",
        tags: ["Guardrails"],
        params: EnvironmentParamsSchema,
        response: constructResponseSchema(
          GuardrailsEnvironmentPolicyFilesSchema,
        ),
      },
    },
    async (request) =>
      guardrailsPolicyService.levelFiles({
        organizationId: request.organizationId,
        environment: await guardrailsPolicyService.requireNamedEnvironment({
          organizationId: request.organizationId,
          userId: request.user.id,
          environment: request.params.environment,
        }),
      }),
  );
  app.get(
    "/api/guardrails-policy/environments/:environment/effective",
    {
      schema: {
        operationId: RouteId.GetGuardrailsEnvironmentEffectivePolicy,
        description:
          "The served policy as one environment follows it: the built-in environment's policy with that environment's own applied. For the built-in environment (`default`) it is that policy alone, without any other environment's own rules.",
        tags: ["Guardrails"],
        params: EnvironmentParamsSchema,
        response: constructResponseSchema(
          GuardrailsEnvironmentEffectivePolicySchema,
        ),
      },
    },
    async (request) =>
      guardrailsPolicyService.effectiveFor({
        organizationId: request.organizationId,
        environment: await guardrailsPolicyService.requireEnvironment({
          organizationId: request.organizationId,
          userId: request.user.id,
          environment: request.params.environment,
        }),
      }),
  );
  app.post(
    "/api/guardrails-policy/environments/:environment/validate",
    {
      schema: {
        operationId: RouteId.ValidateGuardrailsEnvironmentPolicy,
        description:
          "Check a proposed text of one environment's own Guardrails policy without saving it. The environment is its id. The built-in environment (`default`) is refused with a 400: its policy is checked with POST /api/guardrails-policy/validate.",
        tags: ["Guardrails"],
        params: EnvironmentParamsSchema,
        body: ValidateGuardrailsEnvironmentPolicySchema,
        response: constructResponseSchema(GuardrailsValidationSchema),
      },
    },
    async (request) =>
      guardrailsPolicyService.validateLevel(request.body.content, {
        organizationId: request.organizationId,
        environment: await guardrailsPolicyService.requireNamedEnvironment({
          organizationId: request.organizationId,
          userId: request.user.id,
          environment: request.params.environment,
        }),
      }),
  );
  app.put(
    "/api/guardrails-policy/environments/:environment",
    {
      schema: {
        operationId: RouteId.UpdateGuardrailsEnvironmentPolicy,
        description:
          "Save a new revision of one environment's own Guardrails policy. The environment is its id. The built-in environment (`default`) is refused with a 400: its policy is saved with PUT /api/guardrails-policy.",
        tags: ["Guardrails"],
        params: EnvironmentParamsSchema,
        body: UpdateGuardrailsEnvironmentPolicySchema,
        response: constructResponseSchema(GuardrailsEnvironmentPolicySchema),
      },
    },
    async (request) => {
      const saved = await guardrailsPolicyService.updateLevel({
        ...request.body,
        environment: request.params.environment,
        organizationId: request.organizationId,
        userId: request.user.id,
      });
      await openappaBatteriesService.recompileOrganizations([
        request.organizationId,
      ]);
      return saved;
    },
  );
};
export default routes;

const EnvironmentParamsSchema = z.object({ environment: EnvironmentRefSchema });
