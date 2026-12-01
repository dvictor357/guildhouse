CREATE TABLE `execution_receipts` (
	`id` text PRIMARY KEY NOT NULL,
	`company_id` text NOT NULL,
	`approval_id` text NOT NULL,
	`action_hash` text NOT NULL,
	`secret_hash` text NOT NULL,
	`executor` text NOT NULL,
	`issued_at` text NOT NULL,
	`expires_at` text NOT NULL,
	`consumed_at` text,
	`outcome` text,
	`result_json` text,
	`finished_at` text,
	FOREIGN KEY (`company_id`) REFERENCES `companies`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`approval_id`) REFERENCES `approvals`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `execution_receipts_approval_unique` ON `execution_receipts` (`approval_id`);--> statement-breakpoint
CREATE INDEX `execution_receipts_company_idx` ON `execution_receipts` (`company_id`);--> statement-breakpoint
CREATE TABLE `tool_calls` (
	`id` text PRIMARY KEY NOT NULL,
	`company_id` text NOT NULL,
	`task_id` text NOT NULL,
	`run_id` text NOT NULL,
	`employee_id` text NOT NULL,
	`tool` text NOT NULL,
	`category` text,
	`outcome` text NOT NULL,
	`code` text,
	`args_hash` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`company_id`) REFERENCES `companies`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `tool_calls_company_task_idx` ON `tool_calls` (`company_id`,`task_id`);--> statement-breakpoint
ALTER TABLE `approvals` ADD `canonical_action` text;--> statement-breakpoint
ALTER TABLE `approvals` ADD `expires_at` text;--> statement-breakpoint
-- Single use is enforced by the database too: a consumed receipt cannot be un-consumed, and no receipt can be deleted.
CREATE TRIGGER `execution_receipts_no_delete` BEFORE DELETE ON `execution_receipts`
BEGIN
  SELECT RAISE(ABORT, 'execution_receipts: DELETE rejected');
END;
--> statement-breakpoint
CREATE TRIGGER `execution_receipts_single_use` BEFORE UPDATE OF `consumed_at` ON `execution_receipts`
WHEN OLD.`consumed_at` IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'execution_receipts: a consumed receipt cannot change');
END;
