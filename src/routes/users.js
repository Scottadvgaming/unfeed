'use strict';

/**
 * User / profile routes (API.md Section 4.2).
 *
 * Mounted at BOTH /api/users and /api/channels (same router). Profile
 * routes are relative to / (e.g. /:username, /me) and the channel
 * moderator/ban routes live under /me/moderators and /me/bans, so when
 * mounted at /api/channels they become /api/channels/me/moderators etc.
 *
 * Avatar/banner uploads use multer (memory storage, image/*, <= 5 MB)
 * + storage.putObject.
 */

const express = require('express');
const crypto = require('crypto');
const { Readable } = require('node:stream');
const db = require('../db');
const { authMiddleware, optionalAuth, publicUser } = require('../auth');
const {
  ApiError,
  asyncHandler,
  parsePagination,
  pageResponse,
  sanitizeFilename,
  imageUpload,
  getStorage,
} = require('../utils');
const { listVideos } = require('./videos');

const router = express.Router();

const USERNAME_RE = /^[a-zA-Z0-9_]{3,20}$/;
const ACCENT_RE = /^#[0-9a-fA-F]{6}$/;

async function loadUserByUsernameOr404(username) {
  const r = await db.query('SELECT * FROM users WHERE username_lower = $1', [
    String(username).toLowerCase(),
  ]);
  if (!r.rows.length) throw new ApiError(404, 'not_found', 'User not found');
  return r.rows[0];
}

async function friendshipWith(meId, otherId) {
  const r = await db.query(
    'SELECT * FROM friendships WHERE (requester_id = $1 AND addressee_id = $2) OR (requester_id = $2 AND addressee_id = $1)',
    [meId, otherId],
  );
  return r.rows[0] || null;
}

// ---------------------------------------------------------------- edit own profile
router.patch(
  '/me',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const body = req.body || {};
    const sets = [];
    const params = [];

    if (body.username !== undefined) {
      if (typeof body.username !== 'string' || !USERNAME_RE.test(body.username)) {
        throw new ApiError(
          400,
          'validation',
          'Username must be 3-20 characters, letters, numbers and underscores only',
        );
      }
      const clash = await db.query(
        'SELECT id FROM users WHERE username_lower = $1 AND id != $2',
        [body.username.toLowerCase(), req.user.id],
      );
      if (clash.rows.length) {
        throw new ApiError(409, 'conflict', 'Username is already taken');
      }
      sets.push(`username = $${params.length + 1}`);
      params.push(body.username);
      sets.push(`username_lower = $${params.length + 1}`);
      params.push(body.username.toLowerCase());
    }
    if (body.displayName !== undefined) {
      if (
        typeof body.displayName !== 'string' ||
        !body.displayName.trim() ||
        body.displayName.length > 50
      ) {
        throw new ApiError(400, 'validation', 'displayName must be 1-50 characters');
      }
      sets.push(`display_name = $${params.length + 1}`);
      params.push(body.displayName.trim());
    }
    if (body.bio !== undefined) {
      if (typeof body.bio !== 'string' || body.bio.length > 500) {
        throw new ApiError(400, 'validation', 'bio must be a string of at most 500 characters');
      }
      sets.push(`bio = $${params.length + 1}`);
      params.push(body.bio);
    }
    if (body.location !== undefined) {
      if (typeof body.location !== 'string' || body.location.length > 100) {
        throw new ApiError(400, 'validation', 'location must be a string of at most 100 characters');
      }
      sets.push(`location = $${params.length + 1}`);
      params.push(body.location);
    }
    if (body.website !== undefined) {
      if (typeof body.website !== 'string' || body.website.length > 200) {
        throw new ApiError(400, 'validation', 'website must be a string of at most 200 characters');
      }
      sets.push(`website = $${params.length + 1}`);
      params.push(body.website);
    }
    if (body.accentColor !== undefined) {
      if (typeof body.accentColor !== 'string' || !ACCENT_RE.test(body.accentColor)) {
        throw new ApiError(400, 'validation', 'accentColor must be a #rrggbb hex color');
      }
      sets.push(`accent_color = $${params.length + 1}`);
      params.push(body.accentColor);
    }
    if (body.allowFriendRequests !== undefined) {
      if (typeof body.allowFriendRequests !== 'boolean') {
        throw new ApiError(400, 'validation', 'allowFriendRequests must be a boolean');
      }
      sets.push(`allow_friend_requests = $${params.length + 1}`);
      params.push(body.allowFriendRequests ? 1 : 0);
    }
    if (!sets.length) throw new ApiError(400, 'validation', 'Nothing to update');
    params.push(req.user.id);
    await db.query(`UPDATE users SET ${sets.join(', ')} WHERE id = $${params.length}`, params);
    const row = (await db.query('SELECT * FROM users WHERE id = $1', [req.user.id])).rows[0];
    res.json({ user: publicUser(row) });
  }),
);

