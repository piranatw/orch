CREATE INDEX `messages_run` ON `messages` (`run_id`,`status`);--> statement-breakpoint
CREATE INDEX `permissions_run` ON `permissions` (`run_id`);--> statement-breakpoint
CREATE INDEX `tasks_session` ON `tasks` (`session_id`);--> statement-breakpoint
CREATE INDEX `tasks_status` ON `tasks` (`status`);--> statement-breakpoint
CREATE INDEX `tasks_parent` ON `tasks` (`parent_task_id`);--> statement-breakpoint
CREATE INDEX `turns_status` ON `turns` (`status`);--> statement-breakpoint
CREATE INDEX `turns_task` ON `turns` (`task_id`);