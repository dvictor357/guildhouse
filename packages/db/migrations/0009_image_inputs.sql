ALTER TABLE `quest_inputs` ADD `kind` text DEFAULT 'text' NOT NULL;--> statement-breakpoint
ALTER TABLE `quest_inputs` ADD `media_type` text;--> statement-breakpoint
ALTER TABLE `quest_inputs` ADD `bytes` integer;