// ---------------------------------------------------------------- avatar / banner
async function uploadProfileImage(req, res, kind) {
  // kind: 'avatar' | 'banner'
  if (!req.file) throw new ApiError(400, 'validation', 'No file uploaded');
  const storage = getStorage();
  const prefix = kind === 'avatar' ? 'avatars' : 'banners';
  const key = `${prefix}/${req.user.id}/${crypto.randomUUID()}-${sanitizeFilename(req.file.originalname)}`;
  await storage.putObject(key, Readable.from(req.file.buffer), req.file.mimetype, req.file.buffer.length);
  const keyColumn = kind === 'avatar' ? 'avatar_key' : 'banner_key';
  const oldKey = req.user[keyColumn];
  await db.query(`UPDATE users SET ${keyColumn} = $1 WHERE id = $2`, [key, req.user.id]);
  if (oldKey) {
    try {
      await storage.deleteObject(oldKey);
    } catch {
      // Best effort.
    }
  }
  const urlField = kind === 'avatar' ? 'avatarUrl' : 'bannerUrl';
  res.json({ [urlField]: storage.publicUrl(key) });
}

router.post(
  '/me/avatar',
  authMiddleware,
  imageUpload('file'),
  asyncHandler(async (req, res) => uploadProfileImage(req, res, 'avatar')),
);

router.post(
  '/me/banner',
  authMiddleware,
  imageUpload('file'),
  asyncHandler(async (req, res) => uploadProfileImage(req, res, 'banner')),
);

router.delete(
  '/me/avatar',
  authMiddleware,
  asyncHandler(async (req, res) => {
    if (req.user.avatar_key) {
      const storage = getStorage();
      try {
        await storage.deleteObject(req.user.avatar_key);
      } catch {
        // Best effort.
      }
      await db.query('UPDATE users SET avatar_key = NULL WHERE id = $1', [req.user.id]);
    }
    res.json({ avatarUrl: null });
  }),
);

router.delete(
  '/me/banner',
  authMiddleware,
  asyncHandler(async (req, res) => {
    if (req.user.banner_key) {
      const storage = getStorage();
      try {
        await storage.deleteObject(req.user.banner_key);
      } catch {
        // Best effort.
      }
      await db.query('UPDATE users SET banner_key = NULL WHERE id = $1', [req.user.id]);
    }
    res.json({ bannerUrl: null });
  }),
);

// ---------------------------------------------------------------- channel moderators
router.get(
  '/me/moderators',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const r = await db.query(
      'SELECT u.* FROM moderators m JOIN users u ON u.id = m.moderator_user_id WHERE m.channel_user_id = $1 ORDER BY m.created_at DESC',
      [req.user.id],
    );
    res.json({ moderators: r.rows.map((row) => publicUser(row)) });
  }),
);

router.post(
  '/me/moderators',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const { username } = req.body || {};
    if (typeof username !== 'string' || !username) {
      throw new ApiError(400, 'validation', 'username is required');
    }
    const target = await loadUserByUsernameOr404(username);
    if (target.id === req.user.id) {
      throw new ApiError(400, 'validation', 'You cannot add yourself as a moderator');
    }
    const existing = await db.query(
      'SELECT 1 FROM moderators WHERE channel_user_id = $1 AND moderator_user_id = $2',
      [req.user.id, target.id],
    );
    if (existing.rows.length) {
      throw new ApiError(409, 'conflict', 'User is already a moderator of your channel');
    }
    await db.query(
      'INSERT INTO moderators (channel_user_id, moderator_user_id, created_at) VALUES ($1, $2, $3)',
      [req.user.id, target.id, Date.now()],
    );
    res.status(201).json({ moderator: publicUser(target) });
  }),
);

