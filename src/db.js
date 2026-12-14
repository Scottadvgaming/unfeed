'use strict';

/**
 * Database layer for Unfeed (API.md Sections 3 and 7).
 *
 * - Production path: PostgreSQL via DATABASE_URL (pg Pool).
 * - Local-dev fallback: when DATABASE_URL is unset AND NODE_ENV is not
 *   'production', Node 24 built-in `node:sqlite` with a file at
 *   ./data/unfeed.db. The SQLite path is NEVER used in production.
 * - Both paths expose the same interface: query(text, params) returning
 *   { rows, rowCount } (pg-compatible shape), initDb(), transaction(fn),
 *   close().
 * - SQLite: $1/$2 placeholders are translated to ?; SELECT / RETURNING
 *   statements use .all(), everything else .run().
 *
 * NOTE (necessary deviation from the literal Section 3 DDL): the contract
 * writes `INTEGER` columns for epoch-millisecond timestamps and byte counts,
 * but PostgreSQL INTEGER is 32-bit (max ~2.1e9) while epoch ms is ~1.77e12
 * and 5 GiB is ~5.4e9 — both overflow. On the PostgreSQL path only, every
 * INTEGER in the DDL is therefore created as BIGINT. Table/column names,
 * constraints, defaults and indexes are unchanged, and the API-visible
 * behaviour is identical. SQLite INTEGER is already 64-bit, so the SQLite
 * path uses the DDL verbatim.
 */

