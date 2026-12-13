CREATE TABLE "roster_sync" (
	"centre_id" uuid PRIMARY KEY NOT NULL,
	"file_id" text NOT NULL,
	"next_run_at" timestamp with time zone NOT NULL,
	"last_run_at" timestamp with time zone,
	"last_status" text,
	"last_result" jsonb
);
--> statement-breakpoint
ALTER TABLE "roster_sync" ADD CONSTRAINT "roster_sync_centre_id_centre_id_fk" FOREIGN KEY ("centre_id") REFERENCES "public"."centre"("id") ON DELETE cascade ON UPDATE no action;