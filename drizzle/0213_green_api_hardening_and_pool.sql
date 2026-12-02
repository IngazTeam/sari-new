-- Phase 1: Green API safety persistence, conversation lookup indexes & instance pool

SET @ddl = IF(
  (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'whatsapp_instances' AND COLUMN_NAME = 'yellow_card_blocked_until') = 0,
  'ALTER TABLE `whatsapp_instances` ADD COLUMN `yellow_card_blocked_until` DATETIME(3) NULL',
  'SELECT 1'
);
--> statement-breakpoint
PREPARE sari_migration_stmt FROM @ddl;
--> statement-breakpoint
EXECUTE sari_migration_stmt;
--> statement-breakpoint
DEALLOCATE PREPARE sari_migration_stmt;
--> statement-breakpoint

SET @ddl = IF(
  (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'whatsapp_instances' AND COLUMN_NAME = 'yellow_card_reason') = 0,
  'ALTER TABLE `whatsapp_instances` ADD COLUMN `yellow_card_reason` VARCHAR(255) NULL',
  'SELECT 1'
);
--> statement-breakpoint
PREPARE sari_migration_stmt FROM @ddl;
--> statement-breakpoint
EXECUTE sari_migration_stmt;
--> statement-breakpoint
DEALLOCATE PREPARE sari_migration_stmt;
--> statement-breakpoint

SET @ddl = IF(
  (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'whatsapp_instances' AND COLUMN_NAME = 'campaign_daily_day') = 0,
  'ALTER TABLE `whatsapp_instances` ADD COLUMN `campaign_daily_day` CHAR(10) NULL',
  'SELECT 1'
);
--> statement-breakpoint
PREPARE sari_migration_stmt FROM @ddl;
--> statement-breakpoint
EXECUTE sari_migration_stmt;
--> statement-breakpoint
DEALLOCATE PREPARE sari_migration_stmt;
--> statement-breakpoint

SET @ddl = IF(
  (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'whatsapp_instances' AND COLUMN_NAME = 'campaign_daily_count') = 0,
  'ALTER TABLE `whatsapp_instances` ADD COLUMN `campaign_daily_count` INT UNSIGNED NOT NULL DEFAULT 0',
  'SELECT 1'
);
--> statement-breakpoint
PREPARE sari_migration_stmt FROM @ddl;
--> statement-breakpoint
EXECUTE sari_migration_stmt;
--> statement-breakpoint
DEALLOCATE PREPARE sari_migration_stmt;
--> statement-breakpoint

SET @ddl = IF(
  (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'whatsapp_instances' AND COLUMN_NAME = 'campaign_next_allowed_at') = 0,
  'ALTER TABLE `whatsapp_instances` ADD COLUMN `campaign_next_allowed_at` DATETIME(3) NULL',
  'SELECT 1'
);
--> statement-breakpoint
PREPARE sari_migration_stmt FROM @ddl;
--> statement-breakpoint
EXECUTE sari_migration_stmt;
--> statement-breakpoint
DEALLOCATE PREPARE sari_migration_stmt;
--> statement-breakpoint

SET @ddl = IF(
  (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'whatsapp_instances' AND COLUMN_NAME = 'webhook_last_verified_at') = 0,
  'ALTER TABLE `whatsapp_instances` ADD COLUMN `webhook_last_verified_at` DATETIME(3) NULL',
  'SELECT 1'
);
--> statement-breakpoint
PREPARE sari_migration_stmt FROM @ddl;
--> statement-breakpoint
EXECUTE sari_migration_stmt;
--> statement-breakpoint
DEALLOCATE PREPARE sari_migration_stmt;
--> statement-breakpoint

SET @ddl = IF(
  (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'conversations' AND COLUMN_NAME = 'chat_jid') = 0,
  'ALTER TABLE `conversations` ADD COLUMN `chat_jid` VARCHAR(128) NULL',
  'SELECT 1'
);
--> statement-breakpoint
PREPARE sari_migration_stmt FROM @ddl;
--> statement-breakpoint
EXECUTE sari_migration_stmt;
--> statement-breakpoint
DEALLOCATE PREPARE sari_migration_stmt;
--> statement-breakpoint

SET @ddl = IF(
  (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'conversations' AND COLUMN_NAME = 'customer_lid') = 0,
  'ALTER TABLE `conversations` ADD COLUMN `customer_lid` VARCHAR(128) NULL',
  'SELECT 1'
);
--> statement-breakpoint
PREPARE sari_migration_stmt FROM @ddl;
--> statement-breakpoint
EXECUTE sari_migration_stmt;
--> statement-breakpoint
DEALLOCATE PREPARE sari_migration_stmt;
--> statement-breakpoint

SET @ddl = IF(
  (SELECT COUNT(*) FROM INFORMATION_SCHEMA.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'conversations' AND INDEX_NAME = 'idx_conversations_merchant_phone') = 0,
  'ALTER TABLE `conversations` ADD INDEX `idx_conversations_merchant_phone` (`merchantId`, `customerPhone`)',
  'SELECT 1'
);
--> statement-breakpoint
PREPARE sari_migration_stmt FROM @ddl;
--> statement-breakpoint
EXECUTE sari_migration_stmt;
--> statement-breakpoint
DEALLOCATE PREPARE sari_migration_stmt;
--> statement-breakpoint

SET @ddl = IF(
  (SELECT COUNT(*) FROM INFORMATION_SCHEMA.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'conversations' AND INDEX_NAME = 'idx_conversations_merchant_lid') = 0,
  'ALTER TABLE `conversations` ADD INDEX `idx_conversations_merchant_lid` (`merchantId`, `customer_lid`)',
  'SELECT 1'
);
--> statement-breakpoint
PREPARE sari_migration_stmt FROM @ddl;
--> statement-breakpoint
EXECUTE sari_migration_stmt;
--> statement-breakpoint
DEALLOCATE PREPARE sari_migration_stmt;
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS `whatsapp_instance_pool` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `instance_id` VARCHAR(100) NOT NULL,
  `token` TEXT NOT NULL,
  `api_url` VARCHAR(255) NOT NULL DEFAULT 'https://api.green-api.com',
  `status` ENUM('available','assigned','retired') NOT NULL DEFAULT 'available',
  `assigned_merchant_id` INT NULL,
  `assigned_at` DATETIME(3) NULL,
  `notes` VARCHAR(255) NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY `uq_whatsapp_instance_pool_instance_id` (`instance_id`),
  KEY `idx_whatsapp_instance_pool_status_id` (`status`, `id`),
  KEY `idx_whatsapp_instance_pool_merchant` (`assigned_merchant_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
