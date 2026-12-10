'use strict';

/**
 * Notification routes (API.md Section 4.6). Mounted at /api/notifications.
 *
 * GET / (list, newest first), POST /read-all.
 * Notifications are created server-side by the video/comment/subscription/
 * social/upload flows (see utils.createNotification); this router only
 * reads them.
 */

const express = require('express');
const db = require('../db');
const { authMiddleware, miniUser } = require('../auth');
const { asyncHandler, parsePagination, getStorage, SUPPORTER_ENABLED } = require('../utils');

const router = express.Router();

async function toNotificationJson(row) {
  return {
    id: row.id,
    type: row.type,
    actor: row.actor_id
      ? {
          id: row.actor_id,
          username: row.actor_username,
          displayName: row.actor_display_name,
          avatarUrl: row.actor_avatar_key
            ? getStorage().publicUrl(row.actor_avatar_key)
            : null,
          isSupporter:
            SUPPORTER_ENABLED &&
            row.actor_is_supporter === 1 &&
            row.actor_supporter_until != null &&
            row.actor_supporter_until > Date.now(),
        }
      : null,
    videoId: row.video_id || null,
    commentId: row.comment_id || null,
    message: row.message || '',
    read: row.read === 1,
    createdAt: row.created_at,
  };
}

router.get(
  '/',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const { limit, cursor } = parsePagination(req);
    const params = [req.user.id];
    let sql = `SELECT n.*, u.username AS actor_username, u.display_name AS actor_display_name,
      u.avatar_key AS actor_avatar_key, u.is_supporter AS actor_is_supporter,
      u.supporter_until AS actor_supporter_until
      FROM notifications n LEFT JOIN users u ON u.id = n.actor_id
      WHERE n.user_id = $1`;
    if (cursor) {
      const cur = await db.query('SELECT created_at FROM notifications WHERE id = $1', [cursor]);
      if (cur.rows.length) {
        sql += ` AND (n.created_at, n.id) < ($${params.length + 1}, $${params.length + 2})`;
        params.push(cur.rows[0].created_at, cursor);
      }
    }
    sql += ` ORDER BY n.created_at DESC, n.id DESC LIMIT $${params.length + 1}`;
    params.push(limit + 1);
    const r = await db.query(sql, params);
    const hasMore = r.rows.length > limit;
    const rows = hasMore ? r.rows.slice(0, limit) : r.rows;
    const unread = await db.query(
      'SELECT COUNT(*) AS n FROM notifications WHERE user_id = $1 AND read = 0',
      [req.user.id],
    );
    const notifications = [];
    for (const row of rows) notifications.push(await toNotificationJson(row));
    res.json({
      notifications,
      unreadCount: Number(unread.rows[0].n),
      nextCursor: hasMore ? rows[rows.length - 1].id : null,
    });
  }),
);

router.post(
  '/read-all',
  authMiddleware,
  asyncHandler(async (req, res) => {
    await db.query('UPDATE notifications SET read = 1 WHERE user_id = $1 AND read = 0', [
      req.user.id,
    ]);
    res.json({ unreadCount: 0 });
  }),
);

module.exports = router;
