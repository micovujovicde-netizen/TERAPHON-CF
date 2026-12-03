-- Canonical schema for local testing. Apply only additive migrations to existing D1.
CREATE TABLE IF NOT EXISTS licenses (
 id TEXT PRIMARY KEY, creem_customer_id TEXT, creem_subscription_id TEXT,
 creem_order_id TEXT, product_id TEXT, customer_email TEXT,
 status TEXT NOT NULL DEFAULT 'pending', expires_at TEXT,
 created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
 last_event_ms INTEGER NOT NULL DEFAULT 0, last_paid_transaction_id TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_tera_subscription ON licenses(creem_subscription_id);
CREATE TABLE IF NOT EXISTS license_transactions (
 transaction_id TEXT PRIMARY KEY, license_id TEXT NOT NULL,
 created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_tera_transactions ON license_transactions(license_id);
CREATE TABLE IF NOT EXISTS license_devices (
 license_id TEXT NOT NULL, token_hash TEXT NOT NULL,
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
 PRIMARY KEY (license_id, token_hash)
);
CREATE INDEX IF NOT EXISTS idx_tera_device_token ON license_devices(token_hash);
CREATE TABLE IF NOT EXISTS webhook_events (
 event_id TEXT PRIMARY KEY, event_type TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'received',
 received_at TEXT DEFAULT CURRENT_TIMESTAMP,
 processed_at TEXT, error_message TEXT
);
CREATE TABLE IF NOT EXISTS teraphon_trial_devices (
 device_fingerprint TEXT PRIMARY KEY NOT NULL,
 first_seen_ms INTEGER NOT NULL CHECK(first_seen_ms > 0)
);

CREATE TABLE IF NOT EXISTS teraphon_activation_codes (
 license_id TEXT PRIMARY KEY NOT NULL,
 code_hash TEXT UNIQUE NOT NULL,
 code_cipher TEXT NOT NULL,
 code_nonce TEXT NOT NULL,
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);


-- Additive mail queue; does not modify existing licence tables.
CREATE TABLE IF NOT EXISTS teraphon_email_outbox (
  license_id TEXT PRIMARY KEY NOT NULL,
  recipient_email TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  last_attempt_at INTEGER NOT NULL DEFAULT 0,
  message_id TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  sent_at TEXT
);

-- BEGIN TERAPHON_WEB_DEVICE_MIGRATION_V1
-- Additive migration for the existing teraphon-licenses database.
CREATE TABLE IF NOT EXISTS teraphon_web_links (
  challenge_hash TEXT PRIMARY KEY NOT NULL,
  browser_hash TEXT UNIQUE NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  license_id TEXT,
  anchor_hash TEXT,
  CHECK ((license_id IS NULL) = (anchor_hash IS NULL))
);
CREATE INDEX IF NOT EXISTS idx_tera_web_link_anchor
  ON teraphon_web_links (license_id, anchor_hash);
CREATE INDEX IF NOT EXISTS idx_tera_web_link_expiry
  ON teraphon_web_links (expires_at_ms) WHERE anchor_hash IS NULL;

CREATE TABLE IF NOT EXISTS teraphon_released_slots (
  license_id TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  PRIMARY KEY (license_id, token_hash)
);

CREATE TRIGGER IF NOT EXISTS tera_slot_release
AFTER DELETE ON license_devices
BEGIN
  DELETE FROM teraphon_web_links
    WHERE license_id = OLD.license_id AND anchor_hash = OLD.token_hash;
  INSERT OR IGNORE INTO teraphon_released_slots (license_id, token_hash)
    VALUES (OLD.license_id, OLD.token_hash);
END;

CREATE TRIGGER IF NOT EXISTS tera_slot_register
AFTER INSERT ON license_devices
BEGIN
  DELETE FROM teraphon_released_slots
    WHERE license_id = NEW.license_id AND token_hash = NEW.token_hash;
END;
