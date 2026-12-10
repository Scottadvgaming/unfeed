'use strict';

/**
 * Comment routes (API.md Section 4.4). Mounted at /api.
 *
 * GET /videos/:id/comments, POST /videos/:id/comments,
 * DELETE /comments/:id, POST /comments/:id/pin, /hide, /ban,
 * /make-moderator, /report.
 *
 * Visibility: regular viewers see only hidden = 0 comments whose author is
 * not banned on the channel; the video owner and channel moderators see
 * ALL non-deleted comments. Banning hides an author's past comments via
 * this listing rule (their `hidden` flags are NOT flipped).
 *
 * Pagination note: the list is ordered pinned DESC, created_at DESC, id
 * DESC, so an id cursor is not stable across the pinned boundary. The
 * cursor here is an opaque base64url JSON {"o": offset} (documented
 * deviation from the plain id cursor used elsewhere).
 */

const express = require('express');
const crypto = require('crypto');
const db = require('../db');
const { authMiddleware, optionalAuth, miniUser } = require('../auth');
const {
  ApiError,
  asyncHandler,
  parsePagination,
  pageResponse,
  createNotification,
  getStorage,
  SUPPORTER_ENABLED,
} = require('../utils');
const { createReport, toReportJson } = require('./reports');

const router = express.Router();

async function loadVideoOr404(videoId) {
  const r = await db.query('SELECT * FROM videos WHERE id = $1 AND deleted_at IS NULL', [videoId]);
  if (!r.rows.length) throw new ApiError(404, 'not_found', 'Video not found');
  return r.rows[0];
}

async function loadCommentOr404(commentId) {
  const r = await db.query('SELECT * FROM comments WHERE id = $1 AND deleted_at IS NULL', [commentId]);
  if (!r.rows.length) throw new ApiError(404, 'not_found', 'Comment not found');
  return r.rows[0];
}

async function isChannelModerator(channelUserId, userId) {
  if (!userId) return false;
  const r = await db.query(
    'SELECT 1 FROM moderators WHERE channel_user_id = $1 AND moderator_user_id = $2',
    [channelUserId, userId],
  );
  return r.rows.length > 0;
}

/** True when the viewer owns the channel or moderates it. */
async function canModerateVideo(video, viewer) {
  if (!viewer) return false;
  if (video.user_id === viewer.id) return true;
  return isChannelModerator(video.user_id, viewer.id);
}

function toCommentJson(row, viewer, canModerate) {
  return {
    id: row.id,
    videoId: row.video_id,
    author: {
      id: row.author_id,
      username: row.author_username,
      displayName: row.author_display_name,
      avatarUrl: row.author_avatar_key
        ? getStorage().publicUrl(row.author_avatar_key)
        : null,
      isSupporter:
        SUPPORTER_ENABLED &&
        row.author_is_supporter === 1 &&
        row.author_supporter_until != null &&
        row.author_supporter_until > Date.now(),
    },
    body: row.body,
    pinned: row.pinned === 1,
    hidden: row.hidden === 1,
    createdAt: row.created_at,
    canModerate: !!canModerate,
    isOwn: !!viewer && row.user_id === viewer.id,
  };
}

async function loadCommentRow(commentId) {
  const r = await db.query(
    `SELECT c.*, u.id AS author_id, u.username AS author_username,
      u.display_name AS author_display_name, u.avatar_key AS author_avatar_key,
      u.is_supporter AS author_is_supporter, u.supporter_until AS author_supporter_until
      FROM comments c JOIN users u ON u.id = c.user_id
      WHERE c.id = $1 AND c.deleted_at IS NULL`,
    [commentId],
  );
  return r.rows[0] || null;
}

