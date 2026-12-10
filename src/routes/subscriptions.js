'use strict';

/**
 * Subscription routes (API.md Section 4.5). Mounted at /api/subscriptions.
 *
 * POST /:username, DELETE /:username, GET /me.
 * A NEW subscription notifies the channel owner (type `subscriber`).
 */

const express = require('express');
const db = require('../db');
const { authMiddleware, publicUser } = require('../auth');
const { ApiError, asyncHandler, createNotification } = require('../utils');

const router = express.Router();

async function loadUserByUsernameOr404(username) {
  const r = await db.query('SELECT * FROM users WHERE username_lower = $1', [
    String(username).toLowerCase(),
  ]);
  if (!r.rows.length) throw new ApiError(404, 'not_found', 'User not found');
  return r.rows[0];
}

async function subscribersCount(channelId) {
  const r = await db.query('SELECT COUNT(*) AS n FROM subscriptions WHERE channel_id = $1', [
    channelId,
  ]);
  return Number(r.rows[0].n);
}

router.post(
  '/:username',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const target = await loadUserByUsernameOr404(req.params.username);
    if (target.id === req.user.id) {
      throw new ApiError(400, 'validation', 'You cannot subscribe to yourself');
    }
    const existing = await db.query(
      'SELECT 1 FROM subscriptions WHERE subscriber_id = $1 AND channel_id = $2',
      [req.user.id, target.id],
    );
    if (existing.rows.length) {
      return res.json({ subscribed: true, subscribersCount: await subscribersCount(target.id) });
    }
    await db.transaction(async (q) => {
      await q(
        'INSERT INTO subscriptions (subscriber_id, channel_id, created_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
        [req.user.id, target.id, Date.now()],
      );
      await createNotification(q, {
        userId: target.id,
        type: 'subscriber',
        actorId: req.user.id,
        message: `${req.user.display_name} subscribed to you`,
      });
    });
    res.status(201).json({ subscribed: true, subscribersCount: await subscribersCount(target.id) });
  }),
);

router.delete(
  '/:username',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const target = await loadUserByUsernameOr404(req.params.username);
    await db.query('DELETE FROM subscriptions WHERE subscriber_id = $1 AND channel_id = $2', [
      req.user.id,
      target.id,
    ]);
    res.json({ subscribed: false, subscribersCount: await subscribersCount(target.id) });
  }),
);

router.get(
  '/me',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const r = await db.query(
      'SELECT u.* FROM subscriptions s JOIN users u ON u.id = s.channel_id WHERE s.subscriber_id = $1 ORDER BY s.created_at DESC, s.channel_id DESC',
      [req.user.id],
    );
    res.json({ channels: r.rows.map((row) => publicUser(row)) });
  }),
);

module.exports = router;
