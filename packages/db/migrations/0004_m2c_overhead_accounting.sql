CREATE TABLE `transport_overhead` (
	`adapter` text PRIMARY KEY NOT NULL,
	`tokens` integer NOT NULL,
	`source` text NOT NULL,
	`measured_at` text NOT NULL
);
--> statement-breakpoint
ALTER TABLE `runs` ADD `batching_saved_est` integer;--> statement-breakpoint
ALTER TABLE `runs` ADD `overhead_saved_est` integer;--> statement-breakpoint
ALTER TABLE `runs` ADD `overhead_tokens` integer;