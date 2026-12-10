'use strict';

/**
 * Auth for Unfeed (API.md Section 2).
 *
 * - bcryptjs passwords, cost 12.
 * - Sessions: token = crypto.randomBytes(32) hex; only the SHA-256 hex of
 *   the token is stored (sessions.id). 30-day expiry.
 * - Session transport: httpOnly cookie `unfeed_session` (SameSite=Lax,
 *   Secure only in production, Path=/, Max-Age 30 days) or
 *   `Authorization: Bearer <token>`.
 * - publicUser(row) / miniUser(row) produce the Section 2 JSON shapes.
 *   isSupporter is the EFFECTIVE supporter state, computed on read.
 */

const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const db = require('./db');
const { ApiError, asyncHandler, getStorage, SESSION_TTL_MS, SUPPORTER_ENABLED } = require('./utils');

async function hashPassword(password) {
  return bcrypt.hash(password, 12);
}

async function verifyPassword(password, passwordHash) {
  if (!passwordHash) return false;
  return bcrypt.compare(password, passwordHash);
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

/** Create a session row and return the raw token (never stored). */
async function createSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  await db.query(
    'INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES ($1, $2, $3, $4)',
    [hashToken(token), userId, now + SESSION_TTL_MS, now],
  );
  return token;
}

/** Delete a session row by raw token. */
async function deleteSession(token) {
  if (!token) return;
  await db.query('DELETE FROM sessions WHERE id = $1', [hashToken(token)]);
}

/** Verify a raw token; returns the full user row or null. */
async function verifySession(token) {
  if (!token) return null;
  const s = await db.query(
    'SELECT * FROM sessions WHERE id = $1 AND expires_at > $2',
    [hashToken(token), Date.now()],
  );
  if (!s.rows.length) return null;
  const u = await db.query('SELECT * FROM users WHERE id = $1', [s.rows[0].user_id]);
  return u.rows[0] || null;
}

function getTokenFromRequest(req) {
  if (req.cookies && req.cookies.unfeed_session) return req.cookies.unfeed_session;
  const h = req.headers && req.headers.authorization;
  if (typeof h === 'string' && h.startsWith('Bearer ')) return h.slice('Bearer '.length);
  return null;
}

function setSessionCookie(res, token) {
  res.cookie('unfeed_session', token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: SESSION_TTL_MS,
  });
}

function clearSessionCookie(res) {
  res.clearCookie('unfeed_session', { path: '/' });
}

/**
 * Effective supporter: is_supporter = 1 AND supporter_until is set and in
 * the future. Computed on read (API.md Section 3). Returns false for
 * everyone while the Supporter tier is disabled (SUPPORTER_ENABLED=false
 * in src/utils.js) — the badge and the 10 GiB cap then never apply, even
 * to rows that still have is_supporter = 1 stored.
 */
function effectiveSupporter(row) {
  if (!SUPPORTER_ENABLED) return false;
  if (!row) return false;
  return row.is_supporter === 1 && row.supporter_until != null && row.supporter_until > Date.now();
}

/** Full Section 2 user JSON shape. Never includes password_hash. */
function publicUser(row) {
  if (!row) return null;
  const storage = getStorage();
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    bio: row.bio || '',
    location: row.location || '',
    website: row.website || '',
    accentColor: row.accent_color || '#c6f135',
    avatarUrl: row.avatar_key ? storage.publicUrl(row.avatar_key) : null,
    bannerUrl: row.banner_key ? storage.publicUrl(row.banner_key) : null,
    isSupporter: effectiveSupporter(row),
    supporterUntil: row.supporter_until || null,
    isAdmin: row.is_admin === 1,
    allowFriendRequests: row.allow_friend_requests === 1,
    createdAt: row.created_at,
  };
}

/** Mini user shape used for authors, actors, friends, etc. */
function miniUser(row) {
  if (!row) return null;
  const storage = getStorage();
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    avatarUrl: row.avatar_key ? storage.publicUrl(row.avatar_key) : null,
    isSupporter: effectiveSupporter(row),
  };
}

/** Require a valid session; attaches req.user (full user row) and req.sessionToken. */
const authMiddleware = asyncHandler(async (req, res, next) => {
  const token = getTokenFromRequest(req);
  if (!token) throw new ApiError(401, 'unauthorized', 'Authentication required');
  const user = await verifySession(token);
  if (!user) throw new ApiError(401, 'unauthorized', 'Invalid or expired session');
  req.user = user;
  req.sessionToken = token;
  return next();
});

/**
 * Optional auth: attaches req.user when a valid session is present,
 * otherwise continues unauthenticated (req.user stays undefined).
 */
const optionalAuth = asyncHandler(async (req, res, next) => {
  const token = getTokenFromRequest(req);
  if (token) {
    const user = await verifySession(token);
    if (user) {
      req.user = user;
      req.sessionToken = token;
    }
  }
  return next();
});

/** Require req.user to be an admin (run after authMiddleware). */
const adminMiddleware = asyncHandler(async (req, res, next) => {
  if (!req.user) throw new ApiError(401, 'unauthorized', 'Authentication required');
  if (req.user.is_admin !== 1) throw new ApiError(403, 'forbidden', 'Admin access required');
  return next();
});

module.exports = {
  hashPassword,
  verifyPassword,
  hashToken,
  createSession,
  deleteSession,
  verifySession,
  getTokenFromRequest,
  setSessionCookie,
  clearSessionCookie,
  effectiveSupporter,
  publicUser,
  miniUser,
  authMiddleware,
  optionalAuth,
  adminMiddleware,
};
