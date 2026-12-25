import { boolean, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import type { SiteNotificationTone } from "@/types/site-notification";
import organizationsTable from "./organization";

const siteNotificationsTable = pgTable("site_notification", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id")
    .notNull()
    .references(() => organizationsTable.id, { onDelete: "cascade" }),
  content: text("content").notNull(),
  expiresAt: timestamp("expires_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
  isActive: boolean("is_active").notNull().default(true),
  /** When false, the banner shows no close button and ignores past dismissals. */
  dismissible: boolean("dismissible").notNull().default(true),
  tone: text("tone").$type<SiteNotificationTone>().notNull().default("info"),
  /** An optional link shown after the text. */
  linkText: text("link_text"),
  linkUrl: text("link_url"),
});

export default siteNotificationsTable;
