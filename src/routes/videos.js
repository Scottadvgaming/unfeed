'use strict';

/**
 * Video routes (API.md Section 4.3). Mounted at /api/videos.
 *
 * NO upload endpoints here — those live in src/routes/uploads.js (STORAGE
 * agent). This file covers feed / watch / react / search / most-viewed /
 * related / edit / delete / thumbnail.
 *
 * The subscriptions feed (GET /api/feed/subscriptions) is exported as a
 * separate router `feedRouter` — the coordinator mounts it at /api, since
 * its path is not under /api/videos.
 *
 * Exported helpers used by other backend modules:
 * - toVideoJson(row, myReaction) — Section 2 video JSON shape.
 * - listVideos(q, opts) — paginated video list with author + counts.
 * - fetchVideoRow(q, videoId) — one non-deleted video row with author/counts.
 * - notifySubscribersOfUpload(dbOrQuery, video) — creates one `upload`
 *   notification per subscriber of the uploader. The uploads agent calls
 *   this when an upload completes (Section 4.8). `video` is
 *   { id, user_id, title }.
 */

const express = require('express');
const crypto = require('crypto');
const { Readable } = require('node:stream');
const db = require('../db');
const { authMiddleware, optionalAuth, effectiveSupporter } = require('../auth');
const {
  ApiError,
  asyncHandler,
  parsePagination,
  pageResponse,
  escapeLike,
  sanitizeFilename,
  imageUpload,
  getStorage,
  createNotification,
  asQuery,
} = require('../utils');

const router = express.Router();
const feedRouter = express.Router();

const VIDEO_SELECT = `SELECT v.*,
  u.id AS author_id, u.username AS author_username,
  u.display_name AS author_display_name, u.avatar_key AS author_avatar_key,
  u.is_supporter AS author_is_supporter, u.supporter_until AS author_supporter_until,
  (SELECT COUNT(*) FROM video_views vv WHERE vv.video_id = v.id) AS views,
  (SELECT COUNT(*) FROM reactions r WHERE r.video_id = v.id AND r.value = 1) AS likes,
  (SELECT COUNT(*) FROM reactions r WHERE r.video_id = v.id AND r.value = -1) AS dislikes,
  (SELECT COUNT(*) FROM comments c WHERE c.video_id = v.id AND c.deleted_at IS NULL) AS comments_count
  FROM videos v JOIN users u ON u.id = v.user_id`;

/** Section 2 video JSON shape. myReaction: 1 | -1 | 0, or null when logged out. */
function toVideoJson(row, myReaction) {
  const storage = getStorage();
  return {
    id: row.id,
    title: row.title,
    description: row.description || '',
    author: {
      id: row.author_id,
      username: row.author_username,
      displayName: row.author_display_name,
      avatarUrl: row.author_avatar_key ? storage.publicUrl(row.author_avatar_key) : null,
      isSupporter: effectiveSupporter({
        is_supporter: row.author_is_supporter,
        supporter_until: row.author_supporter_until,
      }),
    },
    thumbnailUrl: row.thumbnail_key ? storage.publicUrl(row.thumbnail_key) : null,
    videoUrl: storage.publicUrl(row.file_key),
    durationSeconds: row.duration_seconds != null ? Number(row.duration_seconds) : null,
    views: Number(row.views || 0),
    likes: Number(row.likes || 0),
    dislikes: Number(row.dislikes || 0),
    myReaction: myReaction === undefined ? null : myReaction,
    commentsCount: Number(row.comments_count || 0),
    commentsEnabled: row.comments_enabled === 1,
    createdAt: row.created_at,
  };
}

/** Shape raw VIDEO_SELECT rows, batching the viewer's reactions in one query. */
async function shapeVideoRows(q, rows, viewerId) {
  const reactions = {};
  if (viewerId && rows.length) {
    const placeholders = rows.map((_, i) => `$${i + 2}`).join(', ');
    const rr = await q(
      `SELECT video_id, value FROM reactions WHERE user_id = $1 AND video_id IN (${placeholders})`,
      [viewerId, ...rows.map((r) => r.id)],
    );
    for (const row of rr.rows) reactions[row.video_id] = row.value;
  }
  return rows.map((r) => toVideoJson(r, viewerId ? reactions[r.id] ?? 0 : null));
}

/**
 * Paginated video list, newest-first by default.
 * opts: { whereSql, whereParams, orderBy, limit, cursorId, viewerId }
 * whereSql must NOT include a leading WHERE; it is AND-ed after the base
 * conditions the caller supplies (callers include `v.deleted_at IS NULL`).
 * Returns { videos, nextCursor }.
 */
