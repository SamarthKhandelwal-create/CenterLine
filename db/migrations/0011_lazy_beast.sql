ALTER TABLE "timesheet_row" ADD COLUMN "second_read" jsonb;--> statement-breakpoint
ALTER TABLE "timesheet_row" ADD COLUMN "class_date" text;--> statement-breakpoint
ALTER TABLE "timesheet_row" ADD COLUMN "confirm" text DEFAULT 'none' NOT NULL;--> statement-breakpoint
ALTER TABLE "timesheet_row" ADD COLUMN "shortlist" jsonb DEFAULT '[]'::jsonb NOT NULL;