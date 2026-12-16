// db.js — SQLite database (file: data/doorlock.db)
const Database = require('better-sqlite3');
const fs = require('fs');
const path = require('path');

const dataDir = path.join(__dirname, 'data');
if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir);

const db = new Database(path.join(dataDir, 'doorlock.db'));
db.pragma('journal_mode = WAL');

db.exec(`
CREATE TABLE IF NOT EXISTS events (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  type         TEXT NOT NULL,          -- UNLOCK_SUCCESS, ACCESS_DENIED, LOCKOUT, DOOR_LOCKED, DEVICE_BOOT, DEVICE_OFFLINE, DEVICE_ONLINE
  category     TEXT NOT NULL,          -- access | security | system
  severity     TEXT NOT NULL,          -- info | warning | critical
  method       TEXT,                   -- RFID | PIN | null
  uid          TEXT,                   -- RFID card UID (hex)
  user_name    TEXT,                   -- resolved name
  attempt      INTEGER,                -- failed attempt number (1..3)
  message      TEXT,
  device_id    TEXT,
  device_time  TEXT,                   -- timestamp from RTC DS3231
  received_at  TEXT NOT NULL           -- server time (ISO)
);
CREATE INDEX IF NOT EXISTS idx_events_received ON events(received_at);
CREATE INDEX IF NOT EXISTS idx_events_type ON events(type);

CREATE TABLE IF NOT EXISTS users (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL,
  rfid_uid   TEXT UNIQUE,              -- e.g. A1B2C3D4 (uppercase, no spaces)
  note       TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS devices (
  device_id  TEXT PRIMARY KEY,
  last_seen  TEXT NOT NULL,
  ip         TEXT,
  rssi       INTEGER,
  online     INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`);

const defaults = {
  notify_unlock: '1',
  notify_denied: '0',
  notify_lockout: '1',
  notify_offline: '1',
};
const insSetting = db.prepare('INSERT OR IGNORE INTO settings(key, value) VALUES (?, ?)');
for (const [k, v] of Object.entries(defaults)) insSetting.run(k, v);

module.exports = db;
