'use strict';

/**
 * Unfeed — standalone server entrypoint.
 *
 * Serves the API (mounted under /api) and the static frontend (public/)
 * from one Express service. PostgreSQL via DATABASE_URL in production;
 * local SQLite dev fallback when DATABASE_URL is unset (never in production).
 * Video files live in Cloudflare R2 (S3-compatible) or on local disk.
 *
 *   npm install && npm start
 */

const path = require('node:path');
const express = require('express');
const cookieParser = require('cookie-parser');

const db = require('./src/db');
const storage = require('./src/storage');

const PORT = Number(process.env.PORT || 3000);
const LOCAL_MEDIA_DIR = path.resolve(process.env.STORAGE_LOCAL_DIR || './data/media');

const app = express();

app.use(express.json({ limit: '1mb' }));
app.use(cookieParser());

// Health check (used by Render).
app.get('/api/health', (req, res) => res.json({ ok: true }));

// API routers (see docs/API.md for the full contract).
app.use('/api/auth', require('./src/routes/auth'));
app.use('/api/users', require('./src/routes/users'));
app.use('/api/channels', require('./src/routes/users'));
app.use('/api/videos', require('./src/routes/videos'));
app.use('/api', require('./src/routes/videos').feedRouter);
app.use('/api', require('./src/routes/reports')); // before comments: both define POST /comments/:id/report
app.use('/api', require('./src/routes/comments'));
app.use('/api/subscriptions', require('./src/routes/subscriptions'));
app.use('/api/playlists', require('./src/routes/playlists'));
app.use('/api/dmca', require('./src/routes/dmca'));
app.use('/api/notifications', require('./src/routes/notifications'));
app.use('/api/supporter', require('./src/routes/supporter'));
app.use('/api', require('./src/routes/social'));
app.use('/api/uploads', require('./src/routes/uploads'));

// Local-disk media serving (only for the local storage driver; R2 files are
// served from their public URL instead).
if (storage.driver() === 'local') {
  app.use('/media', express.static(LOCAL_MEDIA_DIR, { maxAge: '1d' }));
}

// Unknown API route.
app.use('/api', (req, res) => {
  res.status(404).json({ error: { code: 'not_found', message: 'API route not found.' } });
});

// Static frontend + SPA fallback (any non-API GET serves the app shell).
app.use(express.static(path.join(__dirname, 'public')));
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Error handler: ApiError -> { error: { code, message } } with its status.
app.use((err, req, res, next) => {
  if (err && err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ error: { code: 'too_large', message: 'File is too large.' } });
  }
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: { code: 'validation', message: 'Invalid JSON body.' } });
  }
  const status = err && Number.isInteger(err.status) ? err.status : 500;
  const code = (err && err.code) || 'internal';
  const message = (err && err.message) || 'Internal server error.';
  if (status >= 500) console.error(err);
  return res.status(status).json({ error: { code, message } });
});

async function main() {
  await db.initDb();
  storage.initStorage();
  app.listen(PORT, () => {
    // eslint-disable-next-line no-console
    console.log(`Unfeed listening on http://localhost:${PORT} (storage: ${storage.driver()}, db: ${db.dbDriver()})`);
  });
}

main().catch((err) => {
  console.error('Failed to start Unfeed:', err.message);
  process.exit(1);
});
