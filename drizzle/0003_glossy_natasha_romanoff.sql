CREATE TABLE `rejected_apps` (
	`appid` integer PRIMARY KEY NOT NULL,
	`reason` text NOT NULL,
	`expires_at` integer,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL
);
--> statement-breakpoint
CREATE INDEX `rejected_apps_expires_at_idx` ON `rejected_apps` (`expires_at`);