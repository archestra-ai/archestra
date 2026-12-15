import type { FastifyInstance } from "fastify";
import fp from "fastify-plugin";
import { refuseRepeatedAuthFailures } from "@/auth/auth-failure-rate-limit";
import { mutationCaller } from "@/auth/mutation-caller";
import { requestScope, shouldShareCallerLookups } from "@/auth/request-scope";
import { registerMcpDeploymentYamlResponseFilter } from "@/services/mcp-advanced-settings";
import { Authnz } from "./middleware";

export const authPlugin = fp(async (app: FastifyInstance) => {
  const authnz = new Authnz();

  app.decorateRequest("user");
  app.decorateRequest("organizationId");

  // Bind the request scope, so a read resolves the caller once for the
  // middleware, the route and the models.
  app.addHook("onRequest", (request, _reply, done) => {
    requestScope.enter({ memoize: shouldShareCallerLookups(request) });
    mutationCaller.openRequest();
    done();
  });

  // An address that failed to authenticate too often is refused before any
  // credential is looked up.
  app.addHook("onRequest", refuseRepeatedAuthFailures);
  app.addHook("preHandler", authnz.handle);
  // After authentication, so the managed-resource lock knows who is writing.
  app.addHook("preHandler", (request, _reply, done) => {
    mutationCaller.setRequestCaller(request.authMethod);
    done();
  });
  registerMcpDeploymentYamlResponseFilter(app);
});
