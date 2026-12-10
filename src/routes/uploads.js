'use strict';

/**
 * Chunked video uploads (API.md Section 4.8).
 *
 * Routes:
 *   POST /api/uploads/init
 *   POST /api/uploads/:uploadId/chunk/:index   (raw application/octet-stream)
 *   GET  /api/uploads/:uploadId/status
 *   POST /api/uploads/:uploadId/complete
 *   POST /api/uploads/:uploadId/abort
 *
 * Monthly caps (API.md Sections 2/4.8/4.9): free 3 GiB/month, effective
 * Supporter 10 GiB/month, per-video cap 5 GiB. Effective Supporter =
 * is_supporter = 1 AND supporter_until > now. The cap check and usage
 * recording live in src/routes/supporter.js (single implementation);
 * this file calls them via thin wrappers below.
 */

const express = require('express');
const crypto = require('node:crypto');
const path = require('node:path');

const db = require('../db');
const { authMiddleware } = require('../auth');
const storage = require('../storage');
const upload = require('../upload');
const { getUsageAndCap, recordUsage: recordUsageShared } = require('./supporter');
const { SUPPORTER_ENABLED } = require('../utils');

const router = express.Router();

const CHUNK_SIZE = upload.CHUNK_SIZE; // 4 MiB
const GIB = 1024 * 1024 * 1024;
const MAX_VIDEO_BYTES = 5 * GIB;
const ALLOWED_MIMES = new Set(['video/mp4', 'video/webm', 'video/quicktime']);

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

function sendError(res, status, code, message, extra) {
  const error = { code, message };
  if (extra) Object.assign(error, extra);
  return res.status(status).json({ error });
}

function wrap(fn) {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

/** Auth middleware in src/auth.js sets req.user; tolerate req.userId too. */
function authedUserId(req) {
  if (req.user && req.user.id) return req.user.id;
  if (req.userId) return req.userId;
  return null;
}

/** ISO date (YYYY-MM-DD) of the 1st of next month, UTC. */
function nextMonthResetDate() {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1))
    .toISOString()
    .slice(0, 10);
}

function isEffectiveSupporter(userRow) {
  // Gated on the Supporter kill-switch (src/utils.js): false for everyone
  // while the tier is disabled.
  return (
    SUPPORTER_ENABLED &&
    userRow &&
    userRow.is_supporter === 1 &&
    userRow.supporter_until != null &&
    userRow.supporter_until > Date.now()
  );
}

/**
 * Monthly-cap check via src/routes/supporter.js (single implementation).
 * Returns { ok, capBytes, bytesUsed, month, resetDate }. ok is false when
 * bytesUsed + totalSize would exceed the user's monthly cap.
 */
async function checkMonthlyCap(userId, totalSize) {
  const { rows } = await db.query('SELECT id FROM users WHERE id = $1', [userId]);
  if (rows.length === 0) return { ok: false, missingUser: true };
  const { bytesUsed, capBytes, month } = await getUsageAndCap(db, userId);
  return {
    ok: bytesUsed + totalSize <= capBytes,
    capBytes,
    bytesUsed,
    month,
    resetDate: nextMonthResetDate(),
  };
}

async function recordUsage(userId, _month, bytes) {
  // supporter.recordUsage computes the current month itself; the caller's
  // month always comes from checkMonthlyCap, i.e. the current month.
  await recordUsageShared(db, userId, bytes);
}

function capExceededResponse(res, check) {
  return sendError(
    res,
    403,
    'monthly_cap_exceeded',
    `Monthly upload cap exceeded (${Math.round(check.bytesUsed / GIB * 100) / 100} GiB used of ${check.capBytes / GIB} GiB).`,
    { resetDate: check.resetDate },
  );
}

/** Strip directories / unsafe chars from a client-supplied filename. */
function sanitizeFilename(filename) {
  let base = path.basename(String(filename || ''));
  base = base.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '');
  if (base.length > 100) {
    const ext = path.extname(base);
    base = `${base.slice(0, 100 - ext.length)}${ext}`;
  }
  return base || 'video';
}

