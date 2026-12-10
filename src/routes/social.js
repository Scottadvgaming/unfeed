'use strict';

/**
 * Social routes (API.md Section 4.10). Mounted at /api.
 *
 * GET /people/search, POST /friends/request, POST /friends/respond,
 * GET /friends, DELETE /friends/:userId,
 * POST /conversations, GET /conversations,
 * GET /conversations/:id/messages, POST /conversations/:id/messages,
 * POST /conversations/:id/messages/share.
 *
 * Friend-only messaging is enforced SERVER-SIDE on every message path
 * (text, shared video, and — via the uploads flow — video files): no
 * accepted friendship, no message, ever (403 { code: 'not_friends' }).
 */

const express = require('express');
const crypto = require('crypto');
const db = require('../db');
const { authMiddleware, miniUser, publicUser } = require('../auth');
const {
  ApiError,
  asyncHandler,
  escapeLike,
  getStorage,
  createNotification,
} = require('../utils');
const { fetchVideoRow, toVideoJson, shapeVideoRows } = require('./videos');

const router = express.Router();

function toFriendshipJson(row) {
  return {
    id: row.id,
    requesterId: row.requester_id,
    addresseeId: row.addressee_id,
    status: row.status,
    createdAt: row.created_at,
  };
}

async function loadUserByUsernameOr404(username) {
  const r = await db.query('SELECT * FROM users WHERE username_lower = $1', [
    String(username).toLowerCase(),
  ]);
  if (!r.rows.length) throw new ApiError(404, 'not_found', 'User not found');
  return r.rows[0];
}

/** Any friendship row between the two users (either direction), or null. */
async function friendshipBetween(aId, bId) {
  const r = await db.query(
    'SELECT * FROM friendships WHERE (requester_id = $1 AND addressee_id = $2) OR (requester_id = $2 AND addressee_id = $1)',
    [aId, bId],
  );
  return r.rows[0] || null;
}

/** True iff an accepted friendship row exists in either direction. */
async function areFriends(aId, bId) {
  const r = await db.query(
    "SELECT 1 FROM friendships WHERE ((requester_id = $1 AND addressee_id = $2) OR (requester_id = $2 AND addressee_id = $1)) AND status = 'accepted'",
    [aId, bId],
  );
  return r.rows.length > 0;
}

function requireFriendsOrThrow(isFriends) {
  if (!isFriends) {
    throw new ApiError(403, 'not_friends', 'You must be friends to do this');
  }
}

async function loadConversationOr404(conversationId, meId) {
  const r = await db.query(
    'SELECT * FROM conversations WHERE id = $1 AND (user_a_id = $2 OR user_b_id = $2)',
    [conversationId, meId],
  );
  if (!r.rows.length) throw new ApiError(404, 'not_found', 'Conversation not found');
  return r.rows[0];
}

function otherParticipantId(conv, meId) {
  return conv.user_a_id === meId ? conv.user_b_id : conv.user_a_id;
}

/** Section 4.10 message JSON shape. */
async function toMessageJson(q, row, viewerId) {
  const sender = (await q('SELECT * FROM users WHERE id = $1', [row.sender_id])).rows[0];
  let video = null;
  if (row.kind === 'shared_video' && row.video_id) {
    const vRow = await fetchVideoRow(q, row.video_id);
    if (vRow) {
      const [shaped] = await shapeVideoRows(q, [vRow], viewerId);
      video = shaped;
    }
  }
  return {
    id: row.id,
    sender: miniUser(sender),
    kind: row.kind,
    body: row.body || null,
    video,
    fileUrl:
      row.kind === 'video_file' && row.file_key ? getStorage().publicUrl(row.file_key) : null,
    fileSize: row.file_size != null ? Number(row.file_size) : null,
    read: row.read === 1,
    createdAt: row.created_at,
  };
}

async function toConversationJson(conv, meId) {
  const q = db.query.bind(db);
  const otherId = otherParticipantId(conv, meId);
  const other = (await q('SELECT * FROM users WHERE id = $1', [otherId])).rows[0];
  const last = await q(
    'SELECT * FROM messages WHERE conversation_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1',
    [conv.id],
  );
  const unread = await q(
    'SELECT COUNT(*) AS n FROM messages WHERE conversation_id = $1 AND sender_id != $2 AND read = 0',
    [conv.id, meId],
  );
  return {
    id: conv.id,
    otherUser: miniUser(other),
    lastMessage: last.rows.length ? await toMessageJson(q, last.rows[0], meId) : null,
    unreadCount: Number(unread.rows[0].n),
    createdAt: conv.created_at,
  };
}

