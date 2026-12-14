# Unfeed — Standalone Build Contract (FROZEN)

This document is the single source of truth for the standalone rebuild of Unfeed.
Every subagent building a piece of `~/workspace/unfeed/` MUST read it and follow it
exactly. Do not invent different field names, routes, or semantics. If something
here is ambiguous, pick the simplest reading consistent with the rest of the doc
and note the choice in your final report.

## 0. What this is

Unfeed is a video-sharing platform. Prototype behavior (already proven in the Muse
space) is being rebuilt as a standalone, self-hostable Node.js app:

- Node.js + Express backend serving the API **and** the static frontend from one
  service. PostgreSQL for data (via `DATABASE_URL`). Video files in S3-compatible
  object storage (Cloudflare R2) with a local-disk fallback for development.
- Data starts EMPTY. No seeded users, videos, or test data in the shipped code.
- The existing Muse space (slug `social-media-platform`) is NOT to be touched.
- Do NOT create cloud accounts or spend money. Code and docs only.

## 1. Repo layout (who writes what)

```
~/workspace/unfeed/
  package.json            <- coordinator (deps: express, pg, bcryptjs,
                              @aws-sdk/client-s3, multer, cookie-parser)
  server.js               <- coordinator (entrypoint, mounts routers, static)
  .env.example            <- coordinator
  .gitignore              <- coordinator
  render.yaml             <- coordinator
  README.md               <- coordinator
  docs/API.md             <- this file
  src/
    db.js                 <- BACKEND agent
    auth.js               <- BACKEND agent
    utils.js              <- BACKEND agent
    storage.js            <- STORAGE agent
    upload.js             <- STORAGE agent
    routes/
      auth.js             <- BACKEND agent
      users.js            <- BACKEND agent
      videos.js           <- BACKEND agent (feed/watch/react/thumbnail/search;
                              NO upload endpoints)
      uploads.js          <- STORAGE agent (init/chunk/complete/status)
      comments.js         <- BACKEND agent
      subscriptions.js    <- BACKEND agent
      notifications.js    <- BACKEND agent
      social.js           <- BACKEND agent
      reports.js          <- BACKEND agent
      supporter.js        <- BACKEND agent
  public/
    index.html            <- FRONTEND agent
    css/style.css         <- FRONTEND agent
    js/app.js             <- FRONTEND agent (shell + hash router)
    js/api.js             <- FRONTEND agent (fetch wrapper)
    js/views.js           <- FRONTEND agent (all views; split further if needed,
                              e.g. js/feed.js js/watch.js js/social.js js/admin.js)
```

Rules: do not write files owned by another agent. Do not add new npm
dependencies beyond the ones listed without noting it in your report (and only
if genuinely needed — prefer Node built-ins: `crypto.randomUUID()`, `node:fs`,
`node:path`, `node:stream`).

## 2. Conventions

- **IDs:** TEXT primary keys, `crypto.randomUUID()`.
- **Timestamps:** INTEGER epoch milliseconds (UTC), generated in JS
  (`Date.now()`). Never use SQL `NOW()`.
- **Booleans:** INTEGER `0` / `1` in the database. API JSON uses real booleans.
- **JSON blobs:** TEXT columns holding JSON strings.
- **Money/bytes:** 1 GB = 1024^3 bytes (GiB). Free cap 3 GiB/month,
  Supporter cap 10 GiB/month, per-video cap 5 GiB.
- **Months:** UTC calendar month key `"YYYY-MM"` (e.g. `"2026-12"`).
- **Pagination:** cursor-based. `GET ...?cursor=<id>&limit=20` (limit default 20,
  max 50). Response: `{ "items": [...], "nextCursor": "<id>" | null }`.
  Ordering is `created_at DESC, id DESC` unless stated otherwise.
- **Errors:** HTTP status + JSON `{ "error": { "code": "snake_case", "message": "..." } }`.
  Codes: `validation`, `unauthorized`, `forbidden`, `not_found`, `conflict`,
  `too_large`, `monthly_cap_exceeded`, `internal`.
- **Auth:** session cookie `unfeed_session` (httpOnly, SameSite=Lax, Secure only
  when `NODE_ENV=production`, Path=/, Max-Age 30 days). Also accept
  `Authorization: Bearer <token>`. Token = `crypto.randomBytes(32).toString('hex')`.
  Sessions table stores the token's SHA-256 hex (never the raw token), `user_id`,
  `expires_at` (epoch ms), `created_at`. Sessions expire after 30 days or on
  logout (delete row + clear cookie).
- **Passwords:** bcryptjs, cost 12. Never return `password_hash` in any response.
- **Usernames:** 3–20 chars, `[a-zA-Z0-9_]` only. Case-insensitive uniqueness
  (store `username_lower`). Passwords: minimum 8 chars.
- **User JSON shape** (everywhere): `{ id, username, displayName, bio, location,
  website, accentColor, avatarUrl, bannerUrl, isSupporter, supporterUntil,
  isAdmin, allowFriendRequests, createdAt }`. `avatarUrl`/`bannerUrl` are null
  when unset. `displayName` defaults to `username`.
