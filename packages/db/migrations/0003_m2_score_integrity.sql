-- Score memory integrity.
-- Captured sources are immutable evidence: no edits, no deletes.
CREATE TRIGGER `sources_no_update` BEFORE UPDATE ON `sources`
BEGIN SELECT RAISE(ABORT, 'sources are immutable'); END;
--> statement-breakpoint
CREATE TRIGGER `sources_no_delete` BEFORE DELETE ON `sources`
BEGIN SELECT RAISE(ABORT, 'sources are immutable'); END;
--> statement-breakpoint
-- A claim's statement, quote and provenance never change; only its status may (verified → retracted).
CREATE TRIGGER `claims_content_immutable` BEFORE UPDATE OF `company_id`, `text`, `source_id`, `quote`, `quote_start`, `proposed_by`, `origin_run_id`, `created_at` ON `claims`
BEGIN SELECT RAISE(ABORT, 'claim content is immutable; add a new claim'); END;
--> statement-breakpoint
CREATE TRIGGER `claims_no_delete` BEFORE DELETE ON `claims`
BEGIN SELECT RAISE(ABORT, 'claims are retained; retract instead of deleting'); END;
--> statement-breakpoint
-- A decision's content never changes; revisions are new proposals that supersede it.
CREATE TRIGGER `decisions_content_immutable` BEFORE UPDATE OF `company_id`, `title`, `topic`, `selected_option`, `alternatives_json`, `rationale`, `evidence_json`, `dissent_json`, `supersedes_id`, `proposed_by`, `origin_run_id`, `created_at` ON `decisions`
BEGIN SELECT RAISE(ABORT, 'decision content is immutable; propose a superseding decision'); END;
--> statement-breakpoint
CREATE TRIGGER `decisions_status_machine` BEFORE UPDATE OF `status` ON `decisions`
WHEN NEW.`status` <> OLD.`status` AND NOT (
  (OLD.`status` = 'proposed' AND NEW.`status` IN ('approved', 'rejected')) OR
  (OLD.`status` = 'approved' AND NEW.`status` = 'superseded')
)
BEGIN SELECT RAISE(ABORT, 'illegal decision status transition'); END;
--> statement-breakpoint
CREATE TRIGGER `decisions_no_delete` BEFORE DELETE ON `decisions`
BEGIN SELECT RAISE(ABORT, 'decisions are retained'); END;
--> statement-breakpoint
CREATE TRIGGER `decision_supersessions_no_update` BEFORE UPDATE ON `decision_supersessions`
BEGIN SELECT RAISE(ABORT, 'decision_supersessions is append-only'); END;
--> statement-breakpoint
CREATE TRIGGER `decision_supersessions_no_delete` BEFORE DELETE ON `decision_supersessions`
BEGIN SELECT RAISE(ABORT, 'decision_supersessions is append-only'); END;
--> statement-breakpoint
CREATE TRIGGER `summaries_no_update` BEFORE UPDATE ON `summaries`
BEGIN SELECT RAISE(ABORT, 'summaries are versioned and append-only'); END;
--> statement-breakpoint
CREATE TRIGGER `summaries_no_delete` BEFORE DELETE ON `summaries`
BEGIN SELECT RAISE(ABORT, 'summaries are versioned and append-only'); END;
--> statement-breakpoint
-- Full-text index over Score records. company_id is stored and every query filters by it.
CREATE VIRTUAL TABLE `score_fts` USING fts5(
  `company_id` UNINDEXED,
  `kind` UNINDEXED,
  `ref_id` UNINDEXED,
  `title`,
  `body`,
  tokenize = 'porter unicode61'
);
