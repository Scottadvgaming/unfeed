'use strict';

/**
 * Supporter routes (API.md Section 4.9). Mounted at /api/supporter.
 *
 * GET /status, POST /activate, POST /cancel, POST /resume.
 * Activation is SIMULATED (no real payment — see the note in the activate
 * response). Cancel keeps the tier active until supporter_until; resume
 * clears the cancelled flag.
 *
 * DISABLED BY DEFAULT: the Supporter tier is off until real Stripe billing
 * is wired (SUPPORTER_ENABLED in src/utils.js, env SUPPORTER_ENABLED=true
 * to re-enable). While disabled, GET /status reports the free tier for
 * everyone (supporterEnabled: false) and the three POST endpoints return
 * 403 supporter_disabled. The code is kept intact behind the flag.
 *
 * Exports for the uploads agent (Section 4.8):
 * - getUsageAndCap(dbOrQuery, userId) -> { bytesUsed, capBytes, month }
 * - recordUsage(dbOrQuery, userId, bytes) — upserts upload_usage for the
 *   current UTC month.
 */

const express = require('express');
const crypto = require('crypto');
const db = require('../db');
const { authMiddleware, effectiveSupporter, publicUser } = require('../auth');
const {
  asyncHandler,
  monthKey,
  asQuery,
  ApiError,
  FREE_MONTHLY_CAP,
  SUPPORTER_MONTHLY_CAP,
  SUPPORTER_ENABLED,
  PER_VIDEO_CAP,
  SESSION_TTL_MS,
} = require('../utils');

const router = express.Router();

const SIMULATED_NOTE =
  "Payments aren't connected yet — this is a simulated subscription. Real billing via Stripe comes later.";

async function getUsageAndCap(dbOrQuery, userId) {
  const q = asQuery(dbOrQuery);
  const user = (await q('SELECT is_supporter, supporter_until FROM users WHERE id = $1', [userId]))
    .rows[0];
  const capBytes = effectiveSupporter(user) ? SUPPORTER_MONTHLY_CAP : FREE_MONTHLY_CAP;
  const month = monthKey();
  const r = await q('SELECT bytes_used FROM upload_usage WHERE user_id = $1 AND month = $2', [
    userId,
    month,
  ]);
  return { bytesUsed: r.rows.length ? Number(r.rows[0].bytes_used) : 0, capBytes, month };
}

async function recordUsage(dbOrQuery, userId, bytes) {
  const q = asQuery(dbOrQuery);
  await q(
    'INSERT INTO upload_usage (id, user_id, month, bytes_used) VALUES ($1, $2, $3, $4) ON CONFLICT (user_id, month) DO UPDATE SET bytes_used = upload_usage.bytes_used + excluded.bytes_used',
    [crypto.randomUUID(), userId, monthKey(), bytes],
  );
}

async function statusFor(userId) {
  const row = (await db.query('SELECT * FROM users WHERE id = $1', [userId])).rows[0];
  const { bytesUsed, capBytes, month } = await getUsageAndCap(db, userId);
  return {
    supporterEnabled: SUPPORTER_ENABLED,
    isSupporter: effectiveSupporter(row),
    supporterUntil: row.supporter_until || null,
    supporterCancelled: row.supporter_cancelled === 1,
    monthlyCapBytes: capBytes,
    bytesUsedThisMonth: bytesUsed,
    month,
    perVideoCapBytes: PER_VIDEO_CAP,
    paymentsConnected: false,
  };
}

/** Guard for the three state-changing endpoints while the tier is off. */
function requireSupporterEnabled() {
  if (!SUPPORTER_ENABLED) {
    throw new ApiError(
      403,
      'supporter_disabled',
      'The Supporter tier is currently disabled. It will return once real billing is set up.',
    );
  }
}

router.get(
  '/status',
  authMiddleware,
  asyncHandler(async (req, res) => {
    res.json(await statusFor(req.user.id));
  }),
);

router.post(
  '/activate',
  authMiddleware,
  asyncHandler(async (req, res) => {
    requireSupporterEnabled();
    if (effectiveSupporter(req.user)) {
      return res.json({ status: await statusFor(req.user.id), note: SIMULATED_NOTE });
    }
    const now = Date.now();
    await db.query(
      'UPDATE users SET is_supporter = 1, supporter_until = $1, supporter_cancelled = 0 WHERE id = $2',
      [now + SESSION_TTL_MS, req.user.id],
    );
    res.json({ status: await statusFor(req.user.id), note: SIMULATED_NOTE });
  }),
);

router.post(
  '/cancel',
  authMiddleware,
  asyncHandler(async (req, res) => {
    requireSupporterEnabled();
    await db.query('UPDATE users SET supporter_cancelled = 1 WHERE id = $1', [req.user.id]);
    res.json({ status: await statusFor(req.user.id) });
  }),
);

router.post(
  '/resume',
  authMiddleware,
  asyncHandler(async (req, res) => {
    requireSupporterEnabled();
    await db.query('UPDATE users SET supporter_cancelled = 0 WHERE id = $1', [req.user.id]);
    res.json({ status: await statusFor(req.user.id) });
  }),
);

module.exports = router;
module.exports.getUsageAndCap = getUsageAndCap;
module.exports.recordUsage = recordUsage;
