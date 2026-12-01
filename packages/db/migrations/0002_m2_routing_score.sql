CREATE TABLE `claims` (
	`id` text PRIMARY KEY NOT NULL,
	`company_id` text NOT NULL,
	`text` text NOT NULL,
	`source_id` text NOT NULL,
	`quote` text NOT NULL,
	`quote_start` integer NOT NULL,
	`status` text DEFAULT 'verified' NOT NULL,
	`proposed_by` text NOT NULL,
	`origin_run_id` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`company_id`) REFERENCES `companies`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `claims_company_idx` ON `claims` (`company_id`);--> statement-breakpoint
CREATE TABLE `decision_supersessions` (
	`id` text PRIMARY KEY NOT NULL,
	`company_id` text NOT NULL,
	`old_decision_id` text NOT NULL,
	`new_decision_id` text NOT NULL,
	`approved_by` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`company_id`) REFERENCES `companies`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `decision_supersessions_old_unique` ON `decision_supersessions` (`old_decision_id`);--> statement-breakpoint
CREATE INDEX `decision_supersessions_company_idx` ON `decision_supersessions` (`company_id`);--> statement-breakpoint
CREATE TABLE `decisions` (
	`id` text PRIMARY KEY NOT NULL,
	`company_id` text NOT NULL,
	`title` text NOT NULL,
	`topic` text,
	`selected_option` text NOT NULL,
	`alternatives_json` text DEFAULT '[]' NOT NULL,
	`rationale` text NOT NULL,
	`evidence_json` text DEFAULT '[]' NOT NULL,
	`dissent_json` text DEFAULT '[]' NOT NULL,
	`supersedes_id` text,
	`status` text DEFAULT 'proposed' NOT NULL,
	`proposed_by` text NOT NULL,
	`origin_run_id` text,
	`approval_id` text,
	`decided_by` text,
	`decided_at` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`company_id`) REFERENCES `companies`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `decisions_company_status_idx` ON `decisions` (`company_id`,`status`);--> statement-breakpoint
CREATE TABLE `sources` (
	`id` text PRIMARY KEY NOT NULL,
	`company_id` text NOT NULL,
	`kind` text NOT NULL,
	`title` text NOT NULL,
	`uri` text,
	`content` text NOT NULL,
	`content_hash` text NOT NULL,
	`byte_size` integer NOT NULL,
	`added_by` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`company_id`) REFERENCES `companies`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sources_company_hash_unique` ON `sources` (`company_id`,`content_hash`);--> statement-breakpoint
CREATE INDEX `sources_company_idx` ON `sources` (`company_id`);--> statement-breakpoint
CREATE TABLE `summaries` (
	`id` text PRIMARY KEY NOT NULL,
	`company_id` text NOT NULL,
	`employee_id` text NOT NULL,
	`version` integer NOT NULL,
	`content` text NOT NULL,
	`run_count` integer NOT NULL,
	`tokens_covered` integer NOT NULL,
	`last_run_id` text,
	`last_run_started_at` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`company_id`) REFERENCES `companies`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `summaries_employee_version_unique` ON `summaries` (`company_id`,`employee_id`,`version`);--> statement-breakpoint
ALTER TABLE `runs` ADD `tier` text;--> statement-breakpoint
ALTER TABLE `runs` ADD `baseline_tokens_est` integer;--> statement-breakpoint
ALTER TABLE `runs` ADD `routing_saved_est` integer;--> statement-breakpoint
ALTER TABLE `runs` ADD `compaction_saved_est` integer;--> statement-breakpoint
ALTER TABLE `runs` ADD `batch_id` text;--> statement-breakpoint
ALTER TABLE `runs` ADD `prompt_prefix_hash` text;