// ---------------------------------------------------------------- list comments
router.get(
  '/videos/:id/comments',
  optionalAuth,
  asyncHandler(async (req, res) => {
    const video = await loadVideoOr404(req.params.id);
    const viewer = req.user || null;
    const privileged = await canModerateVideo(video, viewer);
    const { limit, cursor } = parsePagination(req);
    let offset = 0;
    if (cursor) {
      try {
        offset = Number(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')).o) || 0;
      } catch {
        offset = 0;
      }
      if (offset < 0) offset = 0;
    }
    const params = [video.id];
    let sql = `SELECT c.*, u.id AS author_id, u.username AS author_username,
      u.display_name AS author_display_name, u.avatar_key AS author_avatar_key,
      u.is_supporter AS author_is_supporter, u.supporter_until AS author_supporter_until
      FROM comments c JOIN users u ON u.id = c.user_id
      WHERE c.video_id = $1 AND c.deleted_at IS NULL`;
    if (!privileged) {
      sql += ` AND c.hidden = 0 AND c.user_id NOT IN (SELECT banned_user_id FROM channel_bans WHERE channel_user_id = $${params.length + 1})`;
      params.push(video.user_id);
    }
    sql += ` ORDER BY c.pinned DESC, c.created_at DESC, c.id DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
    params.push(limit + 1, offset);
    const r = await db.query(sql, params);
    const hasMore = r.rows.length > limit;
    const rows = hasMore ? r.rows.slice(0, limit) : r.rows;
    const nextCursor = hasMore
      ? Buffer.from(JSON.stringify({ o: offset + limit })).toString('base64url')
      : null;
    res.json(
      pageResponse(
        rows.map((row) => toCommentJson(row, viewer, privileged)),
        nextCursor,
      ),
    );
  }),
);

// ---------------------------------------------------------------- post a comment
router.post(
  '/videos/:id/comments',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const video = await loadVideoOr404(req.params.id);
    const body = req.body ? req.body.body : undefined;
    if (typeof body !== 'string' || body.trim().length < 1 || body.length > 1000) {
      throw new ApiError(400, 'validation', 'body must be 1-1000 characters');
    }
    if (video.comments_enabled !== 1) {
      throw new ApiError(403, 'forbidden', 'Comments are disabled on this video');
    }
    const banned = await db.query(
      'SELECT 1 FROM channel_bans WHERE channel_user_id = $1 AND banned_user_id = $2',
      [video.user_id, req.user.id],
    );
    if (banned.rows.length) {
      throw new ApiError(403, 'forbidden', 'You are banned from commenting on this channel');
    }
    const id = crypto.randomUUID();
    const now = Date.now();
    await db.transaction(async (q) => {
      await q(
        'INSERT INTO comments (id, video_id, user_id, body, created_at) VALUES ($1, $2, $3, $4, $5)',
        [id, video.id, req.user.id, body, now],
      );
      if (video.user_id !== req.user.id) {
        await createNotification(q, {
          userId: video.user_id,
          type: 'comment',
          actorId: req.user.id,
          videoId: video.id,
          commentId: id,
          message: `${req.user.display_name} commented on ${video.title}`,
        });
      }
    });
    const row = await loadCommentRow(id);
    const privileged = await canModerateVideo(video, req.user);
    res.status(201).json({ comment: toCommentJson(row, req.user, privileged) });
  }),
);

// ---------------------------------------------------------------- delete a comment
router.delete(
  '/comments/:id',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const comment = await loadCommentOr404(req.params.id);
    const video = (
      await db.query('SELECT * FROM videos WHERE id = $1', [comment.video_id])
    ).rows[0];
    const allowed =
      comment.user_id === req.user.id ||
      (video && video.user_id === req.user.id) ||
      (video && (await isChannelModerator(video.user_id, req.user.id)));
    if (!allowed) {
      throw new ApiError(403, 'forbidden', 'You cannot delete this comment');
    }
    await db.query('UPDATE comments SET deleted_at = $1 WHERE id = $2', [Date.now(), comment.id]);
    res.json({ ok: true });
  }),
);

// ---------------------------------------------------------------- pin / hide
async function setCommentFlag(req, res, field) {
  const comment = await loadCommentOr404(req.params.id);
  const video = (
    await db.query('SELECT * FROM videos WHERE id = $1', [comment.video_id])
  ).rows[0];
  if (!video) throw new ApiError(404, 'not_found', 'Video not found');
  const privileged = await canModerateVideo(video, req.user);
  if (!privileged) {
    throw new ApiError(403, 'forbidden', 'Only the channel owner or a moderator can do this');
  }
  const value = req.body ? req.body[field] : undefined;
  if (typeof value !== 'boolean') {
    throw new ApiError(400, 'validation', `${field} must be a boolean`);
  }
  await db.query(`UPDATE comments SET ${field} = $1 WHERE id = $2`, [value ? 1 : 0, comment.id]);
  const row = await loadCommentRow(comment.id);
  res.json({ comment: toCommentJson(row, req.user, true) });
}

router.post(
  '/comments/:id/pin',
  authMiddleware,
  asyncHandler(async (req, res) => setCommentFlag(req, res, 'pinned')),
);

router.post(
  '/comments/:id/hide',
  authMiddleware,
  asyncHandler(async (req, res) => setCommentFlag(req, res, 'hidden')),
);

// ---------------------------------------------------------------- ban the comment author
router.post(
  '/comments/:id/ban',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const comment = await loadCommentOr404(req.params.id);
    const video = (
      await db.query('SELECT * FROM videos WHERE id = $1', [comment.video_id])
    ).rows[0];
    if (!video) throw new ApiError(404, 'not_found', 'Video not found');
    const privileged = await canModerateVideo(video, req.user);
    if (!privileged) {
      throw new ApiError(403, 'forbidden', 'Only the channel owner or a moderator can do this');
    }
    if (comment.user_id === video.user_id) {
      throw new ApiError(400, 'validation', 'You cannot ban the channel owner');
    }
    if (comment.user_id === req.user.id) {
      throw new ApiError(400, 'validation', 'You cannot ban yourself');
    }
    await db.query(
      'INSERT INTO channel_bans (channel_user_id, banned_user_id, created_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
      [video.user_id, comment.user_id, Date.now()],
    );
    res.json({ ok: true });
  }),
);

// ---------------------------------------------------------------- make the author a moderator
router.post(
  '/comments/:id/make-moderator',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const comment = await loadCommentOr404(req.params.id);
    const video = (
      await db.query('SELECT * FROM videos WHERE id = $1', [comment.video_id])
    ).rows[0];
    if (!video) throw new ApiError(404, 'not_found', 'Video not found');
    if (video.user_id !== req.user.id) {
      throw new ApiError(403, 'forbidden', 'Only the channel owner can add moderators');
    }
    if (comment.user_id === video.user_id) {
      throw new ApiError(400, 'validation', 'The channel owner is already in charge');
    }
    await db.query(
      'INSERT INTO moderators (channel_user_id, moderator_user_id, created_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
      [video.user_id, comment.user_id, Date.now()],
    );
    res.json({ ok: true });
  }),
);

// ---------------------------------------------------------------- report a comment
router.post(
  '/comments/:id/report',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const comment = await loadCommentOr404(req.params.id);
    const reason = req.body ? req.body.reason : undefined;
    const details = req.body && req.body.details !== undefined ? req.body.details : '';
    if (typeof reason !== 'string' || !reason.trim()) {
      throw new ApiError(400, 'validation', 'reason is required');
    }
    if (typeof details !== 'string') {
      throw new ApiError(400, 'validation', 'details must be a string');
    }
    const author = (await db.query('SELECT * FROM users WHERE id = $1', [comment.user_id])).rows[0];
    const video = (
      await db.query('SELECT * FROM videos WHERE id = $1', [comment.video_id])
    ).rows[0];
    const id = await createReport(db, {
      reporterId: req.user.id,
      targetType: 'comment',
      targetId: comment.id,
      reason: reason.trim(),
      details,
      snapshot: {
        body: comment.body,
        authorUsername: author ? author.username : null,
        videoId: comment.video_id,
        videoTitle: video ? video.title : null,
      },
    });
    const row = (await db.query('SELECT * FROM reports WHERE id = $1', [id])).rows[0];
    res.status(201).json({ report: await toReportJson(db, row) });
  }),
);

module.exports = router;
