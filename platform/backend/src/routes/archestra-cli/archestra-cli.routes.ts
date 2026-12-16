import { createReadStream } from "node:fs";
import { RouteId } from "@archestra/shared";
import {
  connectContextFileName,
  ConnectContextFileSchema,
  ConnectManifestSchema,
} from "@archestra/shared/connect";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { isRateLimited } from "@/agents/utils";
import { CacheKey } from "@/cache-manager";
import OrganizationModel from "@/models/organization";
import { getPublicRequestOrigin } from "@/routes/request-origin";
import { ARCHESTRA_CLI_DOWNLOAD_PREFIX } from "@/routes/route-paths";
import { brandIconService } from "@/services/archestra-cli/brand-icon";
import {
  buildConnectContextFile,
  buildConnectManifest,
} from "@/services/archestra-cli/connect-manifest";
import {
  INSTALL_PS1,
  INSTALL_SH,
} from "@/services/archestra-cli/install-scripts";
import {
  programTargetPattern,
  servedProgramService,
} from "@/services/archestra-cli/served-program";
import { knownConnectionOrigins } from "@/services/connection-base-urls";
import {
  ApiError,
  ConnectionSetupPlatformSchema,
  constructResponseSchema,
} from "@/types";

/**
 * The `archestra` program that a user runs on their own computer, for
 * example `archestra bridge start` for the MCP bridge, the scripts that the
 * command of the MCP bridge setup dialog runs to download and start it, the
 * install commands run to download and install it, what the program asks to
 * update itself, the context file that the Connect page saves beside a
 * downloaded program, and the brand icon that the program's tray icon shows.
 * Public: neither the program, the scripts, the context file nor the icon
 * are secret, and a device with no sign-in (rooms only) updates too.
 */