async function loadSessionOr404(req, res, uploadId) {
  const { rows } = await db.query(
    'SELECT * FROM upload_sessions WHERE id = $1',
    [uploadId],
  );
  if (rows.length === 0) {
    sendError(res, 404, 'not_found', 'Upload session not found.');
    return null;
  }
  return rows[0];
}

function requireOwner(req, res, session) {
  if (session.user_id !== authedUserId(req)) {
    sendError(res, 403, 'forbidden', 'You do not own this upload session.');
    return false;
  }
  return true;
}

/** Mini author shape (API.md Section 2) for a users row. */
function miniAuthor(userRow) {
  return {
    id: userRow.id,
    username: userRow.username,
    displayName: userRow.display_name,
    avatarUrl: userRow.avatar_key ? storage.publicUrl(userRow.avatar_key) : null,
    isSupporter: isEffectiveSupporter(userRow),
  };
}

/**
 * Notify all subscribers of an upload (type 'upload'). Uses the
 * notifySubscribersOfUpload helper from src/routes/videos.js when it exists;
 * otherwise inserts the notification rows directly. Failures here must never
 * fail the upload itself — callers catch and log.
 */
async function notifySubscribersOfUpload(videoId, authorRow, title) {
  try {
    const videos = require('./videos');
    if (videos && typeof videos.notifySubscribersOfUpload === 'function') {
      await videos.notifySubscribersOfUpload(db, {
        id: videoId,
        user_id: authorRow.id,
        title,
      });
      return;
    }
  } catch (err) {
    if (!err || err.code !== 'MODULE_NOT_FOUND') throw err;
    // No videos module / no helper yet — fall through to direct insert.
  }
  const { rows: subs } = await db.query(
    'SELECT subscriber_id FROM subscriptions WHERE channel_id = $1',
    [authorRow.id],
  );
  const now = Date.now();
  const message = `${authorRow.display_name} uploaded ${title}`;
  for (const sub of subs) {
    await db.query(
      `INSERT INTO notifications (id, user_id, type, actor_id, video_id, message, read, created_at)
       VALUES ($1, $2, 'upload', $3, $4, $5, 0, $6)`,
      [crypto.randomUUID(), sub.subscriber_id, authorRow.id, videoId, message, now],
    );
  }
}

/* ------------------------------------------------------------------ */
/* routes                                                              */
/* ------------------------------------------------------------------ */

router.use(authMiddleware);

/**
 * POST /api/uploads/init
 * Body: { filename, mime, totalSize, purpose: 'video'|'dm_video', conversationId? }
 * -> 201 { uploadId, chunkSize, chunksTotal }
 */
