-- 2026 總統盃 NFC 報到系統 D1 資料表
CREATE TABLE IF NOT EXISTS teams (
  id INTEGER PRIMARY KEY, event_item TEXT NOT NULL, category TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL, org TEXT NOT NULL DEFAULT '', photo TEXT NOT NULL DEFAULT '');

-- 一個真人一筆。同一人參加多隊時，members 會有多筆指到同一個 person
CREATE TABLE IF NOT EXISTS persons (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, qr TEXT NOT NULL UNIQUE);

-- code = teamId-memberIndex，例如 4-1
CREATE TABLE IF NOT EXISTS members (
  code TEXT PRIMARY KEY,
  team_id INTEGER NOT NULL REFERENCES teams(id),
  person_id TEXT NOT NULL REFERENCES persons(id),
  position INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS ix_members_person ON members(person_id);

CREATE TABLE IF NOT EXISTS wristbands (
  id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT NOT NULL,
  person_id TEXT NOT NULL REFERENCES persons(id),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','replaced','lost')),
  bound_at TEXT NOT NULL, bound_by TEXT NOT NULL, ended_at TEXT, reason TEXT);
-- 一環一人、一人一環，由資料庫保證
CREATE UNIQUE INDEX IF NOT EXISTS ux_band_uid ON wristbands(uid) WHERE status='active';
CREATE UNIQUE INDEX IF NOT EXISTS ux_band_person ON wristbands(person_id) WHERE status='active';
CREATE INDEX IF NOT EXISTS ix_band_uid ON wristbands(uid);

CREATE TABLE IF NOT EXISTS checkins (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  person_id TEXT NOT NULL REFERENCES persons(id), uid TEXT,
  checked_at TEXT NOT NULL,               -- 伺服器時間
  client_time TEXT,                       -- 現場裝置時間（離線補傳時備查）
  station TEXT NOT NULL DEFAULT '',
  channel TEXT NOT NULL CHECK (channel IN ('usb','android','manual','qr')),
  operator TEXT NOT NULL, synced INTEGER NOT NULL DEFAULT 0,  -- 1 = 離線補傳
  idempotency_key TEXT NOT NULL UNIQUE,
  cancelled_at TEXT, cancelled_by TEXT, cancel_reason TEXT);
-- 每人只能有一筆有效報到
CREATE UNIQUE INDEX IF NOT EXISTS ux_checkin_person ON checkins(person_id) WHERE cancelled_at IS NULL;
CREATE INDEX IF NOT EXISTS ix_checkin_person ON checkins(person_id);

CREATE TABLE IF NOT EXISTS operators (
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin','staff','judge')),
  token_hash TEXT NOT NULL UNIQUE, active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, action TEXT NOT NULL, target TEXT NOT NULL DEFAULT '',
  operator TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS login_fail (ip TEXT NOT NULL, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS ix_login_fail ON login_fail(ip, at);

CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
INSERT OR IGNORE INTO meta VALUES ('version', 1);
