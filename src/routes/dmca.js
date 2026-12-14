'use strict';

/**
 * DMCA takedown / counter-notice routes (API.md Section 4.13).
 * Mounted at /api/dmca in server.js; admin routes are /api/dmca/admin/*.
 *
 * POST /            (public, no account) submit a takedown or counter-notice
 * GET  /admin       (admin) list requests, ?status= filter
 * PATCH /admin/:id  (admin) set status new|reviewed|actioned|rejected
 * POST /admin/videos/:videoId/delete (admin) delete any video + purge storage
 *
 * Requests are stored and reviewed in the admin panel only — no email is
 * sent, and no contact address appears anywhere in code or the frontend.
 */

const express = require('express');
const crypto = require('crypto');
const db = require('../db');
const { authMiddleware, adminMiddleware } = require('../auth');
const { ApiError, asyncHandler, getStorage } = require('../utils');

const router = express.Router();

const REQUEST_TYPES = ['takedown', 'counter_notice'];
const STATUSES = ['new', 'reviewed', 'actioned', 'rejected'];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// ---------------------------------------------------------------- rate limit
// Simple in-memory limiter: max 5 submissions per IP per hour.
const RATE_LIMIT = 5;
const RATE_WINDOW_MS = 60 * 60 * 1000;
const submissionsByIp = new Map(); // ip -> [timestamps]

function rateLimited(ip) {
  const now = Date.now();
  const recent = (submissionsByIp.get(ip) || []).filter((t) => now - t < RATE_WINDOW_MS);
  submissionsByIp.set(ip, recent);
  return recent.length >= RATE_LIMIT;
}

function recordSubmission(ip) {
  const list = submissionsByIp.get(ip) || [];
  list.push(Date.now());
  submissionsByIp.set(ip, list);
}

// ---------------------------------------------------------------- validation
function strField(body, name, { required = true, max = 2000 } = {}) {
  const v = body ? body[name] : undefined;
  if (v === undefined || v === null || v === '') {
    if (required) throw new ApiError(400, 'validation', `${name} is required`);
    return '';
  }
  if (typeof v !== 'string') throw new ApiError(400, 'validation', `${name} must be a string`);
  const trimmed = v.trim();
  if (required && !trimmed) throw new ApiError(400, 'validation', `${name} is required`);
  if (trimmed.length > max) {
    throw new ApiError(400, 'validation', `${name} must be ${max} characters or fewer`);
  }
  return trimmed;
}

function validateSubmission(body) {
  const type = body && body.type !== undefined ? body.type : 'takedown';
  if (!REQUEST_TYPES.includes(type)) {
    throw new ApiError(400, 'validation', 'type must be takedown or counter_notice');
  }
  const name = strField(body, 'name', { max: 200 });
  const company = strField(body, 'company', { required: false, max: 200 });
  const email = strField(body, 'email', { max: 320 });
  if (!EMAIL_RE.test(email)) {
    throw new ApiError(400, 'validation', 'email must be a valid email address');
  }
  const workDescription = strField(body, 'workDescription', { max: 5000 });
  const urlsRaw = strField(body, 'infringingUrls', { max: 5000 });
  const urls = urlsRaw.split(/\r?\n/).map((u) => u.trim()).filter(Boolean);
  if (!urls.length) {
    throw new ApiError(400, 'validation', 'infringingUrls must contain at least one URL');
  }
  if (urls.length > 50) {
    throw new ApiError(400, 'validation', 'infringingUrls may contain at most 50 URLs');
  }
  if (!body || body.goodFaith !== true) {
    throw new ApiError(400, 'validation', 'goodFaith statement must be confirmed');
  }
  if (!body || body.accuracy !== true) {
    throw new ApiError(400, 'validation', 'accuracy statement must be confirmed');
  }
  const signature = strField(body, 'signature', { max: 200 });
  return { type, name, company, email, workDescription, urls, signature };
}

