CREATE TABLE IF NOT EXISTS byaan_crm_bridges (
 merchant_id INT NOT NULL PRIMARY KEY, connection_id INT NOT NULL,
 binding_version CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 binding_hash CHAR(64) NOT NULL, enabled TINYINT NOT NULL DEFAULT 0,
 start_message_id INT NOT NULL DEFAULT 0, revision INT NOT NULL DEFAULT 1,
 started_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
 CONSTRAINT fk_crm_bridge_merchant FOREIGN KEY (merchant_id) REFERENCES merchants(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS byaan_crm_message_sources (
 message_id INT NOT NULL PRIMARY KEY, merchant_id INT NOT NULL, conversation_id INT NOT NULL,
 purpose VARCHAR(16) NOT NULL,
 KEY crm_source_conversation (merchant_id,conversation_id,message_id),
 CONSTRAINT fk_crm_source_message FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS byaan_crm_streams (
 merchant_id INT NOT NULL, binding_version CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 conversation_id INT NOT NULL, last_message_id INT NOT NULL DEFAULT 0, sequence INT NOT NULL DEFAULT 0,
 snapshot JSON NULL, updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
 PRIMARY KEY (merchant_id,binding_version,conversation_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS byaan_crm_outbox (
 id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, merchant_id INT NOT NULL,
 binding_version CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL, conversation_id INT NOT NULL,
 sequence INT NOT NULL, event_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 source_key CHAR(64) NOT NULL, payload MEDIUMTEXT NULL,
 status VARCHAR(20) NOT NULL DEFAULT 'pending', attempts INT NOT NULL DEFAULT 0,
 claim_token CHAR(36) NULL, claimed_at DATETIME(3) NULL, available_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
 receipt_state VARCHAR(20) NULL, error_code VARCHAR(50) NULL,
 UNIQUE KEY crm_outbox_source (merchant_id,binding_version,source_key),
 UNIQUE KEY crm_outbox_sequence (merchant_id,binding_version,conversation_id,sequence),
 KEY crm_outbox_due (status,available_at),
 CONSTRAINT fk_crm_outbox_merchant FOREIGN KEY (merchant_id) REFERENCES merchants(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS byaan_crm_commands (
 merchant_id INT NOT NULL, command_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 request_hash CHAR(64) NOT NULL, result_json JSON NOT NULL, created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
 PRIMARY KEY (merchant_id,command_id),
 CONSTRAINT fk_crm_command_merchant FOREIGN KEY (merchant_id) REFERENCES merchants(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
