'use strict';

/**
 * Shared helpers for Unfeed (API.md Section 2).
 *
 * - Caps, month helpers, pagination, ApiError, asyncHandler.
 * - createNotification(q, ...) — server-side notification writer used by
 *   every route that creates notifications (Section 4.6).
 * - imageUpload(field) — multer single-file image upload (image/*, <= 5 MB)
 *   with ApiError-shaped failures.
 * - getStorage() — lazy require of ../storage.js (written by the STORAGE
 *   agent) with a local-driver fallback so backend modules still load if
 *   storage.js is momentarily absent.
 */

const crypto = require('crypto');
const multer = require('multer');

const GiB = 1024 ** 3;
const FREE_MONTHLY_CAP = 3 * GiB;
const SUPPORTER_MONTHLY_CAP = 10 * GiB;
const PER_VIDEO_CAP = 5 * GiB;

/**
 * Supporter tier kill-switch.
 *
 * The $5/month Supporter tier is DISABLED by default until real Stripe
 * billing is wired up. While disabled:
 *   - nobody can activate Supporter (POST /api/supporter/activate|cancel|resume
 *     return 403 supporter_disabled),
 *   - everyone is on the free 3 GiB/month upload cap,
 *   - no gold heart Supporter badge is shown anywhere (effectiveSupporter()
 *     in src/auth.js returns false, and every inline isSupporter check is
 *     gated on this flag).
 *
 * The Supporter code is kept intact behind this flag — nothing is deleted.
 * To re-enable: set SUPPORTER_ENABLED=true in the environment (Render
 * dashboard → Environment, or .env locally) and redeploy. Real $5/month
 * billing still needs Stripe (product/price + a checkout webhook that flips
 * is_supporter on); see README "What still needs doing".
 */
const SUPPORTER_ENABLED = process.env.SUPPORTER_ENABLED === 'true';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function asyncHandler(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

/** "YYYY-MM" in UTC for the given date (default now). */
function monthKey(date = new Date()) {
  const d = new Date(date);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** Epoch ms of the 1st of next month (UTC) — the monthly-cap reset point. */
function nextMonthReset(date = new Date()) {
  const d = new Date(date);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
}

/**
 * Parse ?cursor&limit. limit defaults to 20, clamps to [1, 50].
 * Returns { limit, cursor } with cursor null when absent.
 */
function parsePagination(req) {
  let limit = parseInt(req.query.limit, 10);
  if (!Number.isFinite(limit) || limit <= 0) limit = 20;
  limit = Math.min(limit, 50);
  const cursor =
    typeof req.query.cursor === 'string' && req.query.cursor ? req.query.cursor : null;
  return { limit, cursor };
}

/** Standard paginated envelope: { items, nextCursor }. */
function pageResponse(items, nextCursor) {
  return { items, nextCursor: nextCursor || null };
}

/**
 * Accept either a query function (text, params) => Promise<{rows,rowCount}>
 * or the db module (which has .query). Used so helpers work both directly
 * and inside a transaction (where the tx query function is passed).
 */
function asQuery(dbOrQuery) {
  if (typeof dbOrQuery === 'function') return dbOrQuery;
  return dbOrQuery.query.bind(dbOrQuery);
}

/**
 * Insert one notification row. `q` is a query function or the db module.
 * Fields: userId (recipient), type, actorId, videoId, commentId, message.
 */
async function createNotification(dbOrQuery, { userId, type, actorId = null, videoId = null, commentId = null, message = '' }) {
  const q = asQuery(dbOrQuery);
  const id = crypto.randomUUID();
  await q(
    'INSERT INTO notifications (id, user_id, type, actor_id, video_id, comment_id, message, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
    [id, userId, type, actorId, videoId, commentId, message, Date.now()],
  );
  return id;
}

/** Escape %, _ and \ so a user term is literal inside a LIKE pattern. */
function escapeLike(term) {
  return String(term).replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

/** Sanitize an uploaded original filename for use inside a storage key. */
function sanitizeFilename(name) {
  const base = String(name || 'file').replace(/[^a-zA-Z0-9._-]/g, '_');
  return base.slice(0, 80) || 'file';
}

const imageUploadMulter = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_IMAGE_BYTES },
  fileFilter: (req, file, cb) => {
    if (file.mimetype && file.mimetype.startsWith('image/')) return cb(null, true);
    return cb(new ApiError(400, 'validation', 'Only image files are allowed'));
  },
});

/**
 * Express middleware: accept one multipart file in field `field`
 * (image/*, <= 5 MB). Converts multer failures to ApiError
 * (413 too_large for oversize, 400 validation otherwise).
 */
function imageUpload(field) {
  return (req, res, next) => {
    imageUploadMulter.single(field)(req, res, (err) => {
      if (err) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          return next(new ApiError(413, 'too_large', 'Image must be 5 MB or smaller'));
        }
        if (err instanceof ApiError) return next(err);
        return next(new ApiError(400, 'validation', err.message || 'Invalid upload'));
      }
      return next();
    });
  };
}

let storageModule = null;
/** Lazy require of ../storage.js; falls back to local-driver URL shapes. */
function getStorage() {
  if (storageModule) return storageModule;
  try {
    storageModule = require('./storage');
  } catch {
    storageModule = {
      publicUrl: (key) => `/media/${key}`,
      putObject: async () => {
        throw new Error('storage is not available (src/storage.js missing)');
      },
      deleteObject: async () => {},
    };
  }
  return storageModule;
}

module.exports = {
  GiB,
  FREE_MONTHLY_CAP,
  SUPPORTER_MONTHLY_CAP,
  SUPPORTER_ENABLED,
  PER_VIDEO_CAP,
  SESSION_TTL_MS,
  MAX_IMAGE_BYTES,
  ApiError,
  asyncHandler,
  monthKey,
  nextMonthReset,
  parsePagination,
  pageResponse,
  asQuery,
  createNotification,
  escapeLike,
  sanitizeFilename,
  imageUpload,
  getStorage,
};
