CREATE TABLE "credential_definition_labels" (
	"credential_definition_id" uuid NOT NULL,
	"key_id" uuid NOT NULL,
	"value_id" uuid NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "credential_definition_labels_credential_definition_id_key_id_pk" PRIMARY KEY("credential_definition_id","key_id")
);
--> statement-breakpoint
CREATE TABLE "organization_role_labels" (
	"role_id" text NOT NULL,
	"key_id" uuid NOT NULL,
	"value_id" uuid NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "organization_role_labels_role_id_key_id_pk" PRIMARY KEY("role_id","key_id")
);
--> statement-breakpoint
CREATE TABLE "schedule_trigger_labels" (
	"schedule_trigger_id" uuid NOT NULL,
	"key_id" uuid NOT NULL,
	"value_id" uuid NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "schedule_trigger_labels_schedule_trigger_id_key_id_pk" PRIMARY KEY("schedule_trigger_id","key_id")
);
--> statement-breakpoint
CREATE TABLE "slack_agent_bot_labels" (
	"agent_id" uuid NOT NULL,
	"key_id" uuid NOT NULL,
	"value_id" uuid NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "slack_agent_bot_labels_agent_id_key_id_pk" PRIMARY KEY("agent_id","key_id")
);
--> statement-breakpoint
ALTER TABLE "credential_definition_labels" ADD CONSTRAINT "credential_definition_labels_credential_definition_id_credential_definitions_id_fk" FOREIGN KEY ("credential_definition_id") REFERENCES "public"."credential_definitions"("id") ON DELETE cascade ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "credential_definition_labels" VALIDATE CONSTRAINT "credential_definition_labels_credential_definition_id_credential_definitions_id_fk";--> statement-breakpoint
ALTER TABLE "credential_definition_labels" ADD CONSTRAINT "credential_definition_labels_key_id_label_keys_id_fk" FOREIGN KEY ("key_id") REFERENCES "public"."label_keys"("id") ON DELETE cascade ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "credential_definition_labels" VALIDATE CONSTRAINT "credential_definition_labels_key_id_label_keys_id_fk";--> statement-breakpoint
ALTER TABLE "credential_definition_labels" ADD CONSTRAINT "credential_definition_labels_value_id_label_values_id_fk" FOREIGN KEY ("value_id") REFERENCES "public"."label_values"("id") ON DELETE cascade ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "credential_definition_labels" VALIDATE CONSTRAINT "credential_definition_labels_value_id_label_values_id_fk";--> statement-breakpoint
ALTER TABLE "organization_role_labels" ADD CONSTRAINT "organization_role_labels_role_id_organization_role_id_fk" FOREIGN KEY ("role_id") REFERENCES "public"."organization_role"("id") ON DELETE cascade ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "organization_role_labels" VALIDATE CONSTRAINT "organization_role_labels_role_id_organization_role_id_fk";--> statement-breakpoint
ALTER TABLE "organization_role_labels" ADD CONSTRAINT "organization_role_labels_key_id_label_keys_id_fk" FOREIGN KEY ("key_id") REFERENCES "public"."label_keys"("id") ON DELETE cascade ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "organization_role_labels" VALIDATE CONSTRAINT "organization_role_labels_key_id_label_keys_id_fk";--> statement-breakpoint
ALTER TABLE "organization_role_labels" ADD CONSTRAINT "organization_role_labels_value_id_label_values_id_fk" FOREIGN KEY ("value_id") REFERENCES "public"."label_values"("id") ON DELETE cascade ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "organization_role_labels" VALIDATE CONSTRAINT "organization_role_labels_value_id_label_values_id_fk";--> statement-breakpoint
ALTER TABLE "schedule_trigger_labels" ADD CONSTRAINT "schedule_trigger_labels_schedule_trigger_id_schedule_triggers_id_fk" FOREIGN KEY ("schedule_trigger_id") REFERENCES "public"."schedule_triggers"("id") ON DELETE cascade ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "schedule_trigger_labels" VALIDATE CONSTRAINT "schedule_trigger_labels_schedule_trigger_id_schedule_triggers_id_fk";--> statement-breakpoint
ALTER TABLE "schedule_trigger_labels" ADD CONSTRAINT "schedule_trigger_labels_key_id_label_keys_id_fk" FOREIGN KEY ("key_id") REFERENCES "public"."label_keys"("id") ON DELETE cascade ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "schedule_trigger_labels" VALIDATE CONSTRAINT "schedule_trigger_labels_key_id_label_keys_id_fk";--> statement-breakpoint
ALTER TABLE "schedule_trigger_labels" ADD CONSTRAINT "schedule_trigger_labels_value_id_label_values_id_fk" FOREIGN KEY ("value_id") REFERENCES "public"."label_values"("id") ON DELETE cascade ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "schedule_trigger_labels" VALIDATE CONSTRAINT "schedule_trigger_labels_value_id_label_values_id_fk";--> statement-breakpoint
ALTER TABLE "slack_agent_bot_labels" ADD CONSTRAINT "slack_agent_bot_labels_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "slack_agent_bot_labels" VALIDATE CONSTRAINT "slack_agent_bot_labels_agent_id_agents_id_fk";--> statement-breakpoint
ALTER TABLE "slack_agent_bot_labels" ADD CONSTRAINT "slack_agent_bot_labels_key_id_label_keys_id_fk" FOREIGN KEY ("key_id") REFERENCES "public"."label_keys"("id") ON DELETE cascade ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "slack_agent_bot_labels" VALIDATE CONSTRAINT "slack_agent_bot_labels_key_id_label_keys_id_fk";--> statement-breakpoint
ALTER TABLE "slack_agent_bot_labels" ADD CONSTRAINT "slack_agent_bot_labels_value_id_label_values_id_fk" FOREIGN KEY ("value_id") REFERENCES "public"."label_values"("id") ON DELETE cascade ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "slack_agent_bot_labels" VALIDATE CONSTRAINT "slack_agent_bot_labels_value_id_label_values_id_fk";