const fs = require('node:fs');
const path = require('node:path');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  username_lower TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  display_name TEXT NOT NULL,
  bio TEXT NOT NULL DEFAULT '',
  location TEXT NOT NULL DEFAULT '',
  website TEXT NOT NULL DEFAULT '',
  accent_color TEXT NOT NULL DEFAULT '#c6f135',
  avatar_key TEXT,
  banner_key TEXT,
  allow_friend_requests INTEGER NOT NULL DEFAULT 1,
  is_admin INTEGER NOT NULL DEFAULT 0,
  is_supporter INTEGER NOT NULL DEFAULT 0,
  supporter_until INTEGER,
  supporter_cancelled INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS videos (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  file_key TEXT NOT NULL,
  file_size INTEGER NOT NULL,
  mime TEXT NOT NULL,
  duration_seconds INTEGER,
  thumbnail_key TEXT,
  comments_enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE TABLE IF NOT EXISTS video_views (
  video_id TEXT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (video_id, user_id)
);
CREATE TABLE IF NOT EXISTS reactions (
  video_id TEXT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  value INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (video_id, user_id)
);
CREATE TABLE IF NOT EXISTS comments (
  id TEXT PRIMARY KEY,
  video_id TEXT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0,
  hidden INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE TABLE IF NOT EXISTS moderators (
  channel_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  moderator_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (channel_user_id, moderator_user_id)
);
CREATE TABLE IF NOT EXISTS channel_bans (
  channel_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  banned_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (channel_user_id, banned_user_id)
);
CREATE TABLE IF NOT EXISTS subscriptions (
  subscriber_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (subscriber_id, channel_id)
);
CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  actor_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  video_id TEXT REFERENCES videos(id) ON DELETE CASCADE,
  comment_id TEXT REFERENCES comments(id) ON DELETE CASCADE,
  message TEXT NOT NULL DEFAULT '',
  read INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS reports (
  id TEXT PRIMARY KEY,
  reporter_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  details TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open',
  snapshot_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  resolved_by TEXT REFERENCES users(id) ON DELETE SET NULL
);
CREATE TABLE IF NOT EXISTS friendships (
  id TEXT PRIMARY KEY,
  requester_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  addressee_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL,
  UNIQUE (requester_id, addressee_id)
);
CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  user_a_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_b_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  UNIQUE (user_a_id, user_b_id)
);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  sender_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  body TEXT,
  video_id TEXT REFERENCES videos(id) ON DELETE SET NULL,
  file_key TEXT,
  file_size INTEGER,
  read INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS upload_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  filename TEXT NOT NULL,
  mime TEXT NOT NULL,
  total_size INTEGER NOT NULL,
  chunk_size INTEGER NOT NULL,
  chunks_total INTEGER NOT NULL,
  chunks_received INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',
  purpose TEXT NOT NULL DEFAULT 'video',
  conversation_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS upload_usage (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  month TEXT NOT NULL,
  bytes_used INTEGER NOT NULL DEFAULT 0,
  UNIQUE (user_id, month)
);
CREATE TABLE IF NOT EXISTS playlists (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  visibility TEXT NOT NULL DEFAULT 'public',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS playlist_items (
  playlist_id TEXT NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
  video_id TEXT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  added_at INTEGER NOT NULL,
  added_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  PRIMARY KEY (playlist_id, video_id)
);
CREATE TABLE IF NOT EXISTS dmca_requests (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL DEFAULT 'takedown',
  name TEXT NOT NULL,
  company TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL,
  work_description TEXT NOT NULL,
  infringing_urls TEXT NOT NULL,
  good_faith INTEGER NOT NULL DEFAULT 0,
  accuracy INTEGER NOT NULL DEFAULT 0,
  signature TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'new',
  created_at INTEGER NOT NULL,
  reviewed_at INTEGER
);
CREATE TABLE IF NOT EXISTS search_terms (
  term TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_videos_created ON videos(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_videos_user ON videos(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_comments_video ON comments(video_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_playlists_owner ON playlists(owner_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_playlist_items_order ON playlist_items(playlist_id, position ASC);
CREATE INDEX IF NOT EXISTS idx_dmca_created ON dmca_requests(created_at DESC, id DESC);
`;

const SQLITE_PATH = path.resolve(process.cwd(), 'data', 'unfeed.db');

let mode = null; // 'pg' | 'sqlite'
let pool = null;
let sqliteDb = null;
let initialized = false;

function resolveMode() {
  if (mode) return mode;
  if (process.env.DATABASE_URL) {
    mode = 'pg';
  } else if (process.env.NODE_ENV === 'production') {
    throw new Error(
      'DATABASE_URL is required in production (the SQLite fallback is local-dev only)',
    );
  } else {
    mode = 'sqlite';
  }
  return mode;
}

function ensureOpen() {
  resolveMode();
  if (mode === 'pg') {
    if (!pool) {
      const { Pool, types } = require('pg');
      // pg returns BIGINT (OID 20) as strings by default. This schema stores
      // epoch-ms timestamps and byte counts as BIGINT on Postgres, and the
      // rest of the code compares them with === 1 / numeric operators, so
      // parse int8 as a JS Number. All values here (epoch ms ~1.8e12, byte
      // counts) are far below Number.MAX_SAFE_INTEGER (~9.0e15).
      types.setTypeParser(20, (val) => parseInt(val, 10));
      pool = new Pool({ connectionString: process.env.DATABASE_URL });
      pool.on('error', (err) => {
        // eslint-disable-next-line no-console
        console.error('Unexpected pg pool error', err);
      });
    }
  } else if (!sqliteDb) {
    fs.mkdirSync(path.dirname(SQLITE_PATH), { recursive: true });
    const { DatabaseSync } = require('node:sqlite');
    sqliteDb = new DatabaseSync(SQLITE_PATH);
    sqliteDb.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;');
  }
}

/** Run the Section 3 schema (idempotent). Safe to call more than once. */
async function initDb() {
  ensureOpen();
  if (mode === 'pg') {
    // See the header note: INTEGER -> BIGINT on Postgres only.
    const pgSchema = SCHEMA.replace(/\bINTEGER\b/g, 'BIGINT');
    await pool.query(pgSchema);
  } else {
    sqliteDb.exec(SCHEMA);
  }
  initialized = true;
}

/**
 * Translate $1/$2 placeholders to ?. A placeholder may be referenced more
 * than once in a statement (e.g. the same search word matched against both
 * title and description); each reference gets its own ? and the params are
 * remapped in reference order so repeated $N stay correct.
 */
function translatePlaceholders(text, params = []) {
  const remapped = [];
  const sql = text.replace(/\$(\d+)/g, (match, n) => {
    remapped.push(params[Number(n) - 1]);
    return '?';
  });
  return { sql, params: remapped };
}

async function sqliteQuery(text, params = []) {
  const { sql, params: bound } = translatePlaceholders(text, params);
  const upper = text.trim().toUpperCase();
  const returnsRows =
    upper.startsWith('SELECT') || upper.startsWith('WITH') || /RETURNING/i.test(text);
  const stmt = sqliteDb.prepare(sql);
  if (returnsRows) {
    const rows = stmt.all(...bound);
    return { rows, rowCount: rows.length };
  }
  const result = stmt.run(...bound);
  return { rows: [], rowCount: result.changes };
}

async function pgQuery(text, params = []) {
  const result = await pool.query(text, params);
  return { rows: result.rows, rowCount: result.rowCount };
}

/**
 * Run a parameterized query. Returns { rows, rowCount }.
 * initDb() must have been called first (server.js does this at startup).
 */
async function query(text, params = []) {
  if (!initialized) ensureOpen();
  if (mode === 'pg') return pgQuery(text, params);
  return sqliteQuery(text, params);
}

/**
 * Run fn(q) inside a transaction; q has the same (text, params) signature
 * as query(). Commits on success, rolls back on error.
 */
async function transaction(fn) {
  if (!initialized) ensureOpen();
  if (mode === 'pg') {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const q = (text, params = []) => client.query(text, params);
      const result = await fn(q);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
  sqliteDb.exec('BEGIN');
  try {
    const result = await fn(query);
    sqliteDb.exec('COMMIT');
    return result;
  } catch (err) {
    sqliteDb.exec('ROLLBACK');
    throw err;
  }
}

async function close() {
  if (pool) {
    await pool.end();
    pool = null;
  }
  if (sqliteDb) {
    sqliteDb.close();
    sqliteDb = null;
  }
  initialized = false;
  mode = null;
}

/** 'pg' or 'sqlite' — which backend is in use. */
function dbDriver() {
  return resolveMode();
}

module.exports = { query, initDb, transaction, close, dbDriver };
