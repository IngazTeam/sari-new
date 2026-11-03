CREATE TABLE IF NOT EXISTS byaan_crm_purchase_results (
 id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, merchant_id INT NOT NULL, conversation_id INT NOT NULL,
 result_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 binding_version CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 purchase_reference CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 revision INT NOT NULL, fact_hash CHAR(64) NOT NULL, request_hash CHAR(64) NOT NULL, payload MEDIUMTEXT NOT NULL,
 anchor_message_id INT NOT NULL, created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
 UNIQUE KEY crm_result_identity (merchant_id,result_id),
 UNIQUE KEY crm_result_revision (merchant_id,binding_version,purchase_reference,revision),
 KEY crm_result_conversation (merchant_id,conversation_id,binding_version),
 CONSTRAINT fk_crm_result_merchant FOREIGN KEY (merchant_id) REFERENCES merchants(id) ON DELETE CASCADE,
 CONSTRAINT fk_crm_result_conversation FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
