-- Phase 4A: Automatic tenant Tap checkout policy & deferred shipping fulfillment outbox

SET @ddl = IF(
  (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'merchant_payment_settings' AND COLUMN_NAME = 'auto_checkout_enabled') = 0,
  'ALTER TABLE `merchant_payment_settings` ADD COLUMN `auto_checkout_enabled` TINYINT(1) NOT NULL DEFAULT 0',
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
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'merchant_payment_settings' AND COLUMN_NAME = 'tax_mode') = 0,
  'ALTER TABLE `merchant_payment_settings` ADD COLUMN `tax_mode` ENUM(''none'',''included'',''excluded'') NOT NULL DEFAULT ''none''',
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
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'merchant_payment_settings' AND COLUMN_NAME = 'tax_bps') = 0,
  'ALTER TABLE `merchant_payment_settings` ADD COLUMN `tax_bps` INT NOT NULL DEFAULT 0',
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
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'merchant_payment_settings' AND COLUMN_NAME = 'shipping_mode') = 0,
  'ALTER TABLE `merchant_payment_settings` ADD COLUMN `shipping_mode` ENUM(''none'',''flat'',''free_above'') NOT NULL DEFAULT ''none''',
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
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'merchant_payment_settings' AND COLUMN_NAME = 'shipping_flat_minor') = 0,
  'ALTER TABLE `merchant_payment_settings` ADD COLUMN `shipping_flat_minor` INT NOT NULL DEFAULT 0',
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
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'merchant_payment_settings' AND COLUMN_NAME = 'free_shipping_threshold_minor') = 0,
  'ALTER TABLE `merchant_payment_settings` ADD COLUMN `free_shipping_threshold_minor` INT NOT NULL DEFAULT 0',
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
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND COLUMN_NAME = 'fulfillment_state') = 0,
  'ALTER TABLE `orders` ADD COLUMN `fulfillment_state` VARCHAR(40) NOT NULL DEFAULT ''pending''',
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
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND COLUMN_NAME = 'stock_deducted') = 0,
  'ALTER TABLE `orders` ADD COLUMN `stock_deducted` TINYINT(1) NOT NULL DEFAULT 0',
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
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND COLUMN_NAME = 'stock_restored') = 0,
  'ALTER TABLE `orders` ADD COLUMN `stock_restored` TINYINT(1) NOT NULL DEFAULT 0',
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
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND COLUMN_NAME = 'oversold_review_required') = 0,
  'ALTER TABLE `orders` ADD COLUMN `oversold_review_required` TINYINT(1) NOT NULL DEFAULT 0',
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
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND COLUMN_NAME = 'shipping_city') = 0,
  'ALTER TABLE `orders` ADD COLUMN `shipping_city` VARCHAR(120) NULL',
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
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND COLUMN_NAME = 'shipping_address') = 0,
  'ALTER TABLE `orders` ADD COLUMN `shipping_address` TEXT NULL',
  'SELECT 1'
);
--> statement-breakpoint
PREPARE sari_migration_stmt FROM @ddl;
--> statement-breakpoint
EXECUTE sari_migration_stmt;
--> statement-breakpoint
DEALLOCATE PREPARE sari_migration_stmt;
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS `order_fulfillment_events` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `merchant_id` INT NOT NULL,
  `order_id` INT NOT NULL,
  `event_type` VARCHAR(64) NOT NULL,
  `status` ENUM('pending','processing','dispatched','cancelled','failed') NOT NULL DEFAULT 'pending',
  `payload_json` JSON NULL,
  `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `processed_at` TIMESTAMP NULL,
  UNIQUE KEY `uq_order_fulfillment_event` (`order_id`, `event_type`),
  KEY `idx_fulfillment_merchant_status` (`merchant_id`, `status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
