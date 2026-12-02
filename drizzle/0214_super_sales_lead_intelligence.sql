-- Phase 6: Super Sales Team Lead Intelligence & Campaign Proposals Engine

SET @ddl = IF(
  (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'customer_profiles' AND COLUMN_NAME = 'lead_score') = 0,
  'ALTER TABLE `customer_profiles` ADD COLUMN `lead_score` TINYINT UNSIGNED NOT NULL DEFAULT 0',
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
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'customer_profiles' AND COLUMN_NAME = 'lead_grade') = 0,
  'ALTER TABLE `customer_profiles` ADD COLUMN `lead_grade` ENUM(\'A\',\'B\',\'C\',\'D\') NOT NULL DEFAULT \'C\'',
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
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'customer_profiles' AND COLUMN_NAME = 'interest_score') = 0,
  'ALTER TABLE `customer_profiles` ADD COLUMN `interest_score` TINYINT UNSIGNED NOT NULL DEFAULT 0',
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
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'customer_profiles' AND COLUMN_NAME = 'recency_score') = 0,
  'ALTER TABLE `customer_profiles` ADD COLUMN `recency_score` TINYINT UNSIGNED NOT NULL DEFAULT 0',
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
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'customer_profiles' AND COLUMN_NAME = 'purchase_propensity') = 0,
  'ALTER TABLE `customer_profiles` ADD COLUMN `purchase_propensity` TINYINT UNSIGNED NOT NULL DEFAULT 0',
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
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'customer_profiles' AND COLUMN_NAME = 'purchasing_power') = 0,
  'ALTER TABLE `customer_profiles` ADD COLUMN `purchasing_power` ENUM(\'budget\',\'mid\',\'premium\',\'vip\') NOT NULL DEFAULT \'mid\'',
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
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'customer_profiles' AND COLUMN_NAME = 'avg_response_delay_sec') = 0,
  'ALTER TABLE `customer_profiles` ADD COLUMN `avg_response_delay_sec` INT UNSIGNED NULL',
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
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'customer_profiles' AND COLUMN_NAME = 'preferred_contact_hour') = 0,
  'ALTER TABLE `customer_profiles` ADD COLUMN `preferred_contact_hour` TINYINT UNSIGNED NULL',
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
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'customer_profiles' AND COLUMN_NAME = 'primary_interests_json') = 0,
  'ALTER TABLE `customer_profiles` ADD COLUMN `primary_interests_json` JSON NULL',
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
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'customer_profiles' AND COLUMN_NAME = 'segment_tag') = 0,
  'ALTER TABLE `customer_profiles` ADD COLUMN `segment_tag` VARCHAR(64) NOT NULL DEFAULT \'new_lead\'',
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
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'customer_profiles' AND COLUMN_NAME = 'next_best_action') = 0,
  'ALTER TABLE `customer_profiles` ADD COLUMN `next_best_action` VARCHAR(120) NULL',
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
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'customer_profiles' AND COLUMN_NAME = 'last_scored_at') = 0,
  'ALTER TABLE `customer_profiles` ADD COLUMN `last_scored_at` DATETIME(3) NULL',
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
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'customer_profiles' AND INDEX_NAME = 'idx_customer_profiles_merchant_score') = 0,
  'ALTER TABLE `customer_profiles` ADD INDEX `idx_customer_profiles_merchant_score` (`merchant_id`, `lead_score`, `segment_tag`)',
  'SELECT 1'
);
--> statement-breakpoint
PREPARE sari_migration_stmt FROM @ddl;
--> statement-breakpoint
EXECUTE sari_migration_stmt;
--> statement-breakpoint
DEALLOCATE PREPARE sari_migration_stmt;
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS `merchant_campaign_proposals` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `merchant_id` INT NOT NULL,
  `proposal_key` VARCHAR(120) NOT NULL,
  `proposal_type` ENUM('segment_offer','occasion_campaign','winback','post_purchase_upsell') NOT NULL,
  `segment_tag` VARCHAR(64) NOT NULL,
  `title_ar` VARCHAR(200) NOT NULL,
  `title_en` VARCHAR(200) NOT NULL,
  `rationale_ar` TEXT NOT NULL,
  `suggested_offer_ar` VARCHAR(300) NOT NULL,
  `suggested_message_ar` TEXT NOT NULL,
  `target_customer_count` INT UNSIGNED NOT NULL DEFAULT 0,
  `target_percentage` TINYINT UNSIGNED NOT NULL DEFAULT 0,
  `estimated_conversion_pct` TINYINT UNSIGNED NOT NULL DEFAULT 0,
  `occasion_code` VARCHAR(64) NULL,
  `status` ENUM('proposed','approved','dismissed','launched') NOT NULL DEFAULT 'proposed',
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY `uq_merchant_campaign_proposal` (`merchant_id`, `proposal_key`),
  KEY `idx_merchant_campaign_proposals_status` (`merchant_id`, `status`, `created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