async function listVideos(q, { whereSql, whereParams = [], orderBy = 'v.created_at DESC, v.id DESC', limit = 20, cursorId = null, viewerId = null }) {
  const params = [...whereParams];
  let sql = `${VIDEO_SELECT} WHERE ${whereSql}`;
  if (cursorId) {
    const cur = await q('SELECT created_at FROM videos WHERE id = $1', [cursorId]);
    if (cur.rows.length) {
      sql += ` AND (v.created_at, v.id) < ($${params.length + 1}, $${params.length + 2})`;
      params.push(cur.rows[0].created_at, cursorId);
    }
  }
  sql += ` ORDER BY ${orderBy} LIMIT $${params.length + 1}`;
  params.push(limit + 1);
  const r = await q(sql, params);
  const hasMore = r.rows.length > limit;
  const rows = hasMore ? r.rows.slice(0, limit) : r.rows;
  const videos = await shapeVideoRows(q, rows, viewerId);
  return { videos, nextCursor: hasMore ? rows[rows.length - 1].id : null };
}

/** One non-deleted video row (with author + counts), or null. */
async function fetchVideoRow(q, videoId) {
  const r = await q(`${VIDEO_SELECT} WHERE v.id = $1 AND v.deleted_at IS NULL`, [videoId]);
  return r.rows[0] || null;
}

async function loadVideoOr404(videoId) {
  const row = await fetchVideoRow(db.query.bind(db), videoId);
  if (!row) throw new ApiError(404, 'not_found', 'Video not found');
  return row;
}

async function reactionCounts(videoId) {
  const r = await db.query(
    'SELECT (SELECT COUNT(*) FROM reactions WHERE video_id = $1 AND value = 1) AS likes, (SELECT COUNT(*) FROM reactions WHERE video_id = $1 AND value = -1) AS dislikes',
    [videoId],
  );
  return { likes: Number(r.rows[0].likes), dislikes: Number(r.rows[0].dislikes) };
}

/** Search matching: title/description containing ALL words (case-insensitive). */
function searchConditions(words, startIndex) {
  const conds = [];
  const params = [];
  words.forEach((w) => {
    const idx = startIndex + params.length;
    const esc = escapeLike(w);
    conds.push(
      `(lower(v.title) LIKE '%' || lower($${idx}) || '%' ESCAPE '\\' OR lower(v.description) LIKE '%' || lower($${idx}) || '%' ESCAPE '\\')`,
    );
    params.push(esc);
  });
  return { conds, params };
}

async function popularSearches() {
  const r = await db.query(
    'SELECT term FROM search_terms ORDER BY count DESC, term ASC LIMIT 8',
  );
  return r.rows.map((x) => x.term);
}

async function recordSearchTerm(term) {
  await db.query(
    'INSERT INTO search_terms (term, count) VALUES ($1, 1) ON CONFLICT (term) DO UPDATE SET count = search_terms.count + 1',
    [term],
  );
}

/**
 * Notify every subscriber of `video.user_id` about the new upload
 * (Section 4.6, type `upload`). Called by the uploads agent at complete
 * time. `dbOrQuery` is the db module or a query function (works inside a
 * transaction). Returns the number of notifications created.
 */
async function notifySubscribersOfUpload(dbOrQuery, video) {
  const q = asQuery(dbOrQuery);
  const subs = await q('SELECT subscriber_id FROM subscriptions WHERE channel_id = $1', [
    video.user_id,
  ]);
  if (!subs.rows.length) return 0;
  const owner = await q('SELECT display_name FROM users WHERE id = $1', [video.user_id]);
  const name = owner.rows[0] ? owner.rows[0].display_name : 'Someone';
  const message = `${name} uploaded ${video.title}`;
  for (const s of subs.rows) {
    await createNotification(q, {
      userId: s.subscriber_id,
      type: 'upload',
      actorId: video.user_id,
      videoId: video.id,
      message,
    });
  }
  return subs.rows.length;
}

// ---------------------------------------------------------------- home feed
router.get(
  '/',
  optionalAuth,
  asyncHandler(async (req, res) => {
    const { limit, cursor } = parsePagination(req);
    const { videos, nextCursor } = await listVideos(db.query.bind(db), {
      whereSql: 'v.deleted_at IS NULL',
      limit,
      cursorId: cursor,
      viewerId: req.user ? req.user.id : null,
    });
    res.json(pageResponse(videos, nextCursor));
  }),
);

