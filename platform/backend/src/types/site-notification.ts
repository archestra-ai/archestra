import { z } from "zod";

/**
 * How loudly the site notification speaks. Critical ones can't be dismissed
 * and are announced as alerts.
 */
export const SiteNotificationToneSchema = z.enum([
  "info",
  "warning",
  "critical",
]);
export type SiteNotificationTone = z.infer<typeof SiteNotificationToneSchema>;
