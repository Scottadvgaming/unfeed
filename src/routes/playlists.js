'use strict';

/**
 * Playlist routes (API.md Section 4.11). Mounted at /api/playlists.
 *
 * Any logged-in user can create playlists containing ANY user's videos.
 * Public playlists are readable by everyone; private ones only by their
 * owner (a private playlist reads as 404 to anyone else). All mutations
 * are owner-only. Soft-deleted videos are filtered out of counts, items
 * and thumbnails, and pruned from playlist_items on reorder.
 */

const express = require('express');
const crypto = require('crypto');
const db = require('../db');
const { authMiddleware, optionalAuth, effectiveSupporter } = require('../auth');
const { ApiError, asyncHandler, getStorage } = require('../utils');
const { VIDEO_SELECT, shapeVideoRows } = require('./videos');

const router = express.Router();

const MAX_TITLE = 100;
const MAX_DESCRIPTION = 1000;
const MAX_PLAYLISTS_PER_USER = 200;
const MAX_ITEMS_PER_PLAYLIST = 1000;

// Summary row: playlist + owner mini fields + live video count + first
// thumbnail (first non-deleted item in playlist order).
const PLAYLIST_SELECT = `SELECT p.*,
  u.id AS owner_user_id, u.username AS owner_username,
  u.display_name AS owner_display_name, u.avatar_key AS owner_avatar_key,
  u.is_supporter AS owner_is_supporter, u.supporter_until AS owner_supporter_until,
  (SELECT COUNT(*) FROM playlist_items pi JOIN videos v ON v.id = pi.video_id
     WHERE pi.playlist_id = p.id AND v.deleted_at IS NULL) AS video_count,
  (SELECT v.thumbnail_key FROM playlist_items pi JOIN videos v ON v.id = pi.video_id
     WHERE pi.playlist_id = p.id AND v.deleted_at IS NULL
     ORDER BY pi.position ASC, pi.added_at ASC LIMIT 1) AS first_thumbnail_key
  FROM playlists p JOIN users u ON u.id = p.owner_id`;

function toPlaylistJson(row, viewerId) {
  const storage = getStorage();
  const json = {
    id: row.id,
    title: row.title,
    description: row.description || '',
    visibility: row.visibility,
    owner: {
      id: row.owner_user_id,
      username: row.owner_username,
      displayName: row.owner_display_name,
      avatarUrl: row.owner_avatar_key ? storage.publicUrl(row.owner_avatar_key) : null,
      isSupporter: effectiveSupporter({
        is_supporter: row.owner_is_supporter,
        supporter_until: row.owner_supporter_until,
      }),
    },
    videoCount: Number(row.video_count || 0),
    thumbnailUrl: row.first_thumbnail_key ? storage.publicUrl(row.first_thumbnail_key) : null,
    isOwner: !!(viewerId && viewerId === row.owner_id),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  if (row.contains_video !== undefined && row.contains_video !== null) {
    json.containsVideo = Number(row.contains_video) === 1;
  }
  return json;
}

function validateTitle(title) {
  if (typeof title !== 'string' || !title.trim() || title.trim().length > MAX_TITLE) {
    throw new ApiError(400, 'validation', `title must be 1-${MAX_TITLE} characters`);
  }
  return title.trim();
}

function validateDescription(description) {
  if (typeof description !== 'string' || description.length > MAX_DESCRIPTION) {
    throw new ApiError(400, 'validation', `description must be a string of at most ${MAX_DESCRIPTION} characters`);
  }
  return description;
}

function validateVisibility(visibility) {
  if (visibility !== 'public' && visibility !== 'private') {
    throw new ApiError(400, 'validation', "visibility must be 'public' or 'private'");
  }
  return visibility;
}

async function loadPlaylistRow(id) {
  const r = await db.query(`${PLAYLIST_SELECT} WHERE p.id = $1`, [id]);
  return r.rows[0] || null;
}

async function loadPlaylistOr404(id) {
  const row = await loadPlaylistRow(id);
  if (!row) throw new ApiError(404, 'not_found', 'Playlist not found');
  return row;
}

/** Load a playlist the requester may mutate (owner only). */
async function loadOwnedPlaylist(req) {
  const row = await loadPlaylistOr404(req.params.id);
  if (row.owner_id !== req.user.id) {
    throw new ApiError(403, 'forbidden', 'Only the playlist owner can do that');
  }
  return row;
}

async function touchPlaylist(q, id) {
  await q('UPDATE playlists SET updated_at = $1 WHERE id = $2', [Date.now(), id]);
}

// ---------------------------------------------------------------- create
router.post(
  '/',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const body = req.body || {};
    const title = validateTitle(body.title);
    const description = body.description === undefined ? '' : validateDescription(body.description);
    const visibility = body.visibility === undefined ? 'public' : validateVisibility(body.visibility);

    const count = await db.query('SELECT COUNT(*) AS n FROM playlists WHERE owner_id = $1', [
      req.user.id,
    ]);
    if (Number(count.rows[0].n) >= MAX_PLAYLISTS_PER_USER) {
      throw new ApiError(400, 'validation', `You can have at most ${MAX_PLAYLISTS_PER_USER} playlists`);
    }

    const id = crypto.randomUUID();
    const now = Date.now();
    await db.query(
      'INSERT INTO playlists (id, owner_id, title, description, visibility, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
      [id, req.user.id, title, description, visibility, now, now],
    );
    const row = await loadPlaylistRow(id);
    res.status(201).json({ playlist: toPlaylistJson(row, req.user.id) });
  }),
);