// ---------------------------------------------------------------- search
router.get(
  '/search',
  optionalAuth,
  asyncHandler(async (req, res) => {
    const qRaw = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const { limit } = parsePagination(req);
    if (!qRaw) return res.json({ videos: [], popularSearches: await popularSearches() });
    if (qRaw.length >= 2) await recordSearchTerm(qRaw.toLowerCase());
    const popular = await popularSearches();
    const words = qRaw.split(/\s+/).filter(Boolean);
    const { conds, params } = searchConditions(words, 1);
    const { videos } = await listVideos(db.query.bind(db), {
      whereSql: `v.deleted_at IS NULL AND ${conds.join(' AND ')}`,
      whereParams: params,
      limit,
      viewerId: req.user ? req.user.id : null,
    });
    res.json({ videos, popularSearches: popular });
  }),
);

// ---------------------------------------------------------------- most viewed
// Cursor is a base64url JSON {"o": offset}: ordering by computed view counts
// has no stable (created_at, id) cursor, so an opaque offset is used instead.
router.get(
  '/most-viewed',
  optionalAuth,
  asyncHandler(async (req, res) => {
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
    const r = await db.query(
      `${VIDEO_SELECT} WHERE v.deleted_at IS NULL ORDER BY views DESC, v.created_at DESC, v.id DESC LIMIT $1 OFFSET $2`,
      [limit + 1, offset],
    );
    const hasMore = r.rows.length > limit;
    const rows = hasMore ? r.rows.slice(0, limit) : r.rows;
    const videos = await shapeVideoRows(
      db.query.bind(db),
      rows,
      req.user ? req.user.id : null,
    );
    const nextCursor = hasMore
      ? Buffer.from(JSON.stringify({ o: offset + limit })).toString('base64url')
      : null;
    res.json(pageResponse(videos, nextCursor));
  }),
);

// ---------------------------------------------------------------- related
router.get(
  '/related',
  optionalAuth,
  asyncHandler(async (req, res) => {
    const qRaw = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const { limit } = parsePagination(req);
    if (!qRaw) return res.json({ videos: [] });
    const words = qRaw.split(/\s+/).filter(Boolean);
    const { conds, params } = searchConditions(words, 1);
    const { videos } = await listVideos(db.query.bind(db), {
      whereSql: `v.deleted_at IS NULL AND ${conds.join(' AND ')}`,
      whereParams: params,
      orderBy: 'views DESC, v.created_at DESC, v.id DESC',
      limit,
      viewerId: req.user ? req.user.id : null,
    });
    res.json({ videos });
  }),
);

// ---------------------------------------------------------------- one video
router.get(
  '/:id',
  optionalAuth,
  asyncHandler(async (req, res) => {
    const row = await loadVideoOr404(req.params.id);
    const [video] = await shapeVideoRows(
      db.query.bind(db),
      [row],
      req.user ? req.user.id : null,
    );
    res.json(video);
  }),
);

// ---------------------------------------------------------------- view
router.post(
  '/:id/view',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const row = await loadVideoOr404(req.params.id);
    await db.query(
      'INSERT INTO video_views (video_id, user_id, created_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
      [row.id, req.user.id, Date.now()],
    );
    const r = await db.query('SELECT COUNT(*) AS n FROM video_views WHERE video_id = $1', [
      row.id,
    ]);
    res.json({ views: Number(r.rows[0].n) });
  }),
);

// ---------------------------------------------------------------- react
router.post(
  '/:id/react',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const row = await loadVideoOr404(req.params.id);
    const value = req.body ? req.body.value : undefined;
    if (value !== 1 && value !== -1 && value !== 0) {
      throw new ApiError(400, 'validation', 'value must be 1, -1 or 0');
    }
    if (value === 0) {
      await db.query('DELETE FROM reactions WHERE video_id = $1 AND user_id = $2', [
        row.id,
        req.user.id,
      ]);
    } else {
      await db.query(
        'INSERT INTO reactions (video_id, user_id, value, created_at) VALUES ($1, $2, $3, $4) ON CONFLICT (video_id, user_id) DO UPDATE SET value = excluded.value, created_at = excluded.created_at',
        [row.id, req.user.id, value, Date.now()],
      );
    }
    const counts = await reactionCounts(row.id);
    res.json({ likes: counts.likes, dislikes: counts.dislikes, myReaction: value });
  }),
);

