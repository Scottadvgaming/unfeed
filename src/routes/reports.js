'use strict';

/**
 * Report routes (API.md Section 4.7). Mounted at /api.
 *
 * POST /videos/:id/report, POST /comments/:id/report (auth),
 * GET /admin/reports, PATCH /admin/reports/:id,
 * POST /admin/reports/:id/delete-content (auth + admin).
 *
 * Exports createReport(q, ...) and toReportJson(db, row) for use by
 * comments.js (and any other route that creates reports).
 */

const express = require('express');
const crypto = require('crypto');
const db = require('../db');
const { authMiddleware, adminMiddleware, miniUser } = require('../auth');
const {
  ApiError,
  asyncHandler,
  parsePagination,
  getStorage,
  asQuery,
} = require('../utils');

const router = express.Router();

const REPORT_STATUSES = ['open', 'resolved', 'dismissed'];

/** Insert a report row; returns the new report id. */
async function createReport(dbOrQuery, { reporterId, targetType, targetId, reason, details = '', snapshot = {} }) {
  const q = asQuery(dbOrQuery);
  const id = crypto.randomUUID();
  await q(
    'INSERT INTO reports (id, reporter_id, target_type, target_id, reason, details, status, snapshot_json, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
    [id, reporterId, targetType, targetId, reason, details, 'open', JSON.stringify(snapshot), Date.now()],
  );
  return id;
}

function validateReportBody(body) {
  const reason = body ? body.reason : undefined;
  const details = body && body.details !== undefined ? body.details : '';
  if (typeof reason !== 'string' || !reason.trim()) {
    throw new ApiError(400, 'validation', 'reason is required');
  }
  if (typeof details !== 'string') {
    throw new ApiError(400, 'validation', 'details must be a string');
  }
  return { reason: reason.trim(), details };
}

/** Section 4.7 report JSON shape. */
async function toReportJson(dbOrQuery, row) {
  const q = asQuery(dbOrQuery);
  const reporter = (await q('SELECT * FROM users WHERE id = $1', [row.reporter_id])).rows[0];
  let resolvedBy = null;
  if (row.resolved_by) {
    const rb = (await q('SELECT * FROM users WHERE id = $1', [row.resolved_by])).rows[0];
    resolvedBy = miniUser(rb);
  }
  let snapshot = {};
  try {
    snapshot = JSON.parse(row.snapshot_json || '{}');
  } catch {
    snapshot = {};
  }
  return {
    id: row.id,
    reporter: miniUser(reporter),
    targetType: row.target_type,
    targetId: row.target_id,
    reason: row.reason,
    details: row.details || '',
    status: row.status,
    snapshot,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at || null,
    resolvedBy,
  };
}

async function loadReportOr404(reportId) {
  const r = await db.query('SELECT * FROM reports WHERE id = $1', [reportId]);
  if (!r.rows.length) throw new ApiError(404, 'not_found', 'Report not found');
  return r.rows[0];
}

// ---------------------------------------------------------------- report a video
router.post(
  '/videos/:id/report',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const video = (
      await db.query('SELECT * FROM videos WHERE id = $1 AND deleted_at IS NULL', [req.params.id])
    ).rows[0];
    if (!video) throw new ApiError(404, 'not_found', 'Video not found');
    const { reason, details } = validateReportBody(req.body);
    const author = (await db.query('SELECT * FROM users WHERE id = $1', [video.user_id])).rows[0];
    const storage = getStorage();
    const snapshot = {
      title: video.title,
      authorUsername: author ? author.username : null,
      thumbnailUrl: video.thumbnail_key ? storage.publicUrl(video.thumbnail_key) : null,
    };
    const id = await createReport(db, {
      reporterId: req.user.id,
      targetType: 'video',
      targetId: video.id,
      reason,
      details,
      snapshot,
    });
    const row = (await db.query('SELECT * FROM reports WHERE id = $1', [id])).rows[0];
    res.status(201).json({ report: await toReportJson(db, row) });
  }),
);

// ---------------------------------------------------------------- report a comment
router.post(
  '/comments/:id/report',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const comment = (
      await db.query('SELECT * FROM comments WHERE id = $1 AND deleted_at IS NULL', [req.params.id])
    ).rows[0];
    if (!comment) throw new ApiError(404, 'not_found', 'Comment not found');
    const { reason, details } = validateReportBody(req.body);
    const author = (await db.query('SELECT * FROM users WHERE id = $1', [comment.user_id])).rows[0];
    const video = (
      await db.query('SELECT * FROM videos WHERE id = $1', [comment.video_id])
    ).rows[0];
    const snapshot = {
      body: comment.body,
      authorUsername: author ? author.username : null,
      videoId: comment.video_id,
      videoTitle: video ? video.title : null,
    };
    const id = await createReport(db, {
      reporterId: req.user.id,
      targetType: 'comment',
      targetId: comment.id,
      reason,
      details,
      snapshot,
    });
    const row = (await db.query('SELECT * FROM reports WHERE id = $1', [id])).rows[0];
    res.status(201).json({ report: await toReportJson(db, row) });
  }),
);