// ---------------------------------------------------------------- mine
// Optional ?videoId= adds containsVideo to each summary (save-picker).
router.get(
  '/mine',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const videoId = typeof req.query.videoId === 'string' && req.query.videoId ? req.query.videoId : null;
    let sql = PLAYLIST_SELECT;
    const params = [req.user.id];
    if (videoId) {
      // Splice the contains flag in before the FROM clause.
      sql = sql.replace(
        'FROM playlists p',
        ', (SELECT COUNT(*) FROM playlist_items pi2 WHERE pi2.playlist_id = p.id AND pi2.video_id = $2) AS contains_video FROM playlists p',
      );
      params.push(videoId);
    }
    sql += ' WHERE p.owner_id = $1 ORDER BY p.updated_at DESC, p.id DESC';
    const r = await db.query(sql, params);
    res.json({ playlists: r.rows.map((row) => toPlaylistJson(row, req.user.id)) });
  }),
);

// ---------------------------------------------------------------- by user
router.get(
  '/user/:username',
  optionalAuth,
  asyncHandler(async (req, res) => {
    const u = await db.query('SELECT id FROM users WHERE username_lower = $1', [
      String(req.params.username).toLowerCase(),
    ]);
    if (!u.rows.length) throw new ApiError(404, 'not_found', 'User not found');
    const ownerId = u.rows[0].id;
    const isSelf = !!(req.user && req.user.id === ownerId);
    const r = await db.query(
      `${PLAYLIST_SELECT} WHERE p.owner_id = $1 ${isSelf ? '' : "AND p.visibility = 'public'"} ORDER BY p.updated_at DESC, p.id DESC`,
      [ownerId],
    );
    res.json({ playlists: r.rows.map((row) => toPlaylistJson(row, req.user ? req.user.id : null)) });
  }),
);

// ---------------------------------------------------------------- one playlist
router.get(
  '/:id',
  optionalAuth,
  asyncHandler(async (req, res) => {
    const row = await loadPlaylistOr404(req.params.id);
    const viewerId = req.user ? req.user.id : null;
    if (row.visibility === 'private' && row.owner_id !== viewerId) {
      // Private playlists do not exist as far as anyone else can tell.
      throw new ApiError(404, 'not_found', 'Playlist not found');
    }
    const itemsRes = await db.query(
      `SELECT vv.*, pi.position AS item_position, pi.added_at AS item_added_at, pi.added_by AS item_added_by
       FROM (${VIDEO_SELECT} WHERE v.deleted_at IS NULL) vv
       JOIN playlist_items pi ON pi.video_id = vv.id
       WHERE pi.playlist_id = $1
       ORDER BY pi.position ASC, pi.added_at ASC`,
      [row.id],
    );
    const videos = await shapeVideoRows(db.query.bind(db), itemsRes.rows, viewerId);
    const items = itemsRes.rows.map((itemRow, i) => ({
      position: Number(itemRow.item_position),
      addedAt: itemRow.item_added_at,
      addedBy: itemRow.item_added_by,
      video: videos[i],
    }));
    const playlist = toPlaylistJson(row, viewerId);
    playlist.items = items;
    res.json({ playlist });
  }),
);

// ---------------------------------------------------------------- edit
router.patch(
  '/:id',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const row = await loadOwnedPlaylist(req);
    const body = req.body || {};
    const sets = [];
    const params = [];
    if (body.title !== undefined) {
      sets.push(`title = $${params.length + 1}`);
      params.push(validateTitle(body.title));
    }
    if (body.description !== undefined) {
      sets.push(`description = $${params.length + 1}`);
      params.push(validateDescription(body.description));
    }
    if (body.visibility !== undefined) {
      sets.push(`visibility = $${params.length + 1}`);
      params.push(validateVisibility(body.visibility));
    }
    if (!sets.length) throw new ApiError(400, 'validation', 'Nothing to update');
    sets.push(`updated_at = $${params.length + 1}`);
    params.push(Date.now());
    params.push(row.id);
    await db.query(`UPDATE playlists SET ${sets.join(', ')} WHERE id = $${params.length}`, params);
    const updated = await loadPlaylistRow(row.id);
    res.json({ playlist: toPlaylistJson(updated, req.user.id) });
  }),
);