// ---------------------------------------------------------------- edit
router.patch(
  '/:id',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const row = await loadVideoOr404(req.params.id);
    if (row.user_id !== req.user.id) {
      throw new ApiError(403, 'forbidden', 'Only the video owner can edit it');
    }
    const body = req.body || {};
    const sets = [];
    const params = [];
    if (body.title !== undefined) {
      if (typeof body.title !== 'string' || !body.title.trim() || body.title.length > 500) {
        throw new ApiError(400, 'validation', 'title must be a non-empty string');
      }
      sets.push(`title = $${params.length + 1}`);
      params.push(body.title.trim());
    }
    if (body.description !== undefined) {
      if (typeof body.description !== 'string' || body.description.length > 5000) {
        throw new ApiError(400, 'validation', 'description must be a string');
      }
      sets.push(`description = $${params.length + 1}`);
      params.push(body.description);
    }
    if (body.commentsEnabled !== undefined) {
      if (typeof body.commentsEnabled !== 'boolean') {
        throw new ApiError(400, 'validation', 'commentsEnabled must be a boolean');
      }
      sets.push(`comments_enabled = $${params.length + 1}`);
      params.push(body.commentsEnabled ? 1 : 0);
    }
    if (!sets.length) throw new ApiError(400, 'validation', 'Nothing to update');
    params.push(row.id);
    await db.query(`UPDATE videos SET ${sets.join(', ')} WHERE id = $${params.length}`, params);
    const updated = await fetchVideoRow(db.query.bind(db), row.id);
    const [video] = await shapeVideoRows(db.query.bind(db), [updated], req.user.id);
    res.json({ video });
  }),
);

// ---------------------------------------------------------------- delete
router.delete(
  '/:id',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const row = await loadVideoOr404(req.params.id);
    if (row.user_id !== req.user.id) {
      throw new ApiError(403, 'forbidden', 'Only the video owner can delete it');
    }
    const now = Date.now();
    await db.query('UPDATE videos SET deleted_at = $1 WHERE id = $2', [now, row.id]);
    await db.query('DELETE FROM comments WHERE video_id = $1', [row.id]);
    const storage = getStorage();
    try {
      await storage.deleteObject(row.file_key);
    } catch {
      // Best effort: the row is already soft-deleted.
    }
    if (row.thumbnail_key) {
      try {
        await storage.deleteObject(row.thumbnail_key);
      } catch {
        // Best effort.
      }
    }
    res.json({ ok: true });
  }),
);

// ---------------------------------------------------------------- thumbnail
router.post(
  '/:id/thumbnail',
  authMiddleware,
  imageUpload('file'),
  asyncHandler(async (req, res) => {
    const row = await loadVideoOr404(req.params.id);
    if (row.user_id !== req.user.id) {
      throw new ApiError(403, 'forbidden', 'Only the video owner can set the thumbnail');
    }
    if (!req.file) throw new ApiError(400, 'validation', 'No file uploaded');
    const storage = getStorage();
    const key = `thumbnails/${row.id}/${crypto.randomUUID()}-${sanitizeFilename(req.file.originalname)}`;
    await storage.putObject(key, Readable.from(req.file.buffer), req.file.mimetype, req.file.buffer.length);
    await db.query('UPDATE videos SET thumbnail_key = $1 WHERE id = $2', [key, row.id]);
    if (row.thumbnail_key) {
      try {
        await storage.deleteObject(row.thumbnail_key);
      } catch {
        // Best effort.
      }
    }
    res.json({ thumbnailUrl: storage.publicUrl(key) });
  }),
);

router.delete(
  '/:id/thumbnail',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const row = await loadVideoOr404(req.params.id);
    if (row.user_id !== req.user.id) {
      throw new ApiError(403, 'forbidden', 'Only the video owner can remove the thumbnail');
    }
    if (row.thumbnail_key) {
      const storage = getStorage();
      try {
        await storage.deleteObject(row.thumbnail_key);
      } catch {
        // Best effort.
      }
      await db.query('UPDATE videos SET thumbnail_key = NULL WHERE id = $1', [row.id]);
    }
    res.json({ thumbnailUrl: null });
  }),
);

// ---------------------------------------------------------------- subscriptions feed
// Mounted separately at /api (see header note).
feedRouter.get(
  '/feed/subscriptions',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const { limit, cursor } = parsePagination(req);
    const { videos, nextCursor } = await listVideos(db.query.bind(db), {
      whereSql: 'v.deleted_at IS NULL AND v.user_id IN (SELECT channel_id FROM subscriptions WHERE subscriber_id = $1)',
      whereParams: [req.user.id],
      limit,
      cursorId: cursor,
      viewerId: req.user.id,
    });
    res.json(pageResponse(videos, nextCursor));
  }),
);

module.exports = router;
module.exports.feedRouter = feedRouter;
module.exports.toVideoJson = toVideoJson;
module.exports.listVideos = listVideos;
module.exports.fetchVideoRow = fetchVideoRow;
module.exports.notifySubscribersOfUpload = notifySubscribersOfUpload;
module.exports.shapeVideoRows = shapeVideoRows;
module.exports.VIDEO_SELECT = VIDEO_SELECT;
