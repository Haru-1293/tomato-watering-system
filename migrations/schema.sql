-- D1 (tomato-db) 最終スキーマ。初回: wrangler d1 execute tomato-db --remote --file=migrations/schema.sql
CREATE TABLE IF NOT EXISTS newest_data (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  temp REAL, hum REAL, moisture REAL, updated_at TEXT,
  temp_hum_ok INTEGER DEFAULT 1, moisture_ok INTEGER DEFAULT 1, cpu_temp REAL
);
CREATE TABLE IF NOT EXISTS data (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  temp REAL, hum REAL, moisture REAL, image_url TEXT, created_at TEXT,
  temp_hum_ok INTEGER DEFAULT 1, moisture_ok INTEGER DEFAULT 1, cpu_temp REAL
);
CREATE TABLE IF NOT EXISTS system_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_type TEXT, description TEXT, triggered_by TEXT, created_at TEXT
);
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  endpoint TEXT UNIQUE, p256dh TEXT, auth TEXT, created_at TEXT
);
