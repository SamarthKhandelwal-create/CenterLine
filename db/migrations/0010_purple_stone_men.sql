CREATE TABLE "ksis_alias" (
	"centre_id" uuid NOT NULL,
	"written" text NOT NULL,
	"student_guid" text NOT NULL,
	"student_name" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ksis_alias_centre_id_written_pk" PRIMARY KEY("centre_id","written")
);
--> statement-breakpoint
CREATE TABLE "ksis_change" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"centre_id" uuid NOT NULL,
	"row_id" uuid NOT NULL,
	"student_guid" text NOT NULL,
	"class_id" text NOT NULL,
	"student_name" text NOT NULL,
	"subject" text NOT NULL,
	"card_date" text NOT NULL,
	"card_row" integer NOT NULL,
	"cells" jsonb NOT NULL,
	"backup" jsonb NOT NULL,
	"status" text DEFAULT 'applied' NOT NULL,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"undone_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "ksis_job" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"centre_id" uuid NOT NULL,
	"mode" text NOT NULL,
	"status" text DEFAULT 'starting' NOT NULL,
	"message" text,
	"log" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"stop_requested" boolean DEFAULT false NOT NULL,
	"started_by" text NOT NULL,
	"heartbeat_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "timesheet_row_version" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"row_id" uuid NOT NULL,
	"centre_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"action" text NOT NULL,
	"summary" text NOT NULL,
	"actor" text NOT NULL,
	"snapshot" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "timesheet_row" ADD COLUMN "chosen_guid" text;--> statement-breakpoint
ALTER TABLE "ksis_alias" ADD CONSTRAINT "ksis_alias_centre_id_centre_id_fk" FOREIGN KEY ("centre_id") REFERENCES "public"."centre"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ksis_change" ADD CONSTRAINT "ksis_change_centre_id_centre_id_fk" FOREIGN KEY ("centre_id") REFERENCES "public"."centre"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ksis_change" ADD CONSTRAINT "ksis_change_row_id_timesheet_row_id_fk" FOREIGN KEY ("row_id") REFERENCES "public"."timesheet_row"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ksis_job" ADD CONSTRAINT "ksis_job_centre_id_centre_id_fk" FOREIGN KEY ("centre_id") REFERENCES "public"."centre"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "timesheet_row_version" ADD CONSTRAINT "timesheet_row_version_row_id_timesheet_row_id_fk" FOREIGN KEY ("row_id") REFERENCES "public"."timesheet_row"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "timesheet_row_version" ADD CONSTRAINT "timesheet_row_version_centre_id_centre_id_fk" FOREIGN KEY ("centre_id") REFERENCES "public"."centre"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ksis_change_row_idx" ON "ksis_change" USING btree ("row_id");--> statement-breakpoint
CREATE INDEX "ksis_change_centre_status_idx" ON "ksis_change" USING btree ("centre_id","status");--> statement-breakpoint
CREATE INDEX "ksis_job_centre_idx" ON "ksis_job" USING btree ("centre_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "timesheet_row_version_unique" ON "timesheet_row_version" USING btree ("row_id","version");