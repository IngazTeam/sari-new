CREATE TABLE IF NOT EXISTS byaan_sync_snapshots (
  merchant_id INT NOT NULL,
  resource VARCHAR(16) NOT NULL,
  snapshot_id CHAR(64) NOT NULL,
  binding_hash CHAR(64) NOT NULL,
  source_hash CHAR(64) NOT NULL,
  total_chunks INT NOT NULL,
  total_items INT NOT NULL,
  payload_bytes INT NOT NULL DEFAULT 0,
  status VARCHAR(16) NOT NULL DEFAULT 'collecting',
  result JSON NULL,
  expires_at DATETIME(3) NOT NULL,
  PRIMARY KEY (merchant_id, resource, snapshot_id),
  KEY byaan_snapshot_expiry (expires_at),
  CONSTRAINT byaan_snapshot_merchant FOREIGN KEY (merchant_id) REFERENCES merchants(id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS byaan_sync_snapshot_chunks (
  merchant_id INT NOT NULL,
  resource VARCHAR(16) NOT NULL,
  snapshot_id CHAR(64) NOT NULL,
  chunk_index INT NOT NULL,
  payload_hash CHAR(64) NOT NULL,
  item_count INT NOT NULL,
  payload MEDIUMTEXT NULL,
  PRIMARY KEY (merchant_id, resource, snapshot_id, chunk_index),
  CONSTRAINT byaan_snapshot_chunk_parent FOREIGN KEY (merchant_id, resource, snapshot_id)
    REFERENCES byaan_sync_snapshots(merchant_id, resource, snapshot_id) ON DELETE CASCADE
);
