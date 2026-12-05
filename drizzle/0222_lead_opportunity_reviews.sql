CREATE TABLE sales_opportunity_reviews (
  merchant_id INT NOT NULL, profile_id INT NOT NULL, source_message_id INT NOT NULL,
  opportunity_name VARCHAR(100) NOT NULL, readiness TINYINT UNSIGNED NULL,
  actor_id INT NULL, revision INT UNSIGNED NOT NULL DEFAULT 1,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (merchant_id, profile_id, source_message_id),
  FOREIGN KEY (merchant_id) REFERENCES merchants(id) ON DELETE CASCADE,
  FOREIGN KEY (profile_id) REFERENCES customer_profiles(id) ON DELETE CASCADE,
  FOREIGN KEY (source_message_id) REFERENCES messages(id) ON DELETE CASCADE,
  FOREIGN KEY (actor_id) REFERENCES users(id) ON DELETE SET NULL
);
