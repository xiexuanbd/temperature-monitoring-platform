ALTER TABLE alarms ADD COLUMN peak_value REAL;
--> statement-breakpoint
ALTER TABLE points ADD COLUMN recover_streak INTEGER NOT NULL DEFAULT 0;
