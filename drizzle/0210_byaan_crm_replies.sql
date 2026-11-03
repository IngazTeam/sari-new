CREATE TABLE IF NOT EXISTS byaan_crm_replies (
 id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
 merchant_id INT NOT NULL, conversation_id INT NOT NULL,
 request_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 binding_version CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 request_hash CHAR(64) NOT NULL, actor_key CHAR(64) NOT NULL,
 ownership_version INT NOT NULL, anchor_message_id INT NOT NULL,
 instance_id INT NOT NULL, account_digest CHAR(64) NOT NULL, customer_key CHAR(64) NOT NULL,
 body MEDIUMTEXT NULL, body_digest CHAR(64) NOT NULL,
 status VARCHAR(20) NOT NULL DEFAULT 'queued', projected_message_id INT NULL,
 created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
 claimed_at DATETIME(3) NULL, valid_until DATETIME(3) NOT NULL,
 settled_at DATETIME(3) NULL,
 UNIQUE KEY crm_reply_request (merchant_id,request_id),
 KEY crm_reply_queue (status,created_at,id),
 CONSTRAINT fk_crm_reply_merchant FOREIGN KEY (merchant_id) REFERENCES merchants(id) ON DELETE CASCADE,
 CONSTRAINT fk_crm_reply_conversation FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
