CREATE TABLE sales_gift_allocations (
  redemption_id INT PRIMARY KEY, merchant_id INT NOT NULL, product_id INT NOT NULL,
  cost_minor INT NULL, currency VARCHAR(3) NOT NULL,
  state ENUM('allocated','issued','released') NOT NULL DEFAULT 'allocated',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (redemption_id) REFERENCES loyalty_redemptions(id) ON DELETE CASCADE,
  FOREIGN KEY (merchant_id) REFERENCES merchants(id) ON DELETE CASCADE,
  KEY idx_gift_allocation_merchant (merchant_id,state)
);
