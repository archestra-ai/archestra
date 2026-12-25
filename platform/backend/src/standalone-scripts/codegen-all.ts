// Binds the ports of the layers below before any other module loads.
import "@/server/composition";
import logger from "@/logging";
import { assertPortsBound } from "@/models/ports";
import { generateAccessControlDocs } from "./codegen-access-control-docs";
import { generateArchestraMcpServerDocs } from "./codegen-archestra-mcp-server-docs";
import { generateOpenApiSpec } from "./codegen-openapi";

/**
 * The codegen steps that load the server, in one process. Run apart, the
 * OpenAPI document and the MCP server reference each paid for that load.
 * `pnpm codegen:<step>` still runs one step alone.
 *
 * The APPA guide step is not here: the server reads the files it writes while
 * its modules load, so `pnpm codegen` runs that step first, in its own process.
 */
assertPortsBound();

const STEPS = [
  { name: "openapi", run: generateOpenApiSpec },
  { name: "access-control-docs", run: generateAccessControlDocs },
  { name: "archestra-mcp-server-docs", run: generateArchestraMcpServerDocs },
];

for (const step of STEPS) {
  try {
    await step.run();
  } catch (error) {
    logger.error({ error, step: step.name }, "Codegen step failed");
    process.exit(1);
  }
}
// The server leaves handles open (database connections, timers).
process.exit(0);