// ---------------------------------------------------------------- people search
router.get(
  '/people/search',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const qRaw = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (!qRaw) return res.json({ users: [] });
    const esc = escapeLike(qRaw);
    const r = await db.query(
      `SELECT * FROM users WHERE (lower(username) LIKE '%' || lower($1) || '%' ESCAPE '\\' OR lower(display_name) LIKE '%' || lower($1) || '%' ESCAPE '\\') AND id != $2 ORDER BY username ASC LIMIT 20`,
      [esc, req.user.id],
    );
    const users = [];
    for (const row of r.rows) {
      const fr = await friendshipBetween(req.user.id, row.id);
      let friendRequestStatus = 'none';
      let isFriend = false;
      if (fr) {
        if (fr.status === 'accepted') {
          isFriend = true;
          friendRequestStatus = 'accepted';
        } else if (fr.status === 'pending') {
          friendRequestStatus =
            fr.requester_id === req.user.id ? 'pending_outgoing' : 'pending_incoming';
        }
      }
      users.push({
        ...miniUser(row),
        isFriend,
        friendRequestStatus,
        allowFriendRequests: row.allow_friend_requests === 1,
      });
    }
    res.json({ users });
  }),
);

// ---------------------------------------------------------------- friend request
router.post(
  '/friends/request',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const { username } = req.body || {};
    if (typeof username !== 'string' || !username) {
      throw new ApiError(400, 'validation', 'username is required');
    }
    const target = await loadUserByUsernameOr404(username);
    if (target.id === req.user.id) {
      throw new ApiError(400, 'validation', 'You cannot friend yourself');
    }
    if (target.allow_friend_requests !== 1) {
      throw new ApiError(403, 'not_accepting_requests', 'This user is not accepting friend requests');
    }
    const existing = await friendshipBetween(req.user.id, target.id);
    if (existing) {
      throw new ApiError(409, 'conflict', 'A friend request already exists between you');
    }
    const id = crypto.randomUUID();
    const now = Date.now();
    await db.transaction(async (q) => {
      await q(
        'INSERT INTO friendships (id, requester_id, addressee_id, status, created_at) VALUES ($1, $2, $3, $4, $5)',
        [id, req.user.id, target.id, 'pending', now],
      );
      await createNotification(q, {
        userId: target.id,
        type: 'friend_request',
        actorId: req.user.id,
        message: `${req.user.display_name} sent you a friend request`,
      });
    });
    const row = (await db.query('SELECT * FROM friendships WHERE id = $1', [id])).rows[0];
    res.status(201).json({ friendship: toFriendshipJson(row) });
  }),
);

// ---------------------------------------------------------------- respond to a request
router.post(
  '/friends/respond',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const { friendshipId, accept } = req.body || {};
    if (typeof friendshipId !== 'string' || !friendshipId) {
      throw new ApiError(400, 'validation', 'friendshipId is required');
    }
    if (typeof accept !== 'boolean') {
      throw new ApiError(400, 'validation', 'accept must be a boolean');
    }
    const row = (
      await db.query('SELECT * FROM friendships WHERE id = $1 AND addressee_id = $2', [
        friendshipId,
        req.user.id,
      ])
    ).rows[0];
    if (!row) throw new ApiError(404, 'not_found', 'Friend request not found');
    if (row.status !== 'pending') {
      throw new ApiError(409, 'conflict', 'This friend request has already been answered');
    }
    const status = accept ? 'accepted' : 'declined';
    await db.transaction(async (q) => {
      await q('UPDATE friendships SET status = $1 WHERE id = $2', [status, row.id]);
      if (accept) {
        await createNotification(q, {
          userId: row.requester_id,
          type: 'friend_accepted',
          actorId: req.user.id,
          message: `${req.user.display_name} accepted your friend request`,
        });
      }
    });
    const updated = (await db.query('SELECT * FROM friendships WHERE id = $1', [row.id])).rows[0];
    res.json({ friendship: toFriendshipJson(updated) });
  }),
);

