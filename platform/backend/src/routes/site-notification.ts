import { RouteId } from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import SiteNotificationModel from "@/models/site-notification";
import { ApiError, constructResponseSchema } from "@/types";
import {
  type SiteNotificationTone,
  SiteNotificationToneSchema,
} from "@/types/site-notification";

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
          SiteNotificationResponseSchema.nullable(),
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
          SiteNotificationResponseSchema.nullable(),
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
          tone: SiteNotificationToneSchema.optional(),
          linkText: LinkTextSchema.nullable().optional(),
          linkUrl: LinkUrlSchema.nullable().optional(),
        }),
        response: constructResponseSchema(SiteNotificationResponseSchema),
      },
    },
    async (request, reply) => {
      const organizationId = request.organizationId;

      const notification = await SiteNotificationModel.replaceCurrent({
        organizationId,
        content: request.body.content,
        expiresAt: request.body.expiresAt
          ? new Date(request.body.expiresAt)
          : undefined,
        isActive: request.body.isActive ?? true,
        dismissible: request.body.dismissible ?? true,
        tone: request.body.tone,
        linkText: request.body.linkText,
        linkUrl: request.body.linkUrl,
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
          tone: SiteNotificationToneSchema.optional(),
          linkText: LinkTextSchema.nullable().optional(),
          linkUrl: LinkUrlSchema.nullable().optional(),
        }),
        response: constructResponseSchema(SiteNotificationResponseSchema),
      },
    },
    async (request, reply) => {
      const { id } = request.params;

      const existing = await SiteNotificationModel.getById(id);
      if (!existing || existing.organizationId !== request.organizationId) {
        throw new ApiError(404, "Notification not found");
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
        tone: request.body.tone,
        linkText: request.body.linkText,
        linkUrl: request.body.linkUrl,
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

const SiteNotificationResponseSchema = z.object({
  id: z.string(),
  content: z.string(),
  expiresAt: z.string().nullable(),
  createdAt: z.string(),
  isActive: z.boolean(),
  dismissible: z.boolean(),
  tone: SiteNotificationToneSchema,
  linkText: z.string().nullable(),
  linkUrl: z.string().nullable(),
});

const LinkTextSchema = z.string().trim().min(1).max(80);

// Only web links: the banner renders this as an anchor every user sees.
const LinkUrlSchema = z
  .string()
  .trim()
  .url()
  .refine((value) => /^https?:\/\//i.test(value), {
    message: "Link must start with http:// or https://",
  });

function serializeNotification(notification: {
  id: string;
  content: string;
  expiresAt: Date | null;
  createdAt: Date;
  isActive: boolean;
  dismissible: boolean;
  tone: SiteNotificationTone;
  linkText: string | null;
  linkUrl: string | null;
}) {
  return {
    id: notification.id,
    content: notification.content,
    expiresAt: notification.expiresAt?.toISOString() ?? null,
    createdAt: notification.createdAt.toISOString(),
    isActive: notification.isActive,
    dismissible: notification.dismissible,
    tone: notification.tone,
    linkText: notification.linkText,
    linkUrl: notification.linkUrl,
  };
}
