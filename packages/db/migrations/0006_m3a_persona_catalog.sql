CREATE TABLE `catalog_packs` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`version` text NOT NULL,
	`license` text,
	`license_status` text NOT NULL,
	`license_text` text,
	`notice_text` text,
	`copyright` text DEFAULT '' NOT NULL,
	`source` text DEFAULT '' NOT NULL,
	`source_kind` text NOT NULL,
	`format` text NOT NULL,
	`imported_at` text NOT NULL,
	`removed_at` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `catalog_packs_name_version_unique` ON `catalog_packs` (`name`,`version`);--> statement-breakpoint
CREATE TABLE `catalog_personas` (
	`id` text PRIMARY KEY NOT NULL,
	`pack_id` text NOT NULL,
	`slug` text NOT NULL,
	`name` text NOT NULL,
	`role` text NOT NULL,
	`description` text NOT NULL,
	`tier` text NOT NULL,
	`tools_suggested_json` text DEFAULT '[]' NOT NULL,
	`tools_accepted_json` text DEFAULT '[]' NOT NULL,
	`tags_json` text DEFAULT '[]' NOT NULL,
	`inferred_json` text DEFAULT '[]' NOT NULL,
	`body` text NOT NULL,
	`path` text NOT NULL,
	FOREIGN KEY (`pack_id`) REFERENCES `catalog_packs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `catalog_personas_pack_slug_unique` ON `catalog_personas` (`pack_id`,`slug`);--> statement-breakpoint
CREATE INDEX `catalog_personas_pack_idx` ON `catalog_personas` (`pack_id`);--> statement-breakpoint
ALTER TABLE `employees` ADD `persona_prompt` text;--> statement-breakpoint
ALTER TABLE `employees` ADD `persona_source_json` text;