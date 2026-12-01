CREATE TABLE `quest_artifacts` (
	`id` text PRIMARY KEY NOT NULL,
	`company_id` text NOT NULL,
	`task_id` text NOT NULL,
	`run_id` text NOT NULL,
	`employee_id` text,
	`root` text NOT NULL,
	`path` text NOT NULL,
	`bytes` integer NOT NULL,
	`sha256` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`company_id`) REFERENCES `companies`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`task_id`) REFERENCES `tasks`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `quest_artifacts_company_task_idx` ON `quest_artifacts` (`company_id`,`task_id`);--> statement-breakpoint
CREATE TABLE `quest_inputs` (
	`id` text PRIMARY KEY NOT NULL,
	`company_id` text NOT NULL,
	`task_id` text NOT NULL,
	`scope` text NOT NULL,
	`label` text NOT NULL,
	`content` text,
	`sha256` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`company_id`) REFERENCES `companies`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`task_id`) REFERENCES `tasks`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `quest_inputs_company_task_idx` ON `quest_inputs` (`company_id`,`task_id`);--> statement-breakpoint
CREATE TABLE `quest_reviews` (
	`id` text PRIMARY KEY NOT NULL,
	`company_id` text NOT NULL,
	`task_id` text NOT NULL,
	`run_id` text NOT NULL,
	`approval_id` text NOT NULL,
	`verdict` text NOT NULL,
	`reason` text,
	`reviewer` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`company_id`) REFERENCES `companies`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`task_id`) REFERENCES `tasks`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`approval_id`) REFERENCES `approvals`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `quest_reviews_company_task_idx` ON `quest_reviews` (`company_id`,`task_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `quest_reviews_approval_unique` ON `quest_reviews` (`approval_id`);--> statement-breakpoint
ALTER TABLE `tasks` ADD `acceptance_criteria` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `tasks` ADD `review_mode` text DEFAULT 'auto' NOT NULL;--> statement-breakpoint
ALTER TABLE `tasks` ADD `allowed_tools_json` text;--> statement-breakpoint
ALTER TABLE `tool_calls` ADD `approval_id` text;--> statement-breakpoint
-- Evidence is append-only, like the event log: a later run or review adds rows, it never rewrites one.
CREATE TRIGGER `quest_artifacts_no_update` BEFORE UPDATE ON `quest_artifacts`
BEGIN
  SELECT RAISE(ABORT, 'quest_artifacts is append-only: UPDATE rejected');
END;
--> statement-breakpoint
CREATE TRIGGER `quest_artifacts_no_delete` BEFORE DELETE ON `quest_artifacts`
BEGIN
  SELECT RAISE(ABORT, 'quest_artifacts is append-only: DELETE rejected');
END;
--> statement-breakpoint
CREATE TRIGGER `quest_reviews_no_update` BEFORE UPDATE ON `quest_reviews`
BEGIN
  SELECT RAISE(ABORT, 'quest_reviews is append-only: UPDATE rejected');
END;
--> statement-breakpoint
CREATE TRIGGER `quest_reviews_no_delete` BEFORE DELETE ON `quest_reviews`
BEGIN
  SELECT RAISE(ABORT, 'quest_reviews is append-only: DELETE rejected');
END;
--> statement-breakpoint
CREATE TRIGGER `quest_inputs_no_update` BEFORE UPDATE ON `quest_inputs`
BEGIN
  SELECT RAISE(ABORT, 'quest_inputs is append-only: UPDATE rejected');
END;
--> statement-breakpoint
CREATE TRIGGER `quest_inputs_no_delete` BEFORE DELETE ON `quest_inputs`
BEGIN
  SELECT RAISE(ABORT, 'quest_inputs is append-only: DELETE rejected');
END;
