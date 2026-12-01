CREATE TABLE `effort_rejections` (
	`model` text NOT NULL,
	`effort` text NOT NULL,
	`reason` text NOT NULL,
	`rejected_at` text NOT NULL,
	PRIMARY KEY(`model`, `effort`)
);
--> statement-breakpoint
ALTER TABLE `runs` ADD `tokens_reasoning` integer;--> statement-breakpoint
ALTER TABLE `runs` ADD `effort` text;--> statement-breakpoint
ALTER TABLE `runs` ADD `answer_budget_tokens` integer;--> statement-breakpoint
ALTER TABLE `runs` ADD `truncation` text;