- **Video JSON shape:** `{ id, title, description, author: {id, username,
  displayName, avatarUrl, isSupporter}, thumbnailUrl, videoUrl, durationSeconds,
  views, likes, dislikes, myReaction (1|-1|0|null when logged out), commentsCount,
  commentsEnabled, createdAt }`.
- **Comment JSON shape:** `{ id, videoId, author: {...same mini shape...}, body,
  pinned, hidden, createdAt, canModerate, isOwn }`.
- **All caps/quotas, friend-only messaging, and moderation permissions are
  enforced SERVER-SIDE. Never trust the client.** Use parameterized queries
  everywhere.

## 3. Database schema (PostgreSQL)

```sql
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  username_lower TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  display_name TEXT NOT NULL,
  bio TEXT NOT NULL DEFAULT '',
  location TEXT NOT NULL DEFAULT '',
  website TEXT NOT NULL DEFAULT '',
  accent_color TEXT NOT NULL DEFAULT '#c6f135',
  avatar_key TEXT,
  banner_key TEXT,
  allow_friend_requests INTEGER NOT NULL DEFAULT 1,
  is_admin INTEGER NOT NULL DEFAULT 0,
  is_supporter INTEGER NOT NULL DEFAULT 0,
  supporter_until INTEGER,
  supporter_cancelled INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,              -- sha256 hex of token
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS videos (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  file_key TEXT NOT NULL,
  file_size INTEGER NOT NULL,
  mime TEXT NOT NULL,
  duration_seconds INTEGER,
  thumbnail_key TEXT,
  comments_enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE TABLE IF NOT EXISTS video_views (
  video_id TEXT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (video_id, user_id)  -- at most 1 view per account per video
);
CREATE TABLE IF NOT EXISTS reactions (
  video_id TEXT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  value INTEGER NOT NULL,          -- 1 like, -1 dislike
  created_at INTEGER NOT NULL,
  PRIMARY KEY (video_id, user_id)
);
CREATE TABLE IF NOT EXISTS comments (
  id TEXT PRIMARY KEY,
  video_id TEXT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0,
  hidden INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE TABLE IF NOT EXISTS moderators (
  channel_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  moderator_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (channel_user_id, moderator_user_id)
);
CREATE TABLE IF NOT EXISTS channel_bans (
  channel_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  banned_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (channel_user_id, banned_user_id)
);
CREATE TABLE IF NOT EXISTS subscriptions (
  subscriber_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (subscriber_id, channel_id)
);
CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type TEXT NOT NULL,              -- upload | subscriber | comment |
                                   -- friend_request | friend_accepted
  actor_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  video_id TEXT REFERENCES videos(id) ON DELETE CASCADE,
  comment_id TEXT REFERENCES comments(id) ON DELETE CASCADE,
  message TEXT NOT NULL DEFAULT '',
  read INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS reports (
  id TEXT PRIMARY KEY,
  reporter_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target_type TEXT NOT NULL,       -- 'video' | 'comment'
  target_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  details TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open',  -- open | resolved | dismissed
  snapshot_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  resolved_by TEXT REFERENCES users(id) ON DELETE SET NULL
);
CREATE TABLE IF NOT EXISTS friendships (
  id TEXT PRIMARY KEY,
  requester_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  addressee_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending',  -- pending | accepted | declined
  created_at INTEGER NOT NULL,
  UNIQUE (requester_id, addressee_id)
);
CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  user_a_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_b_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  UNIQUE (user_a_id, user_b_id)   -- store ordered: user_a_id < user_b_id
);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  sender_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,              -- text | shared_video | video_file
  body TEXT,
  video_id TEXT REFERENCES videos(id) ON DELETE SET NULL,
  file_key TEXT,
  file_size INTEGER,
  read INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS upload_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  filename TEXT NOT NULL,
  mime TEXT NOT NULL,
  total_size INTEGER NOT NULL,
  chunk_size INTEGER NOT NULL,
  chunks_total INTEGER NOT NULL,
  chunks_received INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',  -- pending | complete | aborted
  purpose TEXT NOT NULL DEFAULT 'video',   -- video | dm_video
  conversation_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS upload_usage (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  month TEXT NOT NULL,             -- 'YYYY-MM' UTC
  bytes_used INTEGER NOT NULL DEFAULT 0,
  UNIQUE (user_id, month)
);
CREATE TABLE IF NOT EXISTS search_terms (
  term TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_videos_created ON videos(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_videos_user ON videos(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_comments_video ON comments(video_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id, created_at DESC);
```

Notes:
- `db.js` runs this schema (idempotent) on startup. `db.js` exports `query(text, params)`
  returning `{ rows, rowCount }` (pg-compatible shape) and a `getClient()`/transaction
  helper if needed. Keep all SQL in `src/` (routes call `db.query`).
- First account ever created (`users` table empty at signup) gets `is_admin = 1`.
- Effective Supporter: `is_supporter = 1 AND supporter_until IS NOT NULL AND
  supporter_until > Date.now()`. Compute on read (do not rely on a cron).
  Cancel sets `supporter_cancelled = 1` but the tier stays active until
  `supporter_until`. Resume sets `supporter_cancelled = 0`.

## 4. API routes