router.delete(
  '/me/moderators/:userId',
  authMiddleware,
  asyncHandler(async (req, res) => {
    await db.query(
      'DELETE FROM moderators WHERE channel_user_id = $1 AND moderator_user_id = $2',
      [req.user.id, req.params.userId],
    );
    res.json({ ok: true });
  }),
);

// ---------------------------------------------------------------- channel bans
router.get(
  '/me/bans',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const r = await db.query(
      'SELECT u.* FROM channel_bans b JOIN users u ON u.id = b.banned_user_id WHERE b.channel_user_id = $1 ORDER BY b.created_at DESC',
      [req.user.id],
    );
    res.json({ bans: r.rows.map((row) => publicUser(row)) });
  }),
);

router.delete(
  '/me/bans/:userId',
  authMiddleware,
  asyncHandler(async (req, res) => {
    await db.query(
      'DELETE FROM channel_bans WHERE channel_user_id = $1 AND banned_user_id = $2',
      [req.user.id, req.params.userId],
    );
    res.json({ ok: true });
  }),
);

// ---------------------------------------------------------------- public profile
router.get(
  '/:username',
  optionalAuth,
  asyncHandler(async (req, res) => {
    const user = await loadUserByUsernameOr404(req.params.username);
    const [subs, vids, views, likes] = await Promise.all([
      db.query('SELECT COUNT(*) AS n FROM subscriptions WHERE channel_id = $1', [user.id]),
      db.query('SELECT COUNT(*) AS n FROM videos WHERE user_id = $1 AND deleted_at IS NULL', [user.id]),
      db.query(
        'SELECT COUNT(*) AS n FROM video_views vv JOIN videos v ON v.id = vv.video_id WHERE v.user_id = $1 AND v.deleted_at IS NULL',
        [user.id],
      ),
      db.query(
        'SELECT COUNT(*) AS n FROM reactions r JOIN videos v ON v.id = r.video_id WHERE v.user_id = $1 AND r.value = 1 AND v.deleted_at IS NULL',
        [user.id],
      ),
    ]);
    let isSubscribed = null;
    let isFriend = false;
    let friendRequestStatus = null;
    if (req.user) {
      const sub = await db.query(
        'SELECT 1 FROM subscriptions WHERE subscriber_id = $1 AND channel_id = $2',
        [req.user.id, user.id],
      );
      isSubscribed = sub.rows.length > 0;
      const fr = await friendshipWith(req.user.id, user.id);
      if (!fr) {
        friendRequestStatus = 'none';
      } else if (fr.status === 'accepted') {
        isFriend = true;
        friendRequestStatus = 'accepted';
      } else if (fr.status === 'pending') {
        friendRequestStatus = 'pending';
      } else {
        friendRequestStatus = 'none';
      }
    }
    res.json({
      user: publicUser(user),
      subscribersCount: Number(subs.rows[0].n),
      videosCount: Number(vids.rows[0].n),
      totalViews: Number(views.rows[0].n),
      totalLikes: Number(likes.rows[0].n),
      isSubscribed,
      isFriend,
      friendRequestStatus,
      allowFriendRequests: user.allow_friend_requests === 1,
    });
  }),
);

// ---------------------------------------------------------------- user's videos
router.get(
  '/:username/videos',
  optionalAuth,
  asyncHandler(async (req, res) => {
    const user = await loadUserByUsernameOr404(req.params.username);
    const { limit, cursor } = parsePagination(req);
    const { videos, nextCursor } = await listVideos(db.query.bind(db), {
      whereSql: 'v.deleted_at IS NULL AND v.user_id = $1',
      whereParams: [user.id],
      limit,
      cursorId: cursor,
      viewerId: req.user ? req.user.id : null,
    });
    res.json(pageResponse(videos, nextCursor));
  }),
);

module.exports = router;
