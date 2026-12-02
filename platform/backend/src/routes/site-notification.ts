import { RouteId } from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import SiteNotificationModel from "@/models/site-notification";
import { ApiError, constructResponseSchema } from "@/types";

const routes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    "/api/site-notification",
    {
      schema: {
        operationId: RouteId.GetSiteNotification,
        description:
          "Get the active site notification for the current organization",
        tags: ["Site Notification"],
        response: constructResponseSchema(
          z
            .object({
              id: z.string(),
              content: z.string(),
              expiresAt: z.string().nullable(),
              createdAt: z.string(),
              isActive: z.boolean(),
              dismissible: z.boolean(),
            })
            .nullable(),
        ),
      },
    },
    async (request, reply) => {
      const organizationId = request.organizationId;

      const notification =
        await SiteNotificationModel.getActive(organizationId);

      if (!notification) {
        return reply.send(null);
      }

      return reply.send(serializeNotification(notification));
    },
  );

  app.get(
    "/api/site-notification/settings",
    {
      schema: {
        operationId: RouteId.GetSiteNotificationSettings,
        description: "Get the latest site notification for settings management",
        tags: ["Site Notification"],
        response: constructResponseSchema(
          z
            .object({
              id: z.string(),
              content: z.string(),
              expiresAt: z.string().nullable(),
              createdAt: z.string(),
              isActive: z.boolean(),
              dismissible: z.boolean(),
            })
            .nullable(),
        ),
      },
    },
    async (request, reply) => {
      const notification = await SiteNotificationModel.getLatest(
        request.organizationId,
      );

      if (!notification) {
        return reply.send(null);
      }

      return reply.send(serializeNotification(notification));
    },
  );

  app.post(
    "/api/site-notification",
    {
      schema: {
        operationId: RouteId.CreateSiteNotification,
        description:
          "Replace the organization site notification, optionally keeping it inactive.",
        tags: ["Site Notification"],
        body: z.object({
          content: z.string().min(1),
          expiresAt: z.string().datetime().optional(),
          isActive: z.boolean().optional(),
          dismissible: z.boolean().optional(),
        }),
        response: constructResponseSchema(
          z.object({
            id: z.string(),
            content: z.string(),
            expiresAt: z.string().nullable(),
            createdAt: z.string(),
            isActive: z.boolean(),
            dismissible: z.boolean(),
          }),
        ),
      },
    },
    async (request, reply) => {
      const organizationId = request.organizationId;
      assertExpiryIsAhead(request.body.expiresAt);

      const notification = await SiteNotificationModel.replaceCurrent({
        organizationId,
        content: request.body.content,
        expiresAt: request.body.expiresAt
          ? new Date(request.body.expiresAt)
          : undefined,
        isActive: request.body.isActive ?? true,
        dismissible: request.body.dismissible ?? true,
      });

      return reply.send(serializeNotification(notification));
    },
  );

  app.put(
    "/api/site-notification/:id",
    {
      schema: {
        operationId: RouteId.UpdateSiteNotification,
        description: "Update an existing site notification",
        tags: ["Site Notification"],
        params: z.object({
          id: z.string(),
        }),
        body: z.object({
          content: z.string().min(1).optional(),
          expiresAt: z.string().datetime().nullable().optional(),
          isActive: z.boolean().optional(),
          dismissible: z.boolean().optional(),
        }),
        response: constructResponseSchema(
          z.object({
            id: z.string(),
            content: z.string(),
            expiresAt: z.string().nullable(),
            createdAt: z.string(),
            isActive: z.boolean(),
            dismissible: z.boolean(),
          }),
        ),
      },
    },
    async (request, reply) => {
      const { id } = request.params;

      const existing = await SiteNotificationModel.getById(id);
      if (!existing || existing.organizationId !== request.organizationId) {
        throw new ApiError(404, "Notification not found");
      }

      // A notification that has already expired can still be edited with its
      // expiry left as it is; only a new expiry has to be ahead.
      if (
        request.body.expiresAt &&
        new Date(request.body.expiresAt).getTime() !==
          existing.expiresAt?.getTime()
      ) {
        assertExpiryIsAhead(request.body.expiresAt);
      }

      if (request.body.isActive === true) {
        await SiteNotificationModel.deactivateAll(request.organizationId);
      }

      const notification = await SiteNotificationModel.update(id, {
        content: request.body.content,
        expiresAt:
          request.body.expiresAt !== undefined
            ? request.body.expiresAt
              ? new Date(request.body.expiresAt)
              : null
            : undefined,
        isActive: request.body.isActive,
        dismissible: request.body.dismissible,
      });

      if (!notification) {
        throw new ApiError(404, "Notification not found");
      }

      return reply.send(serializeNotification(notification));
    },
  );

  app.delete(
    "/api/site-notification/:id",
    {
      schema: {
        operationId: RouteId.DeleteSiteNotification,
        description: "Delete a site notification",
        tags: ["Site Notification"],
        params: z.object({
          id: z.string(),
        }),
        response: constructResponseSchema(z.object({})),
      },
    },
    async (request, reply) => {
      const { id } = request.params;
      const existing = await SiteNotificationModel.getById(id);
      if (!existing || existing.organizationId !== request.organizationId) {
        throw new ApiError(404, "Notification not found");
      }

      await SiteNotificationModel.delete(id);
      return reply.send({});
    },
  );
};

export default routes;

/** A notification that expires in the past would never be shown. */
function assertExpiryIsAhead(expiresAt: string | null | undefined): void {
  if (expiresAt && new Date(expiresAt).getTime() <= Date.now()) {
    throw new ApiError(400, "Choose an expiry time in the future");
  }
}

function serializeNotification(notification: {
  id: string;
  content: string;
  expiresAt: Date | null;
  createdAt: Date;
  isActive: boolean;
  dismissible: boolean;
}) {
  return {
    id: notification.id,
    content: notification.content,
    expiresAt: notification.expiresAt?.toISOString() ?? null,
    createdAt: notification.createdAt.toISOString(),
    isActive: notification.isActive,
    dismissible: notification.dismissible,
  };
}