const archestraCliRoutes: FastifyPluginAsyncZod = async (fastify) => {
  // Before `/:target`: a fixed path wins over a parameter in Fastify, and
  // no fixed name here is a target.
  for (const script of INSTALL_SCRIPTS) {
    fastify.get(
      `${ARCHESTRA_CLI_DOWNLOAD_PREFIX}/${script.name}`,
      {
        schema: {
          operationId: script.operationId,
          description: script.description,
          // white-label-ok: names the `archestra` program, which keeps its name in every deployment
          tags: ["Archestra CLI"],
          // No response schema: the answer is a script, not JSON.
        },
      },
      async (_request, reply) =>
        reply
          .header("Cache-Control", "no-store")
          .header("X-Content-Type-Options", "nosniff")
          .type("text/plain; charset=utf-8")
          .send(script.text),
    );
  }

  fastify.get(
    `${ARCHESTRA_CLI_DOWNLOAD_PREFIX}/connect-manifest`,
    {
      schema: {
        operationId: RouteId.GetArchestraCliConnectManifest,
        description:
          "What archestra connect needs first: the apps this deployment offers, how to find each one, the paths its setup may change, and the program version and hash this deployment serves.",
        // white-label-ok: names the `archestra` program, which keeps its name in every deployment
        tags: ["Archestra CLI"],
        querystring: z.object({
          platform: ConnectionSetupPlatformSchema,
          /** The program's `<system>-<cpu>`, for the hash of its file. */
          target: z.string().regex(programTargetPattern()).optional(),
        }),
        response: constructResponseSchema(ConnectManifestSchema),
      },
    },
    async (request, reply) => {
      await rateLimit({ ip: request.ip, action: "manifest", maxRequests: 60 });
      const manifest = await buildConnectManifest({
        platform: request.query.platform,
        target: request.query.target ?? null,
      });
      return reply.header("Cache-Control", "no-store").send(manifest);
    },
  );

  fastify.post(
    `${ARCHESTRA_CLI_DOWNLOAD_PREFIX}/known-origins`,
    {
      schema: {
        operationId: RouteId.CheckArchestraCliKnownOrigins,
        description:
          "Which of the given URLs this deployment serves, by origin. For setups made before archestra kept a record of them.",
        // white-label-ok: names the `archestra` program, which keeps its name in every deployment
        tags: ["Archestra CLI"],
        body: z.object({
          origins: z
            .array(
              z
                .string()
                .max(2048)
                .url()
                .regex(/^https?:\/\//i),
            )
            .min(1)
            .max(16),
        }),
        response: constructResponseSchema(
          z.object({ known: z.array(z.string()) }),
        ),
      },
    },
    async (request, reply) => {
      await rateLimit({ ip: request.ip, action: "origins", maxRequests: 30 });
      const known = knownConnectionOrigins({
        urls: request.body.origins,
        organization: await OrganizationModel.getFirst(),
        requestOrigin: getPublicRequestOrigin(request),
      });
      return reply.header("Cache-Control", "no-store").send({ known });
    },
  );

  fastify.get(
    `${ARCHESTRA_CLI_DOWNLOAD_PREFIX}/context`,
    {
      schema: {
        operationId: RouteId.GetArchestraCliContext,
        description:
          "The context file, which the Connect page saves beside the downloaded archestra program as archestra-context-<host>.json: the address the browser reached this deployment at, with its name and id. The program reads it on its first run from that folder, so no command needs the address.",
        // white-label-ok: names the `archestra` program, which keeps its name in every deployment
        tags: ["Archestra CLI"],
        response: constructResponseSchema(ConnectContextFileSchema),
      },
    },
    async (request, reply) => {
      await rateLimit({ ip: request.ip, action: "context", maxRequests: 60 });
      const origin = getPublicRequestOrigin(request);
      const contextFile = await buildConnectContextFile(origin);
      return reply
        .header("Cache-Control", "no-store")
        .header(
          "Content-Disposition",
          `attachment; filename="${connectContextFileName(origin)}"`,
        )
        .header("X-Content-Type-Options", "nosniff")
        .type("application/json; charset=utf-8")
        .send(contextFile);
    },
  );

  fastify.get(
    `${ARCHESTRA_CLI_DOWNLOAD_PREFIX}/icon`,
    {
      schema: {
        operationId: RouteId.GetArchestraCliIcon,
        description:
          "The brand icon of this deployment as an .ico file, which the tray icon of the archestra program shows in place of its own: the organization's icon logo, else its favicon. With theme=dark, the icon logo for dark mode when the organization has one. 404 when the organization has neither an icon logo nor a favicon. The connect manifest has the SHA-256 of each file.",
        // white-label-ok: names the `archestra` program, which keeps its name in every deployment
        tags: ["Archestra CLI"],
        querystring: z.object({
          theme: z.enum(["light", "dark"]).optional(),
        }),
        // No response schema: the answer is an icon file, not JSON.
      },
    },
    async (request, reply) => {
      await rateLimit({ ip: request.ip, action: "icon", maxRequests: 60 });
      const icon = await brandIconService.file(
        await OrganizationModel.getFirst(),
        request.query.theme ?? "light",
      );
      if (!icon) {
        throw new ApiError(404, "This deployment has no brand icon.");
      }
      return reply
        .header("Cache-Control", "no-store")
        .header("Content-Length", icon.file.length)
        .header("X-Content-Type-Options", "nosniff")
        .type("image/x-icon")
        .send(icon.file);
    },
  );

  fastify.get(
    `${ARCHESTRA_CLI_DOWNLOAD_PREFIX}/:target/app`,
    {
      schema: {
        operationId: RouteId.DownloadArchestraCliApp,
        // white-label-ok: names the `archestra` program's macOS app, which keeps its name in every deployment
        description:
          "Download the archestra program as a macOS app, Archestra.app on a disk image, for darwin-arm64 or darwin-x86_64. The browser saves it as Archestra.dmg. 404 for another system, and for a deployment whose release has no app; the connect manifest lists the targets it has (appTargets).",
        // white-label-ok: names the `archestra` program, which keeps its name in every deployment
        tags: ["Archestra CLI"],
        params: z.object({
          target: z.string().regex(programTargetPattern()),
        }),
        querystring: z.object({
          /**
           * The Connect page's connect run, as for the program's own
           * download: the file is the same, whatever the run.
           */
          run: z.string().optional(),
        }),
        // No response schema: the answer is a disk image, not JSON.
      },
    },
    async (request, reply) => {
      const file = await servedProgramService.findAppFile(
        request.params.target,
      );
      if (!file) {
        throw new ApiError(404, APP_NOT_OFFERED);
      }
      return reply
        .header("Content-Length", file.size)
        .header(
          "Content-Disposition",
          `attachment; filename="${file.downloadName}"`,
        )
        .header("X-Content-Type-Options", "nosniff")
        .type("application/x-apple-diskimage")
        .send(createReadStream(file.path));
    },
  );

  fastify.get(
    `${ARCHESTRA_CLI_DOWNLOAD_PREFIX}/:target/info`,
    {
      schema: {
        operationId: RouteId.GetArchestraCliInfo,
        description:
          "The archestra program this deployment serves for one operating system and CPU: its version, the SHA-256 of its file, and whether the program may update itself. The program asks this to update itself.",
        // white-label-ok: names the `archestra` program, which keeps its name in every deployment
        tags: ["Archestra CLI"],
        params: z.object({
          target: z.string().regex(programTargetPattern()),
        }),
        response: {
          200: z.object({
            version: z.string().nullable(),
            sha256: z.string(),
            // The name the program reads, as in the tunnel data.
            auto_update: z.boolean(),
          }),
        },
      },
    },
    async (request) => {
      const program = await servedProgramService.getServedProgram(
        request.params.target,
      );
      if (!program) {
        throw new ApiError(404, PROGRAM_NOT_OFFERED);
      }
      return {
        version: program.version,
        sha256: program.sha256,
        auto_update: true,
      };
    },
  );

  fastify.get(
    `${ARCHESTRA_CLI_DOWNLOAD_PREFIX}/:target`,
    {
      schema: {
        operationId: RouteId.DownloadArchestraCli,
        description:
          "Download the archestra program for one operating system and CPU, for example darwin-arm64, linux-x86_64 or windows-AMD64.",
        // white-label-ok: names the `archestra` program, which keeps its name in every deployment
        tags: ["Archestra CLI"],
        params: z.object({
          // As `uname -s` and `uname -m` print them ("Darwin-arm64",
          // "Linux-aarch64"), or "windows-" and PROCESSOR_ARCHITECTURE
          // ("windows-AMD64").
          target: z.string().regex(programTargetPattern()),
        }),
        querystring: z.object({
          /**
           * The Connect page's connect run. The file served is the same: the
           * address stays in the download's record on the computer, where
           * the program reads the run on its first start. Any value passes.
           */
          run: z.string().optional(),
        }),
        // No response schema: the answer is the program file, not JSON.
      },
    },
    async (request, reply) => {
      const file = await servedProgramService.findFile(request.params.target);
      if (!file) {
        throw new ApiError(404, PROGRAM_NOT_OFFERED);
      }
      return reply
        .header("Content-Length", file.size)
        .header(
          "Content-Disposition",
          `attachment; filename="${file.downloadName}"`,
        )
        .header("X-Content-Type-Options", "nosniff")
        .type("application/octet-stream")
        .send(createReadStream(file.path));
    },
  );
};

export default archestraCliRoutes;

// === Internal helpers

const INSTALL_SCRIPTS = [
  {
    name: "install.sh",
    operationId: RouteId.GetArchestraCliInstallScript,
    description:
      "The shell script that installs the archestra program on macOS and Linux: it downloads the program and runs archestra install with the --url it is given.",
    text: INSTALL_SH,
  },
  {
    name: "install.ps1",
    operationId: RouteId.GetArchestraCliPowershellInstallScript,
    description:
      "The PowerShell script that installs the archestra program on Windows: it downloads the program and runs archestra install with ARCHESTRA_URL.",
    text: INSTALL_PS1,
  },
] as const;

const PROGRAM_NOT_OFFERED =
  "This deployment does not offer the archestra program for this system. Ask an administrator to put it in the folder that ARCHESTRA_CLI_DIR names.";

const APP_NOT_OFFERED =
  "This deployment does not offer the archestra app for this system. The app is for macOS; the program for this system downloads without /app.";

async function rateLimit(params: {
  ip: string;
  action: string;
  maxRequests: number;
}): Promise<void> {
  if (
    await isRateLimited(
      `${CacheKey.ArchestraCliRateLimit}-${params.action}-${params.ip}`,
      { windowMs: 60_000, maxRequests: params.maxRequests },
    )
  ) {
    throw new ApiError(429, "Too many requests. Try again in one minute.");
  }
}
