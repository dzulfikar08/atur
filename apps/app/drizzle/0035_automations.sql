CREATE TABLE `automation_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`automation_id` text NOT NULL,
	`source` text NOT NULL,
	`status` text NOT NULL,
	`dedupe_key` text,
	`thread_id` text,
	`issue_id` text,
	`detail` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`automation_id`) REFERENCES `automations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_automation_runs_automation` ON `automation_runs` (`automation_id`,`created_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `uq_automation_runs_dedupe` ON `automation_runs` (`automation_id`,`dedupe_key`);--> statement-breakpoint
CREATE TABLE `automations` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`name` text NOT NULL,
	`enabled` integer DEFAULT 1 NOT NULL,
	`trigger` text NOT NULL,
	`config` text NOT NULL,
	`machine_id` text NOT NULL,
	`destination` text DEFAULT 'new' NOT NULL,
	`thread_session` text,
	`terminal_project` text,
	`agent` text NOT NULL,
	`model` text,
	`access` text DEFAULT 'ask' NOT NULL,
	`prompt` text NOT NULL,
	`secret` text,
	`workspace_id` text,
	`project_id` text,
	`next_run_at` integer,
	`last_run_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_automations_user` ON `automations` (`user_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `idx_automations_due` ON `automations` (`enabled`,`next_run_at`);--> statement-breakpoint
CREATE INDEX `idx_automations_trigger` ON `automations` (`trigger`,`enabled`);