// ---------------------------------------------------------------- friends list
router.get(
  '/friends',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const me = req.user.id;
    const accepted = await db.query(
      `SELECT * FROM friendships WHERE (requester_id = $1 OR addressee_id = $1) AND status = 'accepted' ORDER BY created_at DESC`,
      [me],
    );
    const incoming = await db.query(
      `SELECT * FROM friendships WHERE addressee_id = $1 AND status = 'pending' ORDER BY created_at DESC`,
      [me],
    );
    const outgoing = await db.query(
      `SELECT * FROM friendships WHERE requester_id = $1 AND status = 'pending' ORDER BY created_at DESC`,
      [me],
    );
    const friends = [];
    for (const f of accepted.rows) {
      const otherId = f.requester_id === me ? f.addressee_id : f.requester_id;
      const u = (await db.query('SELECT * FROM users WHERE id = $1', [otherId])).rows[0];
      if (u) friends.push(publicUser(u));
    }
    const pendingIncoming = [];
    for (const f of incoming.rows) {
      const u = (await db.query('SELECT * FROM users WHERE id = $1', [f.requester_id])).rows[0];
      if (u) pendingIncoming.push({ friendship: toFriendshipJson(f), user: publicUser(u) });
    }
    const pendingOutgoing = [];
    for (const f of outgoing.rows) {
      const u = (await db.query('SELECT * FROM users WHERE id = $1', [f.addressee_id])).rows[0];
      if (u) pendingOutgoing.push({ friendship: toFriendshipJson(f), user: publicUser(u) });
    }
    res.json({ friends, pendingIncoming, pendingOutgoing });
  }),
);

// ---------------------------------------------------------------- unfriend
router.delete(
  '/friends/:userId',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const otherId = req.params.userId;
    await db.transaction(async (q) => {
      await q(
        'DELETE FROM friendships WHERE (requester_id = $1 AND addressee_id = $2) OR (requester_id = $2 AND addressee_id = $1)',
        [req.user.id, otherId],
      );
      const convs = await q(
        'SELECT id FROM conversations WHERE (user_a_id = $1 AND user_b_id = $2) OR (user_a_id = $2 AND user_b_id = $1)',
        [req.user.id, otherId],
      );
      for (const c of convs.rows) {
        await q('DELETE FROM messages WHERE conversation_id = $1', [c.id]);
        await q('DELETE FROM conversations WHERE id = $1', [c.id]);
      }
    });
    res.json({ ok: true });
  }),
);

// ---------------------------------------------------------------- get-or-create conversation
router.post(
  '/conversations',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const { username } = req.body || {};
    if (typeof username !== 'string' || !username) {
      throw new ApiError(400, 'validation', 'username is required');
    }
    const target = await loadUserByUsernameOr404(username);
    if (target.id === req.user.id) {
      throw new ApiError(400, 'validation', 'You cannot start a conversation with yourself');
    }
    requireFriendsOrThrow(await areFriends(req.user.id, target.id));
    const a = req.user.id < target.id ? req.user.id : target.id;
    const b = req.user.id < target.id ? target.id : req.user.id;
    const existing = (
      await db.query('SELECT * FROM conversations WHERE user_a_id = $1 AND user_b_id = $2', [a, b])
    ).rows[0];
    if (existing) {
      return res.json({ conversation: await toConversationJson(existing, req.user.id) });
    }
    const id = crypto.randomUUID();
    await db.query(
      'INSERT INTO conversations (id, user_a_id, user_b_id, created_at) VALUES ($1, $2, $3, $4)',
      [id, a, b, Date.now()],
    );
    const row = (await db.query('SELECT * FROM conversations WHERE id = $1', [id])).rows[0];
    res.status(201).json({ conversation: await toConversationJson(row, req.user.id) });
  }),
);

// ---------------------------------------------------------------- list conversations
router.get(
  '/conversations',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const r = await db.query(
      `SELECT c.*, (SELECT MAX(created_at) FROM messages m WHERE m.conversation_id = c.id) AS last_at
       FROM conversations c WHERE c.user_a_id = $1 OR c.user_b_id = $1
       ORDER BY last_at DESC NULLS LAST, c.created_at DESC`,
      [req.user.id],
    );
    const conversations = [];
    for (const row of r.rows) conversations.push(await toConversationJson(row, req.user.id));
    res.json({ conversations });
  }),
);

