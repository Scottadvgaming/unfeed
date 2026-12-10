'use strict';

/**
 * Auth routes (API.md Section 4.1). Mounted at /api/auth.
 *
 * POST /signup, POST /login, POST /logout, GET /me.
 * First account ever created gets is_admin = 1.
 */

const express = require('express');
const crypto = require('crypto');
const db = require('../db');
const {
  hashPassword,
  verifyPassword,
  createSession,
  deleteSession,
  setSessionCookie,
  clearSessionCookie,
  authMiddleware,
  publicUser,
} = require('../auth');
const { ApiError, asyncHandler } = require('../utils');

const router = express.Router();

const USERNAME_RE = /^[a-zA-Z0-9_]{3,20}$/;

function validateCredentials(username, password) {
  if (typeof username !== 'string' || !USERNAME_RE.test(username)) {
    throw new ApiError(
      400,
      'validation',
      'Username must be 3-20 characters, letters, numbers and underscores only',
    );
  }
  if (typeof password !== 'string' || password.length < 8) {
    throw new ApiError(400, 'validation', 'Password must be at least 8 characters');
  }
}

router.post(
  '/signup',
  asyncHandler(async (req, res) => {
    const { username, password } = req.body || {};
    validateCredentials(username, password);

    const existing = await db.query('SELECT id FROM users WHERE username_lower = $1', [
      username.toLowerCase(),
    ]);
    if (existing.rows.length) {
      throw new ApiError(409, 'conflict', 'Username is already taken');
    }

    const count = await db.query('SELECT COUNT(*) AS n FROM users');
    const isAdmin = Number(count.rows[0].n) === 0 ? 1 : 0;

    const id = crypto.randomUUID();
    const now = Date.now();
    const passwordHash = await hashPassword(password);
    await db.query(
      'INSERT INTO users (id, username, username_lower, password_hash, display_name, created_at, is_admin) VALUES ($1, $2, $3, $4, $5, $6, $7)',
      [id, username, username.toLowerCase(), passwordHash, username, now, isAdmin],
    );

    const token = await createSession(id);
    setSessionCookie(res, token);
    const row = (await db.query('SELECT * FROM users WHERE id = $1', [id])).rows[0];
    res.status(201).json({ user: publicUser(row) });
  }),
);

router.post(
  '/login',
  asyncHandler(async (req, res) => {
    const { username, password } = req.body || {};
    // Same generic message for unknown user and wrong password.
    const bad = new ApiError(401, 'unauthorized', 'Invalid username or password');
    if (typeof username !== 'string' || typeof password !== 'string') throw bad;
    const r = await db.query('SELECT * FROM users WHERE username_lower = $1', [
      username.toLowerCase(),
    ]);
    const row = r.rows[0];
    const ok = row ? await verifyPassword(password, row.password_hash) : false;
    if (!ok) throw bad;
    const token = await createSession(row.id);
    setSessionCookie(res, token);
    res.json({ user: publicUser(row) });
  }),
);

router.post(
  '/logout',
  authMiddleware,
  asyncHandler(async (req, res) => {
    await deleteSession(req.sessionToken);
    clearSessionCookie(res);
    res.json({ ok: true });
  }),
);

router.get(
  '/me',
  authMiddleware,
  asyncHandler(async (req, res) => {
    res.json({ user: publicUser(req.user) });
  }),
);

module.exports = router;
