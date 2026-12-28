-- 台股損益管理 | Neon Rev3
-- 在 Neon SQL Editor 執行一次。可安全重複執行，不會刪除舊交易或覆蓋資料。
BEGIN;
CREATE TABLE IF NOT EXISTS stock_tracker_users (
  id uuid PRIMARY KEY,
  google_sub text NOT NULL UNIQUE,
  email text NOT NULL,
  display_name text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  last_login_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS stock_tracker_sessions (
  token_hash text PRIMARY KEY CHECK (length(token_hash) = 64),
  owner_id uuid NOT NULL REFERENCES stock_tracker_users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS stock_tracker_sessions_owner_idx ON stock_tracker_sessions(owner_id, expires_at);
CREATE TABLE IF NOT EXISTS stock_tracker_heads (
  owner_id uuid PRIMARY KEY REFERENCES stock_tracker_users(id) ON DELETE CASCADE,
  revision integer NOT NULL DEFAULT 0 CHECK (revision >= 0),
  schema_version integer NOT NULL DEFAULT 7,
  updated_at timestamptz NOT NULL DEFAULT now()
);
-- 分區儲存既有帳務資料，原始欄位以 JSONB 保留，避免移轉造成股數、成本、批次資料精度或格式損失。
-- owner_id + section 為隔離範圍；所有寫入均由後端事務與 head revision 控制。
CREATE TABLE IF NOT EXISTS stock_tracker_sections (
  owner_id uuid NOT NULL REFERENCES stock_tracker_heads(owner_id) ON DELETE CASCADE,
  section text NOT NULL CHECK (section IN (
    'tx','cashBook','profitAdjustments','legacyAdjustments','corporateActions',
    'portfolios','settings','custom','names','categories','stockCategories','categoryMaster'
  )),
  payload jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(owner_id,section),
  CHECK (jsonb_typeof(payload) IN ('array','object'))
);
-- 保留前 30 個已被取代的完整版本（最新版本在 sections/head）。
CREATE TABLE IF NOT EXISTS stock_tracker_versions (
  owner_id uuid NOT NULL REFERENCES stock_tracker_heads(owner_id) ON DELETE CASCADE,
  revision integer NOT NULL CHECK(revision > 0),
  schema_version integer NOT NULL DEFAULT 7,
  snapshot jsonb NOT NULL CHECK(jsonb_typeof(snapshot)='object'),
  version_updated_at timestamptz NOT NULL,
  archived_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(owner_id,revision)
);
CREATE INDEX IF NOT EXISTS stock_tracker_versions_owner_rev_idx ON stock_tracker_versions(owner_id, revision DESC);
COMMIT;
