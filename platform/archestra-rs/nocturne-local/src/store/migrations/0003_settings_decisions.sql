-- The decision model a local run asks (its key is a file, never here) and the person's own
-- steering; null for none. An organization's steering is never kept on the device.
ALTER TABLE nocturne_settings ADD COLUMN decision_provider TEXT;
ALTER TABLE nocturne_settings ADD COLUMN decision_model TEXT;
ALTER TABLE nocturne_settings ADD COLUMN decision_base_url TEXT;
ALTER TABLE nocturne_settings ADD COLUMN personal_instructions TEXT;
