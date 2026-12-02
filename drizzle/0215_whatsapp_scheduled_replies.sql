-- Phase 3.1b: Decoupled non-blocking multi-bubble / human-delay reply queue

CREATE TABLE IF NOT EXISTS `whatsapp_scheduled_replies` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  `merchant_id` INT NOT NULL,
  `instance_id` INT NOT NULL,
  `conversation_id` INT NOT NULL,
  `incoming_message_id` INT NULL,
  `inbound_job_id` BIGINT UNSIGNED NULL,
  `partition_key` CHAR(64) NOT NULL,
  `event_key` VARCHAR(255) NOT NULL,
  `reply_plan_json` JSON NOT NULL,
  `response_text` LONGTEXT NOT NULL,
  `typing_target` VARCHAR(191) NULL,
  `effect_index` INT UNSIGNED NOT NULL DEFAULT 0,
  `human_pacing` TINYINT(1) NOT NULL DEFAULT 1,
  `status` ENUM('scheduled','sending','completed','suppressed','review') NOT NULL DEFAULT 'scheduled',
  `next_dispatch_at` DATETIME(3) NOT NULL,
  `lease_token` CHAR(36) NULL,
  `lease_until` DATETIME(3) NULL,
  `attempts` INT UNSIGNED NOT NULL DEFAULT 0,
  `last_error` VARCHAR(255) NULL,
  `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_scheduled_reply_event` (`event_key`),
  KEY `idx_scheduled_reply_due` (`status`, `next_dispatch_at`),
  KEY `idx_scheduled_reply_partition` (`partition_key`, `status`),
  KEY `idx_scheduled_reply_merchant_conv` (`merchant_id`, `conversation_id`, `status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
