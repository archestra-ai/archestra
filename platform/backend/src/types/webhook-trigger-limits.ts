/** Limits on a webhook trigger, kept free of the database schema so pure helpers and their unit tests can use them. */

/** Fields copied from the payload into the run's message. */
export const WEBHOOK_TRIGGER_MAX_FIELDS = 20;

export const WEBHOOK_TRIGGER_MAX_FILTERS = 20;

export const WEBHOOK_TRIGGER_MAX_FILTER_VALUES = 50;

/** A copied field longer than this rejects the delivery. */
export const WEBHOOK_TRIGGER_MAX_FIELD_LENGTH = 500;

export const WEBHOOK_TRIGGER_MAX_INSTRUCTIONS_LENGTH = 20_000;

export const WEBHOOK_TRIGGER_MAX_DEDUP_WINDOW_SECONDS = 7 * 24 * 60 * 60;

export const WEBHOOK_TRIGGER_MAX_COOLDOWN_SECONDS = 7 * 24 * 60 * 60;

/** The longest a replaced secret keeps verifying deliveries. */
export const WEBHOOK_TRIGGER_MAX_PREVIOUS_SECRET_SECONDS = 7 * 24 * 60 * 60;