router.post(
  '/init',
  wrap(async (req, res) => {
    const userId = authedUserId(req);
    if (!userId) return sendError(res, 401, 'unauthorized', 'Authentication required.');

    const { filename, mime, totalSize, purpose, conversationId } = req.body || {};

    if (typeof filename !== 'string' || filename.trim().length === 0 || filename.length > 255) {
      return sendError(res, 400, 'validation', 'filename is required (max 255 characters).');
    }
    if (!ALLOWED_MIMES.has(mime)) {
      return sendError(
        res,
        400,
        'validation',
        'mime must be one of video/mp4, video/webm, video/quicktime.',
      );
    }
    if (!Number.isInteger(totalSize) || totalSize <= 0) {
      return sendError(res, 400, 'validation', 'totalSize must be a positive integer (bytes).');
    }
    if (totalSize > MAX_VIDEO_BYTES) {
      return sendError(res, 413, 'too_large', 'Video exceeds the 5 GiB per-video limit.');
    }
    const purposeValue = purpose === undefined ? 'video' : purpose;
    if (purposeValue !== 'video' && purposeValue !== 'dm_video') {
      return sendError(res, 400, 'validation', "purpose must be 'video' or 'dm_video'.");
    }

    let conversation = null;
    if (purposeValue === 'dm_video') {
      if (typeof conversationId !== 'string' || conversationId.length === 0) {
        return sendError(res, 400, 'validation', 'conversationId is required for dm_video uploads.');
      }
      const { rows } = await db.query(
        'SELECT * FROM conversations WHERE id = $1 AND (user_a_id = $2 OR user_b_id = $2)',
        [conversationId, userId],
      );
      if (rows.length === 0) {
        return sendError(res, 404, 'not_found', 'Conversation not found.');
      }
      conversation = rows[0];
    }

    const cap = await checkMonthlyCap(userId, totalSize);
    if (cap.missingUser) {
      return sendError(res, 401, 'unauthorized', 'Authentication required.');
    }
    if (!cap.ok) return capExceededResponse(res, cap);

    const uploadId = crypto.randomUUID();
    const chunksTotal = Math.ceil(totalSize / CHUNK_SIZE);
    await db.query(
      `INSERT INTO upload_sessions
         (id, user_id, filename, mime, total_size, chunk_size, chunks_total,
          chunks_received, status, purpose, conversation_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 0, 'pending', $8, $9, $10)`,
      [
        uploadId,
        userId,
        filename,
        mime,
        totalSize,
        CHUNK_SIZE,
        chunksTotal,
        purposeValue,
        conversation ? conversation.id : null,
        Date.now(),
      ],
    );

    return res.status(201).json({ uploadId, chunkSize: CHUNK_SIZE, chunksTotal });
  }),
);

/**
 * POST /api/uploads/:uploadId/chunk/:index
 * Raw application/octet-stream body (max 5 MB via express.raw; a chunk is
 * at most 4 MiB). Re-sending a chunk overwrites it idempotently.
 * -> 200 { received }
 */
router.post(
  '/:uploadId/chunk/:index',
  express.raw({ type: 'application/octet-stream', limit: '5mb' }),
  wrap(async (req, res) => {
    const userId = authedUserId(req);
    if (!userId) return sendError(res, 401, 'unauthorized', 'Authentication required.');

    const { uploadId, index: indexRaw } = req.params;
    if (!/^\d+$/.test(indexRaw)) {
      return sendError(res, 400, 'validation', 'Chunk index must be a non-negative integer.');
    }
    const index = Number(indexRaw);

    const session = await loadSessionOr404(req, res, uploadId);
    if (!session) return;
    if (!requireOwner(req, res, session)) return;
    if (session.status !== 'pending') {
      return sendError(res, 409, 'conflict', `Upload session is ${session.status}.`);
    }
    if (index >= session.chunks_total) {
      return sendError(
        res,
        400,
        'validation',
        `Chunk index ${index} is out of range (chunksTotal=${session.chunks_total}).`,
      );
    }
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
      return sendError(res, 400, 'validation', 'Chunk body must be raw application/octet-stream data.');
    }
    const expected = upload.expectedChunkSize(
      index,
      session.chunks_total,
      session.chunk_size,
      session.total_size,
    );
    if (req.body.length !== expected) {
      return sendError(
        res,
        400,
        'validation',
        `Chunk ${index} must be ${expected} bytes, got ${req.body.length}.`,
      );
    }

    await upload.writeChunk(uploadId, index, req.body);
    // Recompute from disk so a re-sent chunk is not double-counted.
    const received = (await upload.receivedIndexes(uploadId)).length;
    await db.query(
      'UPDATE upload_sessions SET chunks_received = $1 WHERE id = $2',
      [received, uploadId],
    );
    return res.json({ received });
  }),
);

/**
 * GET /api/uploads/:uploadId/status
 * -> { uploadId, chunksTotal, chunksReceived, receivedIndexes }
 */
