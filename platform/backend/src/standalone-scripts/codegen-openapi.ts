// Binds the ports of the layers below before any other module loads.
import "@/server/composition";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { initializeDatabase } from "@/database";
import logger from "@/logging";
import { assertPortsBound } from "@/models/ports";
import { enrichOpenApiWithRbac } from "@/openapi/enrich-openapi-with-rbac";
import {
  createFastifyInstance,
  registerApiRoutes,
  registerSwaggerPlugin,
} from "@/server";

// The composition module, imported first, bound the ports of the layers
// below; stop here if one is unbound.
assertPortsBound();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const COMMITTED_SPEC_VERSION = "latest";

export async function generateOpenApiSpec() {
  logger.info("📄 Generating OpenAPI specification...");

  // Routes are not purely declarative: some run a query while registering (the
  // skill marketplace sweeps orphaned repos at boot), so the connection has to
  // exist before `registerApiRoutes` even though nothing here reads the schema.
  await initializeDatabase();

  const fastify = createFastifyInstance();

  // Note: registerOpenApiSchemas() is called at module load time in server.ts,
  // so we don't need to call it again here

  // Register swagger plugin with custom servers for the docs
  await registerSwaggerPlugin(fastify);

  // Register all API routes (includes EE routes if license is activated)
  await registerApiRoutes(fastify);

  // Initialize the fastify instance (this registers all routes with swagger)
  await fastify.ready();

  // Generate the OpenAPI spec
  const spec = enrichOpenApiWithRbac(fastify.swagger());

  // The committed spec describes main, not a release: a release version here
  // would make every release PR regenerate this file. A running server still
  // reports its own version at /openapi.json.
  spec.info.version = COMMITTED_SPEC_VERSION;

  // Output path - write to docs/openapi.json
  const outputPath = path.join(__dirname, "../../../../docs/openapi.json");

  // Ensure directory exists
  const docsDir = path.dirname(outputPath);
  if (!fs.existsSync(docsDir)) {
    fs.mkdirSync(docsDir, { recursive: true });
  }

  // Write the spec
  fs.writeFileSync(outputPath, JSON.stringify(spec, null, 2));

  logger.info(`✅ OpenAPI specification generated at: ${outputPath}`);
  logger.info(`   - API title: ${spec.info.title}`);
  logger.info(`   - API version: ${spec.info.version}`);
  logger.info(`   - Total paths: ${Object.keys(spec.paths || {}).length}`);

  // Close fastify instance
  await fastify.close();
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  generateOpenApiSpec()
    .then(() => {
      // Force exit since there may be open handles (db connections, timers, etc.)
      process.exit(0);
    })
    .catch((error) => {
      logger.error(
        { error, stack: error.stack },
        "❌ Error generating OpenAPI specification",
      );
      process.exit(1);
    });
}
