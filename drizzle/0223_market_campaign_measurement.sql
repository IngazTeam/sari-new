SET @sari_market_ddl = IF(EXISTS(SELECT 1 FROM information_schema.columns
  WHERE table_schema=DATABASE() AND table_name='campaigns' AND column_name='market_measurement'),
  'SELECT 1','ALTER TABLE campaigns ADD COLUMN market_measurement TINYINT NOT NULL DEFAULT 0');
--> statement-breakpoint
PREPARE sari_market_stmt FROM @sari_market_ddl;
--> statement-breakpoint
EXECUTE sari_market_stmt;
--> statement-breakpoint
DEALLOCATE PREPARE sari_market_stmt;
--> statement-breakpoint
SET @sari_market_ddl = IF(EXISTS(SELECT 1 FROM information_schema.statistics
  WHERE table_schema=DATABASE() AND table_name='ai_sales_payment_facts' AND index_name='idx_market_customer_facts'),
  'SELECT 1','CREATE INDEX idx_market_customer_facts ON ai_sales_payment_facts(merchant_id,customer_key,created_at)');
--> statement-breakpoint
PREPARE sari_market_stmt FROM @sari_market_ddl;
--> statement-breakpoint
EXECUTE sari_market_stmt;
--> statement-breakpoint
DEALLOCATE PREPARE sari_market_stmt;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS sales_market_trials (
  campaign_id INT PRIMARY KEY, merchant_id INT NOT NULL, definition_digest CHAR(64) NOT NULL,
  started_at DATETIME(3) NOT NULL, purchase_until DATETIME(3) NOT NULL, refund_until DATETIME(3) NOT NULL,
  FOREIGN KEY (campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE,
  FOREIGN KEY (merchant_id) REFERENCES merchants(id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS sales_market_trial_members (
  campaign_id INT NOT NULL, customer_key CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL, lead_score TINYINT UNSIGNED NULL, lead_grade ENUM('A','B','C','D') NULL, trial_arm ENUM('offer','control') NOT NULL,
  PRIMARY KEY(campaign_id,customer_key), FOREIGN KEY(campaign_id) REFERENCES sales_market_trials(campaign_id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS sales_market_trial_costs (
  campaign_id INT NOT NULL, trial_arm ENUM('offer','control') NOT NULL, currency CHAR(3) NOT NULL,
  costs_minor BIGINT UNSIGNED NOT NULL, evidence VARCHAR(255) NOT NULL, actor_id INT NULL,
  PRIMARY KEY(campaign_id,trial_arm,currency), FOREIGN KEY(campaign_id) REFERENCES sales_market_trials(campaign_id) ON DELETE CASCADE,
  FOREIGN KEY(actor_id) REFERENCES users(id) ON DELETE SET NULL
);
