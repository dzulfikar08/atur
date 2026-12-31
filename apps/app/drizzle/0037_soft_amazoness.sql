CREATE TABLE `app_trials` (
	`user_id` text PRIMARY KEY NOT NULL,
	`started_at` text NOT NULL,
	`ends_at` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `store_subscriptions` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`source` text NOT NULL,
	`product_id` text NOT NULL,
	`plan` text NOT NULL,
	`environment` text,
	`expires_at` text NOT NULL,
	`order_id` text,
	`signed_at` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_store_subscriptions_user` ON `store_subscriptions` (`user_id`);--> statement-breakpoint
CREATE INDEX `idx_store_subscriptions_expiry` ON `store_subscriptions` (`source`,`expires_at`);