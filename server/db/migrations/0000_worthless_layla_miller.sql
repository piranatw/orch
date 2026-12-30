CREATE TABLE `events` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`run_id` text,
	`session_id` text,
	`turn_id` text,
	`type` text NOT NULL,
	`payload` text NOT NULL,
	`dedupe_key` text,
	`ts` integer NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `events_dedupe` ON `events` (`dedupe_key`);--> statement-breakpoint
CREATE INDEX `events_run` ON `events` (`run_id`);--> statement-breakpoint
CREATE INDEX `events_session` ON `events` (`session_id`);--> statement-breakpoint
CREATE TABLE `evidence` (
	`run_id` text NOT NULL,
	`round` integer NOT NULL,
	`status` text NOT NULL,
	`diff` text DEFAULT '' NOT NULL,
	`files` text NOT NULL,
	`checks` text NOT NULL,
	`problems` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`run_id`, `round`),
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `handoffs` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`task_id` text NOT NULL,
	`from_session_id` text NOT NULL,
	`to_session_id` text,
	`payload` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `handoffs_task` ON `handoffs` (`task_id`);--> statement-breakpoint
CREATE TABLE `machines` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`kind` text NOT NULL,
	`role` text NOT NULL,
	`ssh_alias` text,
	`host` text,
	`port` integer,
	`username` text,
	`identity_file` text,
	`host_key` text,
	`default_cwd` text NOT NULL,
	`roots` text NOT NULL,
	`cli_paths` text NOT NULL,
	`status` text DEFAULT 'unknown' NOT NULL,
	`status_detail` text,
	`last_seen_at` integer,
	`clis` text
);
--> statement-breakpoint
CREATE TABLE `memory` (
	`project_id` text NOT NULL,
	`section` text NOT NULL,
	`content` text NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`project_id`, `section`),
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `messages` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text,
	`session_id` text NOT NULL,
	`sender` text NOT NULL,
	`content` text NOT NULL,
	`status` text NOT NULL,
	`created_at` integer NOT NULL,
	`delivered_at` integer,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `permissions` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text,
	`session_id` text NOT NULL,
	`tool` text NOT NULL,
	`input` text,
	`status` text NOT NULL,
	`created_at` integer NOT NULL,
	`resolved_at` integer,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `projects` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`machine_id` text NOT NULL,
	`path` text NOT NULL,
	`default_workflow_id` text,
	`default_definition` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`machine_id`) REFERENCES `machines`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `quotas` (
	`provider` text NOT NULL,
	`machine_id` text NOT NULL,
	`name` text NOT NULL,
	`used_percent` real,
	`remaining_percent` real,
	`resets_at` integer,
	`observed_at` integer NOT NULL,
	PRIMARY KEY(`provider`, `machine_id`, `name`)
);
--> statement-breakpoint
CREATE TABLE `runs` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`title` text NOT NULL,
	`prompt` text NOT NULL,
	`attachments` text NOT NULL,
	`workflow_id` text,
	`workflow_version` integer,
	`definition` text NOT NULL,
	`status` text NOT NULL,
	`stage` text NOT NULL,
	`round` integer NOT NULL,
	`final_answer` text,
	`blocker` text,
	`workspace_state` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `session_skills` (
	`session_id` text NOT NULL,
	`skill_id` text NOT NULL,
	`name` text NOT NULL,
	`hash` text NOT NULL,
	`delivery` text NOT NULL,
	`ts` integer NOT NULL,
	PRIMARY KEY(`session_id`, `skill_id`),
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text,
	`project_id` text,
	`parent_id` text,
	`role_id` text NOT NULL,
	`role_kind` text NOT NULL,
	`role` text,
	`name` text NOT NULL,
	`provider` text NOT NULL,
	`model` text DEFAULT '' NOT NULL,
	`reasoning` text DEFAULT '' NOT NULL,
	`machine_id` text NOT NULL,
	`cwd` text NOT NULL,
	`mode` text NOT NULL,
	`native_session_id` text,
	`tmux_name` text,
	`status` text NOT NULL,
	`activity` text DEFAULT '' NOT NULL,
	`task` text DEFAULT '' NOT NULL,
	`note` text DEFAULT '' NOT NULL,
	`depth` integer DEFAULT 0 NOT NULL,
	`mcp_token_hash` text,
	`started_at` integer,
	`ended_at` integer,
	`last_event_at` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `sessions_run` ON `sessions` (`run_id`);--> statement-breakpoint
CREATE TABLE `settings` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `skill_assignments` (
	`skill_id` text NOT NULL,
	`scope` text NOT NULL,
	`target_id` text NOT NULL,
	PRIMARY KEY(`skill_id`, `scope`, `target_id`),
	FOREIGN KEY (`skill_id`) REFERENCES `skills`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `skills` (
	`id` text PRIMARY KEY NOT NULL,
	`machine_id` text NOT NULL,
	`name` text NOT NULL,
	`description` text NOT NULL,
	`category` text DEFAULT '' NOT NULL,
	`path` text NOT NULL,
	`real_path` text NOT NULL,
	`scope` text NOT NULL,
	`source` text NOT NULL,
	`hash` text NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`has_scripts` integer DEFAULT false NOT NULL,
	`compatibility` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `skills_path` ON `skills` (`machine_id`,`path`);--> statement-breakpoint
CREATE TABLE `tasks` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`key` text NOT NULL,
	`kind` text NOT NULL,
	`round` integer NOT NULL,
	`session_id` text NOT NULL,
	`parent_task_id` text,
	`title` text NOT NULL,
	`instructions` text NOT NULL,
	`status` text NOT NULL,
	`attempt` integer DEFAULT 1 NOT NULL,
	`result` text,
	`error` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `tasks_key` ON `tasks` (`run_id`,`key`);--> statement-breakpoint
CREATE TABLE `turns` (
	`id` text PRIMARY KEY NOT NULL,
	`task_id` text,
	`session_id` text NOT NULL,
	`prompt` text NOT NULL,
	`status` text NOT NULL,
	`job_dir` text NOT NULL,
	`pid` integer,
	`offset` integer DEFAULT 0 NOT NULL,
	`exit_code` integer,
	`baseline` text,
	`started_at` integer,
	`ended_at` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`task_id`) REFERENCES `tasks`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `turns_session` ON `turns` (`session_id`);--> statement-breakpoint
CREATE TABLE `usage_raw` (
	`key` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`payload` text NOT NULL,
	`ts` integer NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `usage_records` (
	`key` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`run_id` text,
	`turn_id` text,
	`provider` text NOT NULL,
	`model` text NOT NULL,
	`machine_id` text NOT NULL,
	`project_id` text,
	`workflow_id` text,
	`input` integer,
	`output` integer,
	`cached_input` integer,
	`cache_creation` integer,
	`reasoning` integer,
	`total` integer,
	`cost_usd` real,
	`context_used` integer,
	`context_window` integer,
	`final` integer NOT NULL,
	`ts` integer NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `usage_session` ON `usage_records` (`session_id`);--> statement-breakpoint
CREATE INDEX `usage_run` ON `usage_records` (`run_id`);--> statement-breakpoint
CREATE INDEX `usage_ts` ON `usage_records` (`ts`);--> statement-breakpoint
CREATE TABLE `workflow_versions` (
	`workflow_id` text NOT NULL,
	`version` integer NOT NULL,
	`definition` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`workflow_id`, `version`),
	FOREIGN KEY (`workflow_id`) REFERENCES `workflows`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `workflows` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`builtin` integer DEFAULT false NOT NULL,
	`version` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `workspaces` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`machine_id` text NOT NULL,
	`path` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`machine_id`) REFERENCES `machines`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `workspaces_path` ON `workspaces` (`machine_id`,`path`);--> statement-breakpoint
CREATE TABLE `worktrees` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`session_id` text,
	`machine_id` text NOT NULL,
	`repo_path` text NOT NULL,
	`path` text NOT NULL,
	`branch` text NOT NULL,
	`base` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE cascade
);