// ---------------------------------------------------------------- JSON shape
function toDmcaJson(row) {
  return {
    id: row.id,
    type: row.type,
    name: row.name,
    company: row.company || '',
    email: row.email,
    workDescription: row.work_description,
    infringingUrls: row.infringing_urls,
    signature: row.signature,
    status: row.status,
    createdAt: row.created_at,
    reviewedAt: row.reviewed_at || null,
  };
}

// ---------------------------------------------------------------- submit (public)
router.post(
  '/',
  asyncHandler(async (req, res) => {
    const ip = req.ip || (req.socket && req.socket.remoteAddress) || 'unknown';
    if (rateLimited(ip)) {
      throw new ApiError(429, 'rate_limited', 'Too many submissions. Please try again later.');
    }
    const data = validateSubmission(req.body);
    recordSubmission(ip);
    const id = crypto.randomUUID();
    const now = Date.now();
    await db.query(
      `INSERT INTO dmca_requests
         (id, type, name, company, email, work_description, infringing_urls,
          good_faith, accuracy, signature, status, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 1, 1, $8, 'new', $9)`,
      [
        id,
        data.type,
        data.name,
        data.company,
        data.email,
        data.workDescription,
        data.urls.join('\n'),
        data.signature,
        now,
      ],
    );
    res.status(201).json({ ok: true, id });
  }),
);

// ---------------------------------------------------------------- admin: list
router.get(
  '/admin',
  authMiddleware,
  adminMiddleware,
  asyncHandler(async (req, res) => {
    const status = typeof req.query.status === 'string' ? req.query.status : null;
    const params = [];
    let where = '';
    if (status && STATUSES.includes(status)) {
      where = 'WHERE status = $1';
      params.push(status);
    }
    const r = await db.query(
      `SELECT * FROM dmca_requests ${where} ORDER BY created_at DESC, id DESC LIMIT 100`,
      params,
    );
    const counts = { new: 0, reviewed: 0, actioned: 0, rejected: 0 };
    const cr = await db.query('SELECT status, COUNT(*) AS n FROM dmca_requests GROUP BY status');
    for (const row of cr.rows) {
      if (STATUSES.includes(row.status)) counts[row.status] = Number(row.n);
    }
    res.json({ requests: r.rows.map(toDmcaJson), counts });
  }),
);

// ---------------------------------------------------------------- admin: set status
router.patch(
  '/admin/:id',
  authMiddleware,
  adminMiddleware,
  asyncHandler(async (req, res) => {
    const row = (await db.query('SELECT * FROM dmca_requests WHERE id = $1', [req.params.id]))
      .rows[0];
    if (!row) throw new ApiError(404, 'not_found', 'DMCA request not found');
    const status = req.body ? req.body.status : undefined;
    if (!STATUSES.includes(status)) {
      throw new ApiError(
        400,
        'validation',
        'status must be new, reviewed, actioned or rejected',
      );
    }
    await db.query('UPDATE dmca_requests SET status = $1, reviewed_at = $2 WHERE id = $3', [
      status,
      status === 'new' ? null : Date.now(),
      row.id,
    ]);
    const updated = (await db.query('SELECT * FROM dmca_requests WHERE id = $1', [row.id]))
      .rows[0];
    res.json({ request: toDmcaJson(updated) });
  }),
);

// ---------------------------------------------------------------- admin: delete any video
// Same purge as the reports delete-content path: soft-delete the row,
// delete its comments, and delete the video + thumbnail objects from
// storage (R2 or local disk), best effort.
router.post(
  '/admin/videos/:videoId/delete',
  authMiddleware,
  adminMiddleware,
  asyncHandler(async (req, res) => {
    const video = (await db.query('SELECT * FROM videos WHERE id = $1', [req.params.videoId]))
      .rows[0];
    if (!video) throw new ApiError(404, 'not_found', 'Video not found');
    if (video.deleted_at == null) {
      const storage = getStorage();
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
    res.json({ ok: true });
  }),
);

module.exports = router;
