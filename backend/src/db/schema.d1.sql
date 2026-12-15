-- ============================================================================
-- 检测网络 · 自建后端数据库结构（Cloudflare D1 / SQLite 方言版）
-- ----------------------------------------------------------------------------
-- 与 schema.sql（Postgres 版）一一对应，供 Workers Free + D1 绑定使用：
--   wrangler d1 execute detect-network-db --remote --file src/db/schema.d1.sql
-- 方言差异说明：
--   - uuid → TEXT（DEFAULT 用 randomblob 生成 32 位十六进制；存量数据里的
--     带 dashed uuid 字符串同样兼容，id 在运行时只是不透明字符串）
--   - timestamptz → TEXT ISO-8601（strftime 产出 'YYYY-MM-DDTHH:MM:SSZ'，
--     与 JS 侧 new Date().toISOString() 的排序一致）
--   - boolean → INTEGER 0/1（hide_presence / conversation_prefs.pinned·muted）
--   - double precision → REAL；date → TEXT
--   - plpgsql 函数改写为：触发器（SQLite 语法）+ 应用层 SQL（routes.ts 特判）
--   - 外键级联依赖 PRAGMA foreign_keys=D1 默认开启
-- ============================================================================

CREATE TABLE IF NOT EXISTS profiles (
  id                        TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  username                  TEXT UNIQUE,
  email                     TEXT UNIQUE,
  avatar_url                TEXT,
  nickname                  TEXT,
  openid                    TEXT,
  unionid                   TEXT,
  hide_presence             INTEGER NOT NULL DEFAULT 0,
  created_at               TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_active_at            TEXT,
  last_lat                  REAL,
  last_lng                  REAL,
  last_location_at          TEXT,
  last_login_at             TEXT,
  last_logout_at            TEXT,
  last_seen_boundary_at     TEXT,
  presence_at               TEXT,
  presence_state            TEXT,
  recovery_sent_at          TEXT,
  recovery_token_hash       TEXT,
  password_hash             TEXT,
  CONSTRAINT username_or_email CHECK (username IS NOT NULL OR email IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS conversations (
  id              TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  user1_id        TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  user2_id        TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  last_message    TEXT,
  last_message_at TEXT,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CONSTRAINT users_distinct CHECK (user1_id <> user2_id)
);
CREATE INDEX IF NOT EXISTS idx_conversations_participants ON conversations(user1_id, user2_id);

CREATE TABLE IF NOT EXISTS conversation_deletes (
  id              TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  user_id         TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (user_id, conversation_id)
);
CREATE INDEX IF NOT EXISTS idx_conv_deletes_conv ON conversation_deletes(conversation_id);

CREATE TABLE IF NOT EXISTS messages (
  id               TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  conversation_id  TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  sender_id        TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  content          TEXT NOT NULL,
  content_type     TEXT NOT NULL DEFAULT 'text',
  media_url        TEXT,
  reply_to_id      TEXT REFERENCES messages(id) ON DELETE SET NULL,
  reply_to_content TEXT,
  delivered_at     TEXT,
  read_at          TEXT,
  revoked_at       TEXT,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages(conversation_id, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_sender ON messages(sender_id);

-- 性能索引（2026-12-12）：未读部分索引 / 会话双侧排序 / 回执 / sender 时间 / openid / reply_to
CREATE INDEX IF NOT EXISTS idx_messages_unread ON messages(conversation_id, sender_id) WHERE read_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_messages_receipt ON messages(conversation_id, sender_id, delivered_at);
CREATE INDEX IF NOT EXISTS idx_messages_sender_created ON messages(sender_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_reply_to ON messages(reply_to_id);
CREATE INDEX IF NOT EXISTS idx_conversations_user1_last ON conversations(user1_id, last_message_at DESC);
CREATE INDEX IF NOT EXISTS idx_conversations_user2_last ON conversations(user2_id, last_message_at DESC);
CREATE INDEX IF NOT EXISTS idx_profiles_openid ON profiles(openid);

-- 会话偏好（置顶/免打扰，per-user）：只经专用路由 /api/conversation-prefs
-- 读写（参与者校验 + 部分更新合并），不登记 schema-map、/api/db 不可达。
-- pinned/muted 用 INTEGER 0/1 与 Postgres 版同型，避开 boolean 方言差异
-- （PG boolean 不收整数参数、D1 无 boolean 类型）。存量 D1 重跑本文件补建。
CREATE TABLE IF NOT EXISTS conversation_prefs (
  user_id         TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  pinned          INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  muted           INTEGER NOT NULL DEFAULT 0 CHECK (muted IN (0, 1)),
  updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (user_id, conversation_id)
);
CREATE INDEX IF NOT EXISTS idx_conv_prefs_conv ON conversation_prefs(conversation_id);

CREATE TABLE IF NOT EXISTS message_deletes (
  id         TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  user_id    TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (user_id, message_id)
);
CREATE INDEX IF NOT EXISTS idx_msg_deletes_msg ON message_deletes(message_id);

CREATE TABLE IF NOT EXISTS message_visibility (
  id         TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  user_id    TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (user_id, message_id)
);
CREATE INDEX IF NOT EXISTS idx_msg_visibility_msg ON message_visibility(message_id);

CREATE TABLE IF NOT EXISTS login_events (
  id         TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  user_id    TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  logged_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_login_events_user ON login_events(user_id, logged_at);

CREATE TABLE IF NOT EXISTS user_location_history (
  id         TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  user_id    TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  lat        REAL NOT NULL,
  lng        REAL NOT NULL,
  name       TEXT,
  address    TEXT,
  recorded_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_location_user ON user_location_history(user_id, recorded_at);

CREATE TABLE IF NOT EXISTS user_we_run_steps (
  id         TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  user_id    TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  day        TEXT NOT NULL,
  steps      INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (user_id, day)
);

-- 触发器：消息写入/删除时维护会话 last_message / last_message_at 快照
-- （对应 Postgres 版 refresh_conversation_last_message()；SQLite 触发器内
--   UPDATE 的 SET 子句支持标量子查询）
-- 注意：SQLite 触发器事件不支持 "INSERT OR DELETE" 组合（Postgres 专有），
-- 必须拆成两个触发器；INSERT 触发器里引用 OLD、DELETE 触发器里引用 NEW
-- 均非法，故各自独立书写。
CREATE TRIGGER IF NOT EXISTS trg_messages_last_insert
AFTER INSERT ON messages
BEGIN
  UPDATE conversations
  SET last_message = (
        SELECT m.content FROM messages m
        WHERE m.conversation_id = NEW.conversation_id
        ORDER BY m.created_at DESC LIMIT 1
      ),
      last_message_at = (
        SELECT m.created_at FROM messages m
        WHERE m.conversation_id = NEW.conversation_id
        ORDER BY m.created_at DESC LIMIT 1
      )
  WHERE id = NEW.conversation_id;
END;
CREATE TRIGGER IF NOT EXISTS trg_messages_last_delete
AFTER DELETE ON messages
BEGIN
  UPDATE conversations
  SET last_message = (
        SELECT m.content FROM messages m
        WHERE m.conversation_id = OLD.conversation_id
        ORDER BY m.created_at DESC LIMIT 1
      ),
      last_message_at = (
        SELECT m.created_at FROM messages m
        WHERE m.conversation_id = OLD.conversation_id
        ORDER BY m.created_at DESC LIMIT 1
      )
  WHERE id = OLD.conversation_id;
END;

-- 认证安全表（2026-12-12）：跨 isolate 限流 / token 版本 / logout 吊销 / 改邮箱验证码。
-- 不登记 schema-map，/api/db 不可达。存量 D1 重跑本文件即可补建（IF NOT EXISTS 幂等）。
CREATE TABLE IF NOT EXISTS auth_rate_limits (
  bucket_key TEXT PRIMARY KEY,
  hit_count  INTEGER NOT NULL DEFAULT 0,
  reset_at   TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS auth_token_versions (
  user_id    TEXT PRIMARY KEY,
  version    INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS revoked_tokens (
  jti        TEXT PRIMARY KEY,
  user_id    TEXT,
  expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS email_change_codes (
  user_id    TEXT PRIMARY KEY,
  new_email  TEXT NOT NULL,
  code_hash  TEXT NOT NULL,
  sent_at    TEXT NOT NULL,
  attempts   INTEGER NOT NULL DEFAULT 0
);
