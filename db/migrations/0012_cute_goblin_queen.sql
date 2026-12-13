ALTER TABLE "ksis_change" ADD COLUMN "extras" jsonb;--> statement-breakpoint
ALTER TABLE "timesheet_row" ADD COLUMN "ksis_extras" jsonb;