// ---------------------------------------------------------------- list messages
router.get(
  '/conversations/:id/messages',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const conv = await loadConversationOr404(req.params.id, req.user.id);
    let limit = parseInt(req.query.limit, 10);
    if (!Number.isFinite(limit) || limit <= 0) limit = 30;
    limit = Math.min(limit, 50);
    const before = typeof req.query.before === 'string' ? req.query.before : null;
    const params = [conv.id];
    let sql = 'SELECT * FROM messages WHERE conversation_id = $1';
    if (before) {
      const cur = await db.query('SELECT created_at FROM messages WHERE id = $1', [before]);
      if (cur.rows.length) {
        sql += ` AND (created_at, id) < ($${params.length + 1}, $${params.length + 2})`;
        params.push(cur.rows[0].created_at, before);
      }
    }
    sql += ` ORDER BY created_at DESC, id DESC LIMIT $${params.length + 1}`;
    params.push(limit + 1);
    const r = await db.query(sql, params);
    const hasMore = r.rows.length > limit;
    const rows = hasMore ? r.rows.slice(0, limit) : r.rows;
    // Reading the thread marks the other participant's messages as read.
    await db.query(
      'UPDATE messages SET read = 1 WHERE conversation_id = $1 AND sender_id != $2 AND read = 0',
      [conv.id, req.user.id],
    );
    const q = db.query.bind(db);
    const messages = [];
    for (const row of rows) messages.push(await toMessageJson(q, row, req.user.id));
    res.json({
      messages,
      nextCursor: hasMore ? rows[rows.length - 1].id : null,
    });
  }),
);

// ---------------------------------------------------------------- send a text message
router.post(
  '/conversations/:id/messages',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const conv = await loadConversationOr404(req.params.id, req.user.id);
    const otherId = otherParticipantId(conv, req.user.id);
    requireFriendsOrThrow(await areFriends(req.user.id, otherId));
    const kind = req.body ? req.body.kind : undefined;
    const body = req.body ? req.body.body : undefined;
    if (kind !== undefined && kind !== 'text') {
      throw new ApiError(400, 'validation', "kind must be 'text' for this endpoint");
    }
    if (typeof body !== 'string' || !body.trim() || body.length > 5000) {
      throw new ApiError(400, 'validation', 'body must be 1-5000 characters');
    }
    const id = crypto.randomUUID();
    await db.query(
      "INSERT INTO messages (id, conversation_id, sender_id, kind, body, created_at) VALUES ($1, $2, $3, 'text', $4, $5)",
      [id, conv.id, req.user.id, body, Date.now()],
    );
    const row = (await db.query('SELECT * FROM messages WHERE id = $1', [id])).rows[0];
    res.status(201).json({ message: await toMessageJson(db.query.bind(db), row, req.user.id) });
  }),
);

// ---------------------------------------------------------------- share a video in a conversation
router.post(
  '/conversations/:id/messages/share',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const conv = await loadConversationOr404(req.params.id, req.user.id);
    const otherId = otherParticipantId(conv, req.user.id);
    requireFriendsOrThrow(await areFriends(req.user.id, otherId));
    const videoId = req.body ? req.body.videoId : undefined;
    if (typeof videoId !== 'string' || !videoId) {
      throw new ApiError(400, 'validation', 'videoId is required');
    }
    const video = await fetchVideoRow(db.query.bind(db), videoId);
    if (!video) throw new ApiError(404, 'not_found', 'Video not found');
    const id = crypto.randomUUID();
    await db.query(
      "INSERT INTO messages (id, conversation_id, sender_id, kind, video_id, created_at) VALUES ($1, $2, $3, 'shared_video', $4, $5)",
      [id, conv.id, req.user.id, videoId, Date.now()],
    );
    const row = (await db.query('SELECT * FROM messages WHERE id = $1', [id])).rows[0];
    res.status(201).json({ message: await toMessageJson(db.query.bind(db), row, req.user.id) });
  }),
);

module.exports = router;
module.exports.areFriends = areFriends;
module.exports.friendshipBetween = friendshipBetween;