// ---------------------------------------------------------------- delete
router.delete(
  '/:id',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const row = await loadOwnedPlaylist(req);
    await db.query('DELETE FROM playlists WHERE id = $1', [row.id]);
    res.json({ ok: true });
  }),
);

// ---------------------------------------------------------------- add item
router.post(
  '/:id/items',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const row = await loadOwnedPlaylist(req);
    const body = req.body || {};
    const videoId = body.video_id !== undefined ? body.video_id : body.videoId;
    if (typeof videoId !== 'string' || !videoId) {
      throw new ApiError(400, 'validation', 'video_id is required');
    }
    const video = await db.query('SELECT id FROM videos WHERE id = $1 AND deleted_at IS NULL', [
      videoId,
    ]);
    if (!video.rows.length) throw new ApiError(404, 'not_found', 'Video not found');

    const existing = await db.query(
      'SELECT 1 FROM playlist_items WHERE playlist_id = $1 AND video_id = $2',
      [row.id, videoId],
    );
    if (existing.rows.length) {
      throw new ApiError(409, 'conflict', 'Video is already in this playlist');
    }
    const stats = await db.query(
      'SELECT COUNT(*) AS n, MAX(position) AS max_pos FROM playlist_items WHERE playlist_id = $1',
      [row.id],
    );
    if (Number(stats.rows[0].n) >= MAX_ITEMS_PER_PLAYLIST) {
      throw new ApiError(400, 'validation', `A playlist can hold at most ${MAX_ITEMS_PER_PLAYLIST} videos`);
    }
    const position = stats.rows[0].max_pos == null ? 0 : Number(stats.rows[0].max_pos) + 1;
    const now = Date.now();
    await db.transaction(async (q) => {
      await q(
        'INSERT INTO playlist_items (playlist_id, video_id, position, added_at, added_by) VALUES ($1, $2, $3, $4, $5)',
        [row.id, videoId, position, now, req.user.id],
      );
      await touchPlaylist(q, row.id);
    });
    res.status(201).json({ ok: true, videoId, position });
  }),
);

// ---------------------------------------------------------------- reorder
router.patch(
  '/:id/items/order',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const row = await loadOwnedPlaylist(req);
    const body = req.body || {};
    const videoIds = body.video_ids !== undefined ? body.video_ids : body.videoIds;
    if (
      !Array.isArray(videoIds) ||
      videoIds.length > MAX_ITEMS_PER_PLAYLIST ||
      videoIds.some((v) => typeof v !== 'string' || !v) ||
      new Set(videoIds).size !== videoIds.length
    ) {
      throw new ApiError(400, 'validation', 'video_ids must be an array of unique video ids');
    }
    await db.transaction(async (q) => {
      // Prune items whose video was deleted; they are invisible anyway and
      // would otherwise make the exact-match check below impossible.
      await q(
        'DELETE FROM playlist_items WHERE playlist_id = $1 AND video_id IN (SELECT id FROM videos WHERE deleted_at IS NOT NULL)',
        [row.id],
      );
      const current = await q('SELECT video_id FROM playlist_items WHERE playlist_id = $1', [row.id]);
      const currentIds = new Set(current.rows.map((r) => r.video_id));
      if (currentIds.size !== videoIds.length || videoIds.some((v) => !currentIds.has(v))) {
        throw new ApiError(400, 'validation', 'video_ids must list every video in the playlist exactly once');
      }
      for (let i = 0; i < videoIds.length; i++) {
        await q('UPDATE playlist_items SET position = $1 WHERE playlist_id = $2 AND video_id = $3', [
          i,
          row.id,
          videoIds[i],
        ]);
      }
      await touchPlaylist(q, row.id);
    });
    res.json({ ok: true });
  }),
);

// ---------------------------------------------------------------- remove item
router.delete(
  '/:id/items/:videoId',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const row = await loadOwnedPlaylist(req);
    const result = await db.transaction(async (q) => {
      const del = await q('DELETE FROM playlist_items WHERE playlist_id = $1 AND video_id = $2', [
        row.id,
        req.params.videoId,
      ]);
      if (del.rowCount > 0) await touchPlaylist(q, row.id);
      return del;
    });
    if (!result.rowCount) throw new ApiError(404, 'not_found', 'Video is not in this playlist');
    res.json({ ok: true });
  }),
);

module.exports = router;