Base: `/api`. JSON in/out unless noted (multipart for single-file image uploads,
raw `application/octet-stream` for video chunks). `auth` = session required.
`admin` = session + `is_admin = 1`.

### 4.1 Auth — `src/routes/auth.js`

- `POST /api/auth/signup` `{ username, password }` → `201 { user }` + session
  cookie. Validate username/password rules (Section 2). `409 conflict` if the
  username (case-insensitive) is taken. First-ever account gets `is_admin = 1`.
- `POST /api/auth/login` `{ username, password }` → `200 { user }` + cookie.
  `401 unauthorized` on bad credentials (same message for unknown user / wrong
  password).
- `POST /api/auth/logout` (auth) → `200 { ok: true }`, delete session row, clear
  cookie.
- `GET /api/auth/me` (auth) → `200 { user }`.

### 4.2 Users / profiles — `src/routes/users.js`

- `GET /api/users/:username` → `200 { user, subscribersCount, videosCount,
  totalViews, totalLikes, isSubscribed (bool|null when logged out),
  isFriend, friendRequestStatus ('none'|'pending'|'accepted'|null),
  allowFriendRequests }`. `404` if unknown. `totalViews` = count of
  `video_views` rows across the user's videos; `totalLikes` = count of
  `reactions` with value 1 across the user's videos.
- `GET /api/users/:username/videos?cursor&limit` → feed-shaped page of that
  user's videos, newest first (same video JSON shape as Section 2).
- `PATCH /api/users/me` (auth) `{ displayName?, bio?, location?, website?,
  accentColor?, allowFriendRequests? }` → `200 { user }`. `username` may also be
  changed via `{ username }` — validate the same rules and uniqueness
  (case-insensitive); on conflict `409`.
