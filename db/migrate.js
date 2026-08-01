require('dotenv').config();
const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

const SQL = `
-- Drop all old tables
DROP TABLE IF EXISTS room_invites CASCADE;
DROP TABLE IF EXISTS code_history CASCADE;
DROP TABLE IF EXISTS refresh_tokens CASCADE;
DROP TABLE IF EXISTS room_participants CASCADE;
DROP TABLE IF EXISTS rooms CASCADE;
DROP TABLE IF EXISTS users CASCADE;

-- ── USERS ──────────────────────────────────────────────────────────
CREATE TABLE users (
  id            UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  username      VARCHAR(50)  UNIQUE NOT NULL,
  email         VARCHAR(255) UNIQUE NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  avatar_color  VARCHAR(20)  NOT NULL DEFAULT '#6366f1',
  created_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- ── ROOMS ──────────────────────────────────────────────────────────
CREATE TABLE rooms (
  id            UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  name          VARCHAR(100) NOT NULL,
  description   TEXT         NOT NULL DEFAULT '',
  owner_id      UUID         REFERENCES users(id) ON DELETE SET NULL,
  language      VARCHAR(50)  NOT NULL DEFAULT 'javascript',
  is_public     BOOLEAN      NOT NULL DEFAULT true,
  code_snapshot TEXT         NOT NULL DEFAULT '',
  created_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- ── ROOM PARTICIPANTS ───────────────────────────────────────────────
CREATE TABLE room_participants (
  id        UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  room_id   UUID        NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  user_id   UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(room_id, user_id)
);

-- ── REFRESH TOKENS ─────────────────────────────────────────────────
CREATE TABLE refresh_tokens (
  id         UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash VARCHAR(255) UNIQUE NOT NULL,
  expires_at TIMESTAMPTZ  NOT NULL,
  created_at TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- ── CODE HISTORY (new!) ────────────────────────────────────────────
-- Stores every run so users can go back to any previous version
CREATE TABLE code_history (
  id         UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  room_id    UUID        NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  user_id    UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code       TEXT        NOT NULL,
  language   VARCHAR(50) NOT NULL DEFAULT 'javascript',
  output     TEXT        NOT NULL DEFAULT '',
  has_error  BOOLEAN     NOT NULL DEFAULT false,
  exec_time  INTEGER,                    -- milliseconds
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ── ROOM INVITES (new!) ────────────────────────────────────────────
-- Token-based invite links for private rooms
CREATE TABLE room_invites (
  id         UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  room_id    UUID        NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  token      VARCHAR(64) UNIQUE NOT NULL,
  created_by UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  max_uses   INTEGER     NOT NULL DEFAULT 10,
  use_count  INTEGER     NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ── INDEXES ────────────────────────────────────────────────────────
CREATE INDEX idx_users_email   ON users(email);
CREATE INDEX idx_rooms_owner   ON rooms(owner_id);
CREATE INDEX idx_rooms_updated ON rooms(updated_at DESC);
CREATE INDEX idx_rooms_public  ON rooms(is_public) WHERE is_public = true;
CREATE INDEX idx_rp_room       ON room_participants(room_id);
CREATE INDEX idx_rp_user       ON room_participants(user_id);
CREATE INDEX idx_rt_user       ON refresh_tokens(user_id);
CREATE INDEX idx_rt_hash       ON refresh_tokens(token_hash);
CREATE INDEX idx_history_room  ON code_history(room_id, created_at DESC);
CREATE INDEX idx_invites_token ON room_invites(token);
CREATE INDEX idx_invites_room  ON room_invites(room_id);
`;

async function migrate() {
  console.log('⚠️  Running VolatileShell database migration...\n');
  try {
    await pool.query(SQL);
    console.log('✅ All tables created!\n');
    console.log('  📋 users           — auth & profiles');
    console.log('  📋 rooms           — collaboration rooms');
    console.log('  📋 room_participants — who joined what');
    console.log('  📋 refresh_tokens  — JWT refresh auth');
    console.log('  📋 code_history    — execution history per room [NEW]');
    console.log('  📋 room_invites    — token-based invite links [NEW]');
    console.log('\n🚀 Ready! Run: npm run dev\n');
  } catch (e) {
    console.error('❌ Migration failed:', e.message);
    process.exit(1);
  } finally {
    await pool.end();
  }
}

migrate();