router.get(
  '/:uploadId/status',
  wrap(async (req, res) => {
    const userId = authedUserId(req);
    if (!userId) return sendError(res, 401, 'unauthorized', 'Authentication required.');

    const session = await loadSessionOr404(req, res, req.params.uploadId);
    if (!session) return;
    if (!requireOwner(req, res, session)) return;

    const receivedIndexes = await upload.receivedIndexes(session.id);
    return res.json({
      uploadId: session.id,
      chunksTotal: session.chunks_total,
      chunksReceived: receivedIndexes.length,
      receivedIndexes,
    });
  }),
);

/**
 * POST /api/uploads/:uploadId/complete
 * purpose 'video': { title, description? } -> 201 { video }
 * purpose 'dm_video': {} -> 201 { message }
 */
router.post(
  '/:uploadId/complete',
  wrap(async (req, res) => {
    const userId = authedUserId(req);
    if (!userId) return sendError(res, 401, 'unauthorized', 'Authentication required.');

    const session = await loadSessionOr404(req, res, req.params.uploadId);
    if (!session) return;
    if (!requireOwner(req, res, session)) return;
    if (session.status !== 'pending') {
      return sendError(res, 409, 'conflict', `Upload session is ${session.status}.`);
    }

    // Re-check the monthly cap at complete time (usage may have grown since init).
    const cap = await checkMonthlyCap(userId, session.total_size);
    if (cap.missingUser) {
      return sendError(res, 401, 'unauthorized', 'Authentication required.');
    }
    if (!cap.ok) {
      await upload.cleanup(session.id);
      await db.query("UPDATE upload_sessions SET status = 'aborted' WHERE id = $1", [session.id]);
      return capExceededResponse(res, cap);
    }

    const { rows: userRows } = await db.query(
      'SELECT * FROM users WHERE id = $1',
      [userId],
    );
    if (userRows.length === 0) {
      return sendError(res, 401, 'unauthorized', 'Authentication required.');
    }
    const author = userRows[0];
    const month = cap.month;
    const now = Date.now();

    if (session.purpose === 'video') {
      const { title, description } = req.body || {};
      if (typeof title !== 'string' || title.trim().length === 0) {
        return sendError(res, 400, 'validation', 'title is required.');
      }
      if (description !== undefined && typeof description !== 'string') {
        return sendError(res, 400, 'validation', 'description must be a string.');
      }

      let stream;
      try {
        stream = await upload.assembleStream(
          session.id,
          session.chunks_total,
          session.chunk_size,
        );
      } catch (err) {
        if (err && err.code === 'missing_chunks') {
          return sendError(res, 400, 'validation', `Upload is incomplete. ${err.message}`);
        }
        throw err;
      }

      const videoId = crypto.randomUUID();
      const fileKey = `videos/${videoId}/${sanitizeFilename(session.filename)}`;
      try {
        await storage.putObject(fileKey, stream, session.mime, session.total_size);
      } catch (err) {
        await storage.deleteObject(fileKey).catch(() => {});
        await upload.cleanup(session.id);
        throw err;
      }

      await db.query(
        `INSERT INTO videos
           (id, user_id, title, description, file_key, file_size, mime,
            duration_seconds, thumbnail_key, comments_enabled, created_at, deleted_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, NULL, 1, $8, NULL)`,
        [
          videoId,
          userId,
          title.trim(),
          description || '',
          fileKey,
          session.total_size,
          session.mime,
          now,
        ],
      );
      await recordUsage(userId, month, session.total_size);
      await db.query(
        "UPDATE upload_sessions SET status = 'complete' WHERE id = $1",
        [session.id],
      );
      await upload.cleanup(session.id);

      try {
        await notifySubscribersOfUpload(videoId, author, title.trim());
      } catch (err) {
        // Notifications must not fail the upload.
        console.error('Failed to notify subscribers of upload', videoId, err);
      }

      return res.status(201).json({
        video: {
          id: videoId,
          title: title.trim(),
          description: description || '',
          author: miniAuthor(author),
          thumbnailUrl: null,
          videoUrl: storage.publicUrl(fileKey),
          durationSeconds: null,
          views: 0,
          likes: 0,
          dislikes: 0,
          myReaction: 0,
          commentsCount: 0,
          commentsEnabled: true,
          createdAt: now,
        },
      });
    }

    // purpose === 'dm_video'
    const { rows: convRows } = await db.query(
      'SELECT * FROM conversations WHERE id = $1',
      [session.conversation_id],
    );
    if (convRows.length === 0) {
      await upload.cleanup(session.id);
      return sendError(res, 404, 'not_found', 'Conversation not found.');
    }
    const conversation = convRows[0];
    const otherUserId =
      conversation.user_a_id === userId ? conversation.user_b_id : conversation.user_a_id;
    const { rows: friendRows } = await db.query(
      `SELECT 1 FROM friendships
        WHERE status = 'accepted'
          AND ((requester_id = $1 AND addressee_id = $2)
            OR (requester_id = $2 AND addressee_id = $1))
        LIMIT 1`,
      [userId, otherUserId],
    );
    if (friendRows.length === 0) {
      await upload.cleanup(session.id);
      return sendError(
        res,
        403,
        'not_friends',
        'You can only send video files to friends.',
      );
    }

    let dmStream;
    try {
      dmStream = await upload.assembleStream(
        session.id,
        session.chunks_total,
        session.chunk_size,
      );
    } catch (err) {
      if (err && err.code === 'missing_chunks') {
        return sendError(res, 400, 'validation', `Upload is incomplete. ${err.message}`);
      }
      throw err;
    }

    const messageId = crypto.randomUUID();
    const fileKey = `dm/${messageId}/${sanitizeFilename(session.filename)}`;
    try {
      await storage.putObject(fileKey, dmStream, session.mime, session.total_size);
    } catch (err) {
      await storage.deleteObject(fileKey).catch(() => {});
      await upload.cleanup(session.id);
      throw err;
    }

    await db.query(
      `INSERT INTO messages
         (id, conversation_id, sender_id, kind, body, video_id, file_key,
          file_size, read, created_at)
       VALUES ($1, $2, $3, 'video_file', NULL, NULL, $4, $5, 0, $6)`,
      [messageId, session.conversation_id, userId, fileKey, session.total_size, now],
    );
    await recordUsage(userId, month, session.total_size);
    await db.query(
      "UPDATE upload_sessions SET status = 'complete' WHERE id = $1",
      [session.id],
    );
    await upload.cleanup(session.id);

    return res.status(201).json({
      message: {
        id: messageId,
        sender: miniAuthor(author),
        kind: 'video_file',
        body: null,
        video: null,
        fileUrl: storage.publicUrl(fileKey),
        fileSize: session.total_size,
        read: false,
        createdAt: now,
      },
    });
  }),
);

/**
 * POST /api/uploads/:uploadId/abort
 * -> 200 { ok: true }
 */
router.post(
  '/:uploadId/abort',
  wrap(async (req, res) => {
    const userId = authedUserId(req);
    if (!userId) return sendError(res, 401, 'unauthorized', 'Authentication required.');

    const session = await loadSessionOr404(req, res, req.params.uploadId);
    if (!session) return;
    if (!requireOwner(req, res, session)) return;
    if (session.status === 'complete') {
      return sendError(res, 409, 'conflict', 'Upload session is already complete.');
    }
    await upload.cleanup(session.id);
    await db.query("UPDATE upload_sessions SET status = 'aborted' WHERE id = $1", [
      session.id,
    ]);
    return res.json({ ok: true });
  }),
);

// express.raw body-too-large (chunk > 5 MB limit) -> API-shaped 413.
router.use((err, req, res, next) => {
  if (err && err.type === 'entity.too.large') {
    return sendError(res, 413, 'too_large', 'Chunk exceeds the maximum size.');
  }
  return next(err);
});

module.exports = router;
