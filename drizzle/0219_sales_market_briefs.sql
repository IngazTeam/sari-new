CREATE TABLE sales_market_briefs (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  merchant_id INT NOT NULL, market_day DATE NOT NULL, scope_digest CHAR(64) NOT NULL,
  state ENUM('researching','ready','no_sources','unavailable') NOT NULL DEFAULT 'researching',
  findings JSON NULL, recommendation VARCHAR(700) NULL,
  decision ENUM('proposed','approved','dismissed') NOT NULL DEFAULT 'proposed', decided_by INT NULL,
  decision_event CHAR(64) NULL, merchant_note VARCHAR(400) NULL,
  campaign_id INT NULL, campaign_request CHAR(64) NULL, UNIQUE KEY uq_market_brief_campaign(campaign_id),
  notification_receipt VARCHAR(255) NULL, created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_merchant_market_day(merchant_id,market_day),
  FOREIGN KEY (merchant_id) REFERENCES merchants(id) ON DELETE CASCADE
);
--> statement-breakpoint
ALTER TABLE merchant_campaign_proposals MODIFY COLUMN estimated_conversion_pct TINYINT UNSIGNED NULL DEFAULT NULL;
