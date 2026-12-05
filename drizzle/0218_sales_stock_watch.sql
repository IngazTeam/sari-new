CREATE TABLE sales_stock_watches (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  merchant_id INT NOT NULL, conversation_id INT NOT NULL, product_id INT NOT NULL, source_message_id INT NOT NULL,
  variant_key INT NOT NULL DEFAULT 0, watch_kind ENUM('stock','seat') NOT NULL DEFAULT 'stock',
  day_part ENUM('any','morning','evening') NOT NULL DEFAULT 'any',
  state ENUM('waiting','cancelled','notified','review') NOT NULL DEFAULT 'waiting',
  provider_message_id VARCHAR(255) NULL, updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_sales_stock_watch (merchant_id,conversation_id,product_id,variant_key),
  KEY idx_stock_watch_due (state,product_id,id),
  FOREIGN KEY (merchant_id) REFERENCES merchants(id) ON DELETE CASCADE,
  FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE,
  FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE,
  FOREIGN KEY (source_message_id) REFERENCES messages(id) ON DELETE CASCADE
);