- `POST /api/users/me/avatar` (auth, multipart field `file`, image/*, ≤ 5 MB)
  → `200 { avatarUrl }`. Stores via `storage.putObject('avatars/<userId>/<uuid>-<name>')`.
- `POST /api/users/me/banner` — same, key prefix `banners/`.
- `DELETE /api/users/me/avatar` / `DELETE /api/users/me/banner` (auth) → clear
  (delete object + null the key).
- Moderators (channel = the authenticated user):
  - `GET /api/channels/me/moderators` (auth) → `{ moderators: [user, ...] }`.
  - `POST /api/channels/me/moderators` (auth) `{ username }` → `201 { moderator }`.
    Cannot add yourself. `409` if already a moderator.
  - `DELETE /api/channels/me/moderators/:userId` (auth) → `200 { ok: true }`.
  - `GET /api/channels/me/bans` (auth) → `{ bans: [user, ...] }`.
  - `DELETE /api/channels/me/bans/:userId` (auth) → unban, `200 { ok: true }`.
    (Banning itself is `POST /api/comments/:id/ban`, Section 4.4.)

### 4.3 Videos — `src/routes/videos.js` (no upload endpoints; see 4.8)

- `GET /api/videos?cursor&limit` → home feed, newest first, all non-deleted
  videos. Video JSON shape (Section 2). `views` = count of `video_views`;
  `likes`/`dislikes` = counts of `reactions`; `commentsCount` = count of
  non-deleted comments.
- `GET /api/videos/search?q=...` → `{ videos: [...], popularSearches: [string x8] }`.
  Matches `title`/`description` containing ALL space-separated words
  (case-insensitive). Record the term in `search_terms` (only when `q` trimmed
  length ≥ 2): upsert `count + 1`. `popularSearches` = top 8 terms by count.
  When `q` is empty, `videos` is `[]` and only `popularSearches` is returned.
- `GET /api/videos/most-viewed?cursor&limit` → videos ordered by views DESC,
  then `created_at DESC`.
- `GET /api/videos/related?q=...` → videos matching the search words (same
  matching as search), ordered by views DESC. (Simple list, NOT personalized.)
- `GET /api/feed/subscriptions` (auth) → newest-first videos from channels the
  user subscribes to.
- `GET /api/videos/:id` → one video (same shape). `404` if missing/deleted.
- `POST /api/videos/:id/view` (auth) → `200 { views }`. Idempotent:
  `INSERT ... ON CONFLICT DO NOTHING`. Anonymous users may watch but do not
  count — the frontend only calls this when logged in.
- `POST /api/videos/:id/react` (auth) `{ value: 1 | -1 | 0 }` → `200 { likes,
  dislikes, myReaction }`. `0` removes the reaction. Upsert on
  `(video_id, user_id)`.
- `PATCH /api/videos/:id` (auth, owner only) `{ title?, description?,
  commentsEnabled? }` → `200 { video }`.
- `DELETE /api/videos/:id` (auth, owner only) → `200 { ok: true }`. Soft-delete
  the row (`deleted_at`), delete the video file + thumbnail from storage,
  delete its comments. Monthly upload usage is NOT refunded.
- `POST /api/videos/:id/thumbnail` (auth, owner only, multipart field `file`,
  image/*, ≤ 5 MB) → `200 { thumbnailUrl }`. Replaces any existing thumbnail
  (delete the old object).
- `DELETE /api/videos/:id/thumbnail` (auth, owner only) → `200 { thumbnailUrl: null }`.

### 4.4 Comments — `src/routes/comments.js`

- `GET /api/videos/:id/comments?cursor&limit` → newest first, but `pinned = 1`
  comments come first (still newest-first within each group). Visibility:
  regular viewers see only comments with `hidden = 0` whose author is NOT
  banned on that channel; the video owner and channel moderators see ALL
  comments (with `hidden`/`pinned` flags exposed). Deleted comments never
  appear. `404` if the video is missing/deleted.
- `POST /api/videos/:id/comments` (auth) `{ body }` (1–1000 chars) → `201
  { comment }`. `403 forbidden` if `comments_enabled = 0` on the video, or if
  the commenter is banned on that channel. On success, create a notification
  (type `comment`) for the video owner unless the commenter IS the owner.
- `DELETE /api/comments/:id` (auth) — allowed for: the comment author, the
  video owner, or a moderator of that channel. Soft-delete (`deleted_at`).
- `POST /api/comments/:id/pin` (auth, owner or moderator) `{ pinned: bool }`
  → `200 { comment }`.
- `POST /api/comments/:id/hide` (auth, owner or moderator) `{ hidden: bool }`
  → `200 { comment }`.
- `POST /api/comments/:id/ban` (auth, owner or moderator) → bans the comment
  author from the channel (`channel_bans` upsert) and hides that author's past
  comments on the channel (they become invisible to regular viewers via the
  listing rule; do NOT flip their `hidden` flags). `200 { ok: true }`. Cannot
  ban the channel owner or yourself.
- `POST /api/comments/:id/make-moderator` (auth, channel owner only) → adds the
  comment author as a channel moderator. `200 { ok: true }`.
- `POST /api/comments/:id/report` (auth) `{ reason, details? }` → creates a
  report (see 4.7). `201 { report }`.

### 4.5 Subscriptions — `src/routes/subscriptions.js`

- `POST /api/subscriptions/:username` (auth) → `201 { subscribed: true,
  subscribersCount }`. Cannot subscribe to yourself (`400`). Idempotent
  (already-subscribed → `200`). On a NEW subscription, notify the channel owner
  (type `subscriber`).
- `DELETE /api/subscriptions/:username` (auth) → `200 { subscribed: false,
  subscribersCount }`.
- `GET /api/subscriptions/me` (auth) → `{ channels: [user, ...] }` (newest
  subscriptions first).

### 4.6 Notifications — `src/routes/notifications.js`

- `GET /api/notifications?cursor&limit` (auth) → `{ notifications: [...],
  unreadCount, nextCursor }`, newest first. Notification JSON:
  `{ id, type, actor: {mini user shape}|null, videoId, commentId, message,
  read, createdAt }`.
- `POST /api/notifications/read-all` (auth) → `200 { unreadCount: 0 }`.
- Created server-side at: video upload completes → one `upload` notification
  per subscriber of the uploader (message: "<displayName> uploaded <title>");
  new subscription → `subscriber` notification to the channel owner; new
  comment → `comment` notification to the video owner (not when the commenter
  is the owner); friend request → `friend_request` to the addressee; request
  accepted → `friend_accepted` to the requester.

### 4.7 Reports — `src/routes/reports.js`

- `POST /api/videos/:id/report` (auth) `{ reason, details? }` → `201 { report }`.
  Reasons (client offers these; server accepts any non-empty string):
  `spam`, `harassment`, `violence`, `sexual`, `misinformation`, `other`.
  Snapshot stored: `{ title, authorUsername, thumbnailUrl }`.
- `POST /api/comments/:id/report` (auth) — same; snapshot:
  `{ body, authorUsername, videoId, videoTitle }`.
- `GET /api/admin/reports?status=open|resolved|dismissed&cursor&limit`
  (auth + admin) → `{ reports: [...], counts: { open, resolved, dismissed },
  nextCursor }`, newest first. Report JSON: `{ id, reporter: {mini user},
  targetType, targetId, reason, details, status, snapshot, createdAt,
  resolvedAt, resolvedBy }`.
- `PATCH /api/admin/reports/:id` (auth + admin) `{ status: 'resolved' |
  'dismissed' | 'open' }` → `200 { report }`. Sets `resolved_at`/`resolved_by`
  when leaving `open`.
- `POST /api/admin/reports/:id/delete-content` (auth + admin) → deletes the
  reported video (same effects as owner delete, but by admin) or soft-deletes
  the reported comment, then sets the report `resolved`. `200 { ok: true }`.
  If the content is already gone, still resolves the report.

### 4.8 Uploads (chunked) — `src/routes/uploads.js` + `src/upload.js`

Chunk size is **4 MiB** (`4 * 1024 * 1024`). Per-video cap **5 GiB**.
Monthly caps: free **3 GiB/month**, Supporter **10 GiB/month** (see 4.9).

- `POST /api/uploads/init` (auth) `{ filename, mime, totalSize,
  purpose: 'video' | 'dm_video', conversationId? }` →
  `201 { uploadId, chunkSize: 4194304, chunksTotal }`.
  Validation: `mime` must be `video/mp4`, `video/webm`, or `video/quicktime`;
  `totalSize` must be `> 0` and `≤ 5 GiB` (`413 too_large` otherwise);
  `purpose: 'dm_video'` requires `conversationId` of a conversation the user
  is in; monthly cap check: current month `bytes_used + totalSize` must be
  `≤` the user's cap, else `402`/`403 { error: { code: 'monthly_cap_exceeded',
  message, resetDate } }` where `resetDate` = ISO date of the 1st of next
  month (UTC). Creates an `upload_sessions` row (status `pending`).
- `POST /api/uploads/:uploadId/chunk/:index` (auth, owner of the session only)
  — raw `application/octet-stream` body. `index` is 0-based and must be
  `< chunksTotal`. Body length must equal `chunkSize` except for the last chunk
  (which may be shorter) — otherwise `400`. Stores the chunk (see `src/upload.js`).
  Response `200 { received: <chunks_received_count> }`. Re-sending an already
  received chunk overwrites it idempotently (do not double-count).
- `GET /api/uploads/:uploadId/status` (auth, owner) →
  `{ uploadId, chunksTotal, chunksReceived, receivedIndexes: [int, ...] }`
  (for resume).
- `POST /api/uploads/:uploadId/complete` (auth, owner) — body depends on purpose:
  - `purpose: 'video'`: `{ title, description? }` → assembles chunks in order,
    stores the assembled file via `storage.putObject`, creates the `videos`
    row, records `totalSize` into `upload_usage` for the current month
    (upsert `bytes_used + totalSize`), marks the session `complete`, deletes
    temp chunks, notifies the uploader's subscribers (type `upload`).
    `201 { video }`. Re-check the monthly cap at complete time; if the cap
    would now be exceeded, `403 monthly_cap_exceeded` and do NOT create the
    video (clean up temp chunks).
  - `purpose: 'dm_video'`: `{ }` (conversationId was given at init) →
    assembles + stores the file, creates a `messages` row
    (`kind: 'video_file'`, `file_key`, `file_size: totalSize`), records usage
    the same way. `201 { message }`. Server MUST re-check that the sender and
    the other participant are still friends (accepted friendship), else `403`.
- `POST /api/uploads/:uploadId/abort` (auth, owner) → deletes temp chunks,
  marks session `aborted`. `200 { ok: true }`.
- `src/upload.js` responsibilities: temp chunk directory management
  (`<STORAGE_LOCAL_DIR>/tmp/chunks/<uploadId>/` or `os.tmpdir()`), writing
  chunks, verifying all chunks present at complete, streaming assembly
  (never load a whole multi-GB file into memory), cleaning up on complete/abort.

### 4.9 Supporter — `src/routes/supporter.js`

**Disabled by default.** The Supporter tier is behind the `SUPPORTER_ENABLED`
flag (`src/utils.js`, env `SUPPORTER_ENABLED`; default `false`) until real
Stripe billing is wired. While disabled, `effectiveSupporter()` returns
false for everyone (so no badge is ever emitted and the monthly cap is the
free 3 GiB for all accounts), `GET /status` reports `supporterEnabled: false`,
and the three POST endpoints below return `403 supporter_disabled`. The
frontend hides the Supporter menu entry and panel while the flag is off.
To re-enable: set `SUPPORTER_ENABLED=true` and redeploy — only once the
Stripe product/price + checkout webhook (flipping `is_supporter`) exist.

- `GET /api/supporter/status` (auth) → `{ supporterEnabled, isSupporter, supporterUntil,
  supporterCancelled, monthlyCapBytes, bytesUsedThisMonth, month,
  perVideoCapBytes, paymentsConnected: false }`.
  `monthlyCapBytes` = 10 GiB if effectively Supporter else 3 GiB.
  `perVideoCapBytes` = 5 GiB.
- `POST /api/supporter/activate` (auth) → SIMULATED (no real payment):
  sets `is_supporter = 1`, `supporter_until = now + 30 days`,
  `supporter_cancelled = 0`. `200 { status, note: "Payments aren't connected
  yet — this is a simulated subscription. Real billing via Stripe comes later." }`.
  If already effectively Supporter, returns the current status (`200`).
- `POST /api/supporter/cancel` (auth) → sets `supporter_cancelled = 1`.
  Tier stays active until `supporter_until`. `200 { status }`.
- `POST /api/supporter/resume` (auth) → sets `supporter_cancelled = 0`.
  `200 { status }`.

### 4.10 Social — `src/routes/social.js`

Friendship model: `friendships` rows are directional (requester → addressee).
Two users are friends iff a row exists with `status = 'accepted'` in either
direction. Conversations store the pair ordered (`user_a_id < user_b_id`).

- `GET /api/people/search?q=` (auth) → `{ users: [...] }`, matching
  `username` or `display_name` containing `q` (case-insensitive), excluding
  self, max 20. Each entry: mini user shape + `isFriend`,
  `friendRequestStatus` (`'none' | 'pending_incoming' | 'pending_outgoing' |
  'accepted'`), `allowFriendRequests`.
- `POST /api/friends/request` (auth) `{ username }` → `201 { friendship }`.
  Rules (server-enforced): target must exist; cannot friend yourself; if the
  target has `allow_friend_requests = 0` → `403 { code: 'not_accepting_requests' }`;
  if a row already exists in either direction → `409 conflict` (return the
  existing friendship). Creates a notification (type `friend_request`) for the
  addressee.
- `POST /api/friends/respond` (auth) `{ friendshipId, accept: bool }` → the
  addressee only. Accept → status `accepted` + notification type
  `friend_accepted` to the requester. Decline → status `declined`.
  `200 { friendship }`.
- `GET /api/friends` (auth) → `{ friends: [user...], pendingIncoming:
  [{ friendship, user }...], pendingOutgoing: [{ friendship, user }...] }`.
- `DELETE /api/friends/:userId` (auth) → removes any friendship row between the
  two users (either direction) and deletes their conversation + messages.
  `200 { ok: true }`.
- `POST /api/conversations` (auth) `{ username }` → get-or-create a conversation
  with that user. REQUIRES an accepted friendship, else `403
  { code: 'not_friends' }`. `201 { conversation }` (or `200` if it existed).
  Conversation JSON: `{ id, otherUser: {mini user}, lastMessage: {…}|null,
  unreadCount, createdAt }`.
- `GET /api/conversations` (auth) → `{ conversations: [...] }`, most recently
  active first (by last message time, then `created_at`).
- `GET /api/conversations/:id/messages?before=<messageId>&limit=30` (auth,
  participant only) → `{ messages: [...], nextCursor }`, newest first
  (frontend displays oldest→newest). Calling this marks messages from the
  other participant as read. Message JSON: `{ id, sender: {mini user}, kind,
  body, video: {video shape}|null, fileUrl, fileSize, read, createdAt }`.
  `fileUrl` for `video_file` messages comes from `storage.publicUrl(file_key)`.
- `POST /api/conversations/:id/messages` (auth, participant only)
  `{ kind: 'text', body }` → `201 { message }`. **Server MUST verify an
  accepted friendship exists between the participants; otherwise `403
  { code: 'not_friends' }`.** This applies to texts, shared videos, and video
  files — no messaging without an accepted friend request, ever.
- `POST /api/conversations/:id/messages/share` (auth, participant only)
  `{ videoId }` → creates a `kind: 'shared_video'` message. Same friendship
  check. `201 { message }`.
- DM video files go through the chunked upload flow (Section 4.8,
  `purpose: 'dm_video'`), NOT through a direct message endpoint.

### 4.11 Playlists — `src/routes/playlists.js`

Any logged-in user can create playlists containing ANY user's videos.
Tables: `playlists (id, owner_id, title, description, visibility
'public'|'private', created_at, updated_at)` and `playlist_items
(playlist_id, video_id, position, added_at, added_by)`, PK
`(playlist_id, video_id)`. Title 1–100 chars, description ≤1000, max 200
playlists/user, max 1000 items/playlist. Soft-deleted videos are filtered
out of counts, thumbnails and items (and pruned on reorder). Private
playlists read as 404 to everyone but the owner; all mutations are
owner-only (403 otherwise). Summary shape: `{ id, title, description,
visibility, owner (mini user), videoCount, thumbnailUrl, isOwner,
createdAt, updatedAt }` (videoCount/thumbnail ignore deleted videos).

- `POST /api/playlists` (auth) `{ title, description?, visibility? }`
  (visibility defaults `public`) → `201 { playlist }`.
- `GET /api/playlists/mine` (auth) → `{ playlists: [summary] }`, newest
  updated first. Optional `?videoId=` adds `containsVideo` to each summary
  (save-picker).
- `GET /api/playlists/user/:username` (optional auth) → that user's public
  playlists; the owner also sees their private ones.
- `GET /api/playlists/:id` (optional auth) → `{ playlist: summary + items }`
  where items are `[{ position, addedAt, addedBy, video }]` in playlist
  order, `video` in the Section 2 video shape.
- `PATCH /api/playlists/:id` (owner) `{ title?, description?, visibility? }`
  → `{ playlist }`.
- `DELETE /api/playlists/:id` (owner) → `{ ok: true }` (items cascade;
  videos are untouched).
- `POST /api/playlists/:id/items` (owner) `{ video_id }` (or `videoId`) →
  appends at the end, `201 { ok, videoId, position }`; duplicate →
  `409 conflict`; unknown/deleted video → 404.
- `PATCH /api/playlists/:id/items/order` (owner) `{ video_ids: [...] }`
  (or `videoIds`) → reorders; the list must contain every (non-deleted)
  item exactly once, else 400.
- `DELETE /api/playlists/:id/items/:videoId` (owner) → `{ ok: true }`;
  not in playlist → 404.

Frontend: Save button on the watch page and video cards opens a picker
(checkbox per own playlist + inline create); profiles get a Playlists tab;
`#/playlist/:id` is the playlist page (owner controls: edit, visibility
toggle, delete, remove, up/down reorder); "Play all" opens
`#/watch/<id>?list=<playlistId>`, which shows the queue position and
advances to the next video on `ended` (user-started queue only — still no
algorithmic autoplay-next).

### 4.12 DMCA — `src/routes/dmca.js`

Public copyright takedown / counter-notice intake. Table:
`dmca_requests (id, type 'takedown'|'counter_notice', name, company,
email, work_description, infringing_urls, good_faith, accuracy, signature,
status 'new'|'reviewed'|'actioned'|'rejected', created_at,
reviewed_at)`. Requests are stored and reviewed in the admin panel only;
no email is sent and no contact address appears in code or the frontend.

- `POST /api/dmca` (public, no account; rate limit 5/hour/IP → 429)
  `{ type?, name, company?, email, workDescription, infringingUrls,
  goodFaith: true, accuracy: true, signature }` — `infringingUrls` is one
  URL per line (1–50). Validates required fields, email format, and both
  statements → `201 { ok, id }`.
- `GET /api/dmca/admin?status=` (admin) → `{ requests, counts }`, newest
  first (max 100).
- `PATCH /api/dmca/admin/:id` (admin) `{ status }` → `{ request }`.
- `POST /api/dmca/admin/videos/:videoId/delete` (admin) → `{ ok: true }`;
  soft-deletes the video, deletes its comments, and purges the video +
  thumbnail objects from storage (same purge as reports delete-content).

Frontend: `#/dmca` form + repeat-infringer/counter-notice policy text
(linked from the footer, account menu, and a Copyright button on the
watch page that prefills the video URL); `#/admin/dmca` admin list with
status actions and per-URL open/delete-video buttons.

### 4.13 Media serving

- `GET /media/*` — serves local-disk stored files (only when
  `STORAGE_DRIVER=local`). Express static over `STORAGE_LOCAL_DIR`, with the
  key as the path. Do NOT serve anything outside that directory.
- When `STORAGE_DRIVER=r2`, `storage.publicUrl(key)` returns
  `${R2_PUBLIC_URL}/${key}` (R2_PUBLIC_URL is the public/custom-domain base,
  e.g. `https://pub-<id>.r2.dev` or `https://media.unfeed.tv`).

## 5. Storage — `src/storage.js` (STORAGE agent)

Export these functions (exact names):
- `initStorage()` — called once at server start; validates env for the chosen
  driver; creates the local directory if needed.
- `putObject(key, readableStream, mime)` → `Promise<void>` — R2: S3
  `PutObjectCommand` via `@aws-sdk/client-s3` with endpoint
  `https://<R2_ACCOUNT_ID>.r2.cloudflarestorage.com`, region `auto`,
  credentials from env. Local: stream to `<STORAGE_LOCAL_DIR>/<key>`
  (create parent dirs).
- `getObjectStream(key)` → `Promise<Readable>` (used by `GET /media/*` on
  local driver; on R2 the public URL is used instead, but implement it anyway
  via S3 `GetObjectCommand`).
- `deleteObject(key)` → `Promise<void>` (ignore not-found).
- `publicUrl(key)` → `string` — local: `/media/<key>`; R2:
  `${R2_PUBLIC_URL}/${key}` (throw a clear error at startup if
  `STORAGE_DRIVER=r2` and `R2_PUBLIC_URL` is missing).
- `driver()` → `'local' | 'r2'`.

Env vars (see also Section 7): `STORAGE_DRIVER` (`local` | `r2`; default:
`r2` if all four `R2_*` vars are set, else `local`), `STORAGE_LOCAL_DIR`
(default `./data/media`), `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`,
`R2_SECRET_ACCESS_KEY`, `R2_BUCKET_NAME`, `R2_PUBLIC_URL`.

## 6. Frontend — `public/` (FRONTEND agent)

Vanilla JS SPA (no build step, no framework). `index.html` is a shell;
`js/app.js` owns hash routing; `js/api.js` is a small fetch wrapper
(`api.get/post/patch/del`, JSON, credentials included, 401 → redirect to
`#/login`); views in `js/views.js` (split into more files if it gets unwieldy:
`js/feed.js`, `js/watch.js`, `js/profile.js`, `js/social.js`, `js/admin.js`,
`js/upload.js`).

Routes (hash): `#/` home feed · `#/most-viewed` · `#/subscriptions` ·
`#/search?q=...` · `#/watch/<videoId>` · `#/profile/<username>` ·
`#/social` (friends + conversations; `#/social/<conversationId>` for a thread) ·
`#/you` (own profile + settings) · `#/admin/reports` (admin only) ·
`#/login` · `#/signup`.

Must implement (all against the API in Section 4):
- Auth screens (sign up / log in / log out). Minimal copy, no explainer text.
- Home feed: newest-first video cards, "Load more" button (NO infinite scroll).
- Search bar + popular searches; Most viewed list; Related-to-search list.
- Watch page: `<video controls>` with a fullscreen button in the **bottom-right**
  of the player, like/dislike segmented pill, Share panel (send to a friend
  OR copy share text, with a manual-copy fallback when clipboard is blocked),
  description box, channel row, per-video comments (count, composer,
  newest-first, load-more button, delete own comments; owner/mod tools:
  pin, hide/unhide, delete, ban, make-moderator; report button on video and
  on each comment).
- Upload: file picker (MP4/WebM/MOV), chunked upload with progress bar
  (4 MiB chunks, resume via `/status`), title/description, custom thumbnail
  picker, usage meter showing this month's used/cap, cap errors shown plainly.
  After upload, video appears in the feed.
- Profiles: photo, banner, display name, username (editable), bio, location,
  website, accent color (color input). Profile page: videos, views, likes.
  Tapping an author name anywhere opens their profile. Own profile has a
  Moderators tab (add by username, remove, banned list with Unban) and an
  Edit profile dialog.
- Subscriptions: subscribe buttons (profiles + watch pages) with counts;
  Subscriptions feed (subscribed channels only, newest first).
- Notifications: bell in the header with unread badge; panel listing
  notifications; mark-all-read; clicking one opens the relevant video/profile.
- Social tab: people search, incoming/outgoing friend requests (accept/decline),
  friends list, conversations with unread badges; thread view with text composer,
  share-a-video picker, send-video-file (chunked upload); Message buttons only
  appear for friends; "Not accepting requests" state when the other user has
  requests off. "Allow friend requests" toggle in the Social tab AND in Edit
  profile.
- Supporter panel (from the account menu): status, $5/month, usage meter,
  Activate / Cancel / Resume buttons, and the text "Payments aren't connected
  yet — activating Supporter is simulated and doesn't charge you."
- Supporter badge: gold heart reading "Supporter" beside the name everywhere
  a name appears (feed cards, watch page, profiles, comments, Social/friends,
  DMs, notifications, account menu). Compact heart-disc version in tight rows.
  Only while the tier is effectively active.
- Admin Reports view (`#/admin/reports`, admin only): filters
  open/resolved/dismissed, content snapshots, Resolve / Dismiss / Reopen /
  Delete content actions.
- Bottom tabs (mobile, exactly, in this order): **Home, Most Viewed, +, Social,
  You**. The `+` opens the upload dialog. Desktop: slim navigation rail with
  the same destinations + search.
- **UI identity — UNIQUE, not a YouTube clone.** Ledger style: moss-paper
  background, signal-lime accents, stacked-bars logo with italic serif
  "unfeed" wordmark, serif video titles, mono timestamps, slim rail on
  desktop, squared mono search field, bordered tabs, framed cards with hard
  offset shadows, duration tags, author rows under dashed rules. No YouTube
  logo or branding anywhere. Do NOT explain the site to itself — no
  marketing/explainer copy anywhere on the site.
- Video playback: use `storage.publicUrl` (`videoUrl` from the API). The
  fullscreen button must call the Fullscreen API on the player wrapper and
  fall back to an in-page expanded player when fullscreen is unavailable.
- Views: call `POST /api/videos/:id/view` once per watch-page open (logged in).

## 7. Environment variables (complete list)

```
PORT=3000
NODE_ENV=development              # production on Render
DATABASE_URL=postgres://unfeed:unfeed_dev@localhost:5432/unfeed_dev
SESSION_SECRET=<random string>    # signs session cookies (generate one)
STORAGE_DRIVER=local              # local | r2
STORAGE_LOCAL_DIR=./data/media
R2_ACCOUNT_ID=
R2_ACCESS_KEY_ID=
R2_SECRET_ACCESS_KEY=
R2_BUCKET_NAME=
R2_PUBLIC_URL=                    # e.g. https://media.unfeed.tv
```

- `server.js` must fail fast with a clear message if `DATABASE_URL` is missing
  (except that `npm run dev` may default to a local SQLite file ONLY for local
  development — see note below).
- **Local-dev database:** production path is PostgreSQL. For local development
  ONLY, a SQLite fallback is acceptable (Node 24 built-in `node:sqlite`) so the
  app can run without a local Postgres install. If you implement it, keep it
  strictly in `src/db.js` behind the same `query()` interface, with the SQLite
  schema mirroring the Postgres schema (same table/column names; adapt types:
  `TEXT` PKs, `INTEGER` everywhere, no `SERIAL`, no `NOW()`). The shipped
  default for local dev should be the SQLite file `./data/unfeed.db` when
  `DATABASE_URL` is unset AND `NODE_ENV` is not `production`. Document this
  clearly in the README. Do NOT let the SQLite path be usable in production.

## 8. Verification checklist (QA agent)

Run the app locally and verify end to end: sign up, log in, upload a video
(small file; chunked), feed ordering newest-first, like/dislike switching,
comment post + delete, subscribe + notification received, friend request +
DM (including: message BEFORE accept is rejected with 403, works AFTER
accept), report a video and a comment, admin Reports view lists them,
resolve/dismiss works, Supporter activate → 10 GB cap (verify a >3 GB upload
is rejected for a free account by testing the cap check with a small faked
`totalSize` against a manually-set usage row — do NOT upload 3 GB for real),
admin = first account created. Also verify: `npm install && npm start`
works from a clean checkout; `render.yaml` is valid YAML; README steps are
complete and accurate.

## 9. Hard rules

- Never store or log plaintext passwords. Never trust client-supplied
  `isAdmin`/`isSupporter`/caps — always compute server-side.
- Never expose `password_hash` or session tokens in responses.
- Parameterized queries only. No string-concatenated SQL with user input.
- No seeded data. No YouTube branding. No explainer copy on the site.
- Keep files focused; no giant single file (split routes/views as laid out).
- Do not modify the Muse prototype space. Do not create cloud accounts.
