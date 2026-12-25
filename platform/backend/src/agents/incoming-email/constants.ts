/**
 * Constants for the incoming email module
 *
 * These are kept in a separate file to allow importing without triggering
 * the full module dependency chain (which includes database connections).
 * The branding singleton imported below keeps that property: at runtime it
 * pulls only shared constants and `config` (its `@/types` import is type-only).
 */
import { archestraMcpBranding } from "@/archestra-mcp-server/branding";

/**
 * How long a subscription lasts before it must be renewed. Microsoft Graph
 * allows just under a day when it signs the notifications.
 */
export const EMAIL_SUBSCRIPTION_LIFETIME_MS = 23 * 60 * 60 * 1000; // 23 hours

/**
 * Interval for background job to check and renew email subscriptions
 */
export const EMAIL_SUBSCRIPTION_RENEWAL_INTERVAL = 60 * 60 * 1000; // 1 hour

/**
 * Renew once this little time is left, which leaves many tries before expiry
 */
export const EMAIL_SUBSCRIPTION_RENEW_WITHIN_MS = 12 * 60 * 60 * 1000; // 12 hours

/**
 * A subscription that lapsed this recently (say, Archestra was down) is set up
 * again. An older one is a setup nobody uses any more.
 */
export const EMAIL_SUBSCRIPTION_REVIVE_WITHIN_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

/**
 * Maximum email body size in bytes (100KB)
 * Emails larger than this will be truncated to prevent excessive LLM context usage
 */
export const MAX_EMAIL_BODY_SIZE = 100 * 1024; // 100KB

/**
 * Retention period for processed email records in database (24 hours)
 * Records older than this will be cleaned up to prevent unbounded table growth.
 * This is much longer than needed for deduplication (which happens within seconds)
 * to provide a safety margin and allow for debugging.
 */
export const PROCESSED_EMAIL_RETENTION_MS = 24 * 60 * 60 * 1000; // 24 hours

/**
 * Interval for cleaning up old processed email records (1 hour)
 * Should be shorter than the retention period.
 */
export const PROCESSED_EMAIL_CLEANUP_INTERVAL_MS = 60 * 60 * 1000; // 1 hour

/**
 * Default display name for agent email replies, used when the agent has no name
 * of its own. Resolved per call rather than as a constant so a white-labeled
 * deployment sends under its own brand — this string is the `From` name the
 * recipient sees.
 */
export function getDefaultAgentEmailName(): string {
  return `${archestraMcpBranding.appName} Agent`;
}

/**
 * Maximum size for a single email attachment in bytes (10MB)
 * Attachments larger than this will be skipped
 */
export const MAX_ATTACHMENT_SIZE = 10 * 1024 * 1024; // 10MB

/**
 * Maximum total size for all attachments per email in bytes (25MB)
 * Microsoft Graph API has a 25MB limit for message + attachments
 */
export const MAX_TOTAL_ATTACHMENTS_SIZE = 25 * 1024 * 1024; // 25MB

/**
 * Maximum number of attachments to process per email
 * Prevents excessive API calls and processing time
 */
export const MAX_ATTACHMENTS_PER_EMAIL = 20;

/**
 * Minimum size for image attachments in bytes (2KB)
 * Filters out broken inline image references that email clients include when
 * forwarding/replying (e.g., Outlook includes tiny ~988 byte broken references
 * to the previous message's inline images). These broken images cause LLM
 * providers like Gemini to reject the request with "Provided image is not valid".
 */
export const MIN_IMAGE_ATTACHMENT_SIZE = 2 * 1024; // 2KB
