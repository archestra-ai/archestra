-- drizzle-migration-linter: allow-breaking
-- drizzle-migration-linter: reason=Both foreign keys are on a2a_task_files, which this migration creates empty: the add-validating-constraint rule scans no existing rows, and attaching them only briefly locks a2a_task and files. ON DELETE CASCADE is intended: a link goes with its task or its file, and the file itself is never deleted through it. The index is on the new empty table.
CREATE TABLE "a2a_task_files" (
	"task_id" uuid NOT NULL,
	"file_id" uuid NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "a2a_task_files_task_id_file_id_pk" PRIMARY KEY("task_id","file_id")
);
--> statement-breakpoint
ALTER TABLE "a2a_task_files" ADD CONSTRAINT "a2a_task_files_task_id_a2a_task_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."a2a_task"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "a2a_task_files" ADD CONSTRAINT "a2a_task_files_file_id_files_id_fk" FOREIGN KEY ("file_id") REFERENCES "public"."files"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "a2a_task_files_file_id_idx" ON "a2a_task_files" USING btree ("file_id");