// ---------------------------------------------------------------- admin: list reports
router.get(
  '/admin/reports',
  authMiddleware,
  adminMiddleware,
  asyncHandler(async (req, res) => {
    const { limit, cursor } = parsePagination(req);
    const status = typeof req.query.status === 'string' ? req.query.status : null;
    const params = [];
    let where = '';
    if (status && REPORT_STATUSES.includes(status)) {
      where = `WHERE status = $${params.length + 1}`;
      params.push(status);
    }
    let cursorClause = '';
    if (cursor) {
      const cur = await db.query('SELECT created_at FROM reports WHERE id = $1', [cursor]);
      if (cur.rows.length) {
        cursorClause = `${where ? ' AND' : ' WHERE'} (created_at, id) < ($${params.length + 1}, $${params.length + 2})`;
        params.push(cur.rows[0].created_at, cursor);
      }
    }
    params.push(limit + 1);
    const r = await db.query(
      `SELECT * FROM reports ${where}${cursorClause} ORDER BY created_at DESC, id DESC LIMIT $${params.length}`,
      params,
    );
    const hasMore = r.rows.length > limit;
    const rows = hasMore ? r.rows.slice(0, limit) : r.rows;
    const reports = [];
    for (const row of rows) reports.push(await toReportJson(db, row));
    const counts = { open: 0, resolved: 0, dismissed: 0 };
    const cr = await db.query('SELECT status, COUNT(*) AS n FROM reports GROUP BY status');
    for (const row of cr.rows) {
      if (REPORT_STATUSES.includes(row.status)) counts[row.status] = Number(row.n);
    }
    res.json({
      reports,
      counts,
      nextCursor: hasMore ? rows[rows.length - 1].id : null,
    });
  }),
);

// ---------------------------------------------------------------- admin: set status
router.patch(
  '/admin/reports/:id',
  authMiddleware,
  adminMiddleware,
  asyncHandler(async (req, res) => {
    const row = await loadReportOr404(req.params.id);
    const status = req.body ? req.body.status : undefined;
    if (!REPORT_STATUSES.includes(status)) {
      throw new ApiError(400, 'validation', 'status must be open, resolved or dismissed');
    }
    if (status === 'open') {
      await db.query(
        'UPDATE reports SET status = $1, resolved_at = NULL, resolved_by = NULL WHERE id = $2',
        [status, row.id],
      );
    } else {
      await db.query(
        'UPDATE reports SET status = $1, resolved_at = $2, resolved_by = $3 WHERE id = $4',
        [status, Date.now(), req.user.id, row.id],
      );
    }
    const updated = await loadReportOr404(row.id);
    res.json({ report: await toReportJson(db, updated) });
  }),
);

// ---------------------------------------------------------------- admin: delete content
router.post(
  '/admin/reports/:id/delete-content',
  authMiddleware,
  adminMiddleware,
  asyncHandler(async (req, res) => {
    const row = await loadReportOr404(req.params.id);
    const storage = getStorage();
    if (row.target_type === 'video') {
      const video = (
        await db.query('SELECT * FROM videos WHERE id = $1', [row.target_id])
      ).rows[0];
      if (video && video.deleted_at == null) {
        await db.query('UPDATE videos SET deleted_at = $1 WHERE id = $2', [Date.now(), video.id]);
        await db.query('DELETE FROM comments WHERE video_id = $1', [video.id]);
        try {
          await storage.deleteObject(video.file_key);
        } catch {
          // Best effort.
        }
        if (video.thumbnail_key) {
          try {
            await storage.deleteObject(video.thumbnail_key);
          } catch {
            // Best effort.
          }
        }
      }
    } else if (row.target_type === 'comment') {
      await db.query('UPDATE comments SET deleted_at = $1 WHERE id = $2 AND deleted_at IS NULL', [
        Date.now(),
        row.target_id,
      ]);
    }
    // Resolve the report even when the content was already gone.
    await db.query(
      "UPDATE reports SET status = 'resolved', resolved_at = $1, resolved_by = $2 WHERE id = $3",
      [Date.now(), req.user.id, row.id],
    );
    res.json({ ok: true });
  }),
);

module.exports = router;
module.exports.createReport = createReport;
module.exports.toReportJson = toReportJson;
