CREATE TABLE "ksis_student" (
	"centre_id" uuid NOT NULL,
	"student_guid" text NOT NULL,
	"student_id" text NOT NULL,
	"name" text NOT NULL,
	"subjects" jsonb NOT NULL,
	"synced_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ksis_student_centre_id_student_guid_pk" PRIMARY KEY("centre_id","student_guid")
);
--> statement-breakpoint
CREATE TABLE "timesheet_row" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"upload_id" uuid NOT NULL,
	"centre_id" uuid NOT NULL,
	"page" integer NOT NULL,
	"line" integer NOT NULL,
	"raw" jsonb NOT NULL,
	"subject" text,
	"student_guid" text,
	"class_id" text,
	"student_name" text,
	"level_sheet" text,
	"marks" text,
	"all_perfect" boolean DEFAULT false NOT NULL,
	"time" text,
	"status" text NOT NULL,
	"issues" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"warnings" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"candidates" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"target_date" text,
	"suggested_date" text,
	"ksis_plan" jsonb,
	"entered_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "timesheet_unmatched" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"centre_id" uuid NOT NULL,
	"upload_id" uuid NOT NULL,
	"row_id" uuid NOT NULL,
	"written_name" text NOT NULL,
	"subject" text,
	"level_sheet" text,
	"time" text,
	"marks" text,
	"class_date" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "timesheet_upload" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"centre_id" uuid NOT NULL,
	"uploaded_by" uuid,
	"file_name" text NOT NULL,
	"pdf" text NOT NULL,
	"page_count" integer DEFAULT 0 NOT NULL,
	"class_date" text NOT NULL,
	"dates_written" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"model" text NOT NULL,
	"input_tokens" integer DEFAULT 0 NOT NULL,
	"output_tokens" integer DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'reading' NOT NULL,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ksis_student" ADD CONSTRAINT "ksis_student_centre_id_centre_id_fk" FOREIGN KEY ("centre_id") REFERENCES "public"."centre"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "timesheet_row" ADD CONSTRAINT "timesheet_row_upload_id_timesheet_upload_id_fk" FOREIGN KEY ("upload_id") REFERENCES "public"."timesheet_upload"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "timesheet_row" ADD CONSTRAINT "timesheet_row_centre_id_centre_id_fk" FOREIGN KEY ("centre_id") REFERENCES "public"."centre"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "timesheet_unmatched" ADD CONSTRAINT "timesheet_unmatched_centre_id_centre_id_fk" FOREIGN KEY ("centre_id") REFERENCES "public"."centre"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "timesheet_unmatched" ADD CONSTRAINT "timesheet_unmatched_upload_id_timesheet_upload_id_fk" FOREIGN KEY ("upload_id") REFERENCES "public"."timesheet_upload"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "timesheet_unmatched" ADD CONSTRAINT "timesheet_unmatched_row_id_timesheet_row_id_fk" FOREIGN KEY ("row_id") REFERENCES "public"."timesheet_row"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "timesheet_upload" ADD CONSTRAINT "timesheet_upload_centre_id_centre_id_fk" FOREIGN KEY ("centre_id") REFERENCES "public"."centre"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "timesheet_upload" ADD CONSTRAINT "timesheet_upload_uploaded_by_user_id_fk" FOREIGN KEY ("uploaded_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "timesheet_row_upload_idx" ON "timesheet_row" USING btree ("upload_id","page","line");--> statement-breakpoint
CREATE INDEX "timesheet_row_centre_status_idx" ON "timesheet_row" USING btree ("centre_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "timesheet_unmatched_row_unique" ON "timesheet_unmatched" USING btree ("row_id");--> statement-breakpoint
CREATE INDEX "timesheet_unmatched_centre_idx" ON "timesheet_unmatched" USING btree ("centre_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "timesheet_upload_centre_idx" ON "timesheet_upload" USING btree ("centre_id","created_at" DESC NULLS LAST);