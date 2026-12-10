'use strict';

/**
 * Storage layer for Unfeed (API.md Section 5).
 *
 * Two drivers:
 *  - `r2`   — Cloudflare R2 via @aws-sdk/client-s3 (S3-compatible).
 *  - `local` — stream files under STORAGE_LOCAL_DIR (default ./data/media).
 *
 * Driver selection: STORAGE_DRIVER env if set ('local' | 'r2'); otherwise
 * 'r2' if all four R2_* vars are set, else 'local'.
 *
 * Files are always streamed — putObject never loads a whole file into memory.
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');

const R2_VARS = [
  'R2_ACCOUNT_ID',
  'R2_ACCESS_KEY_ID',
  'R2_SECRET_ACCESS_KEY',
  'R2_BUCKET_NAME',
];

let resolvedDriver = null; // 'local' | 'r2', resolved once from env
let s3Client = null; // S3Client instance when driver is r2
let localDir = null; // absolute path of STORAGE_LOCAL_DIR when driver is local
let initialized = false;

function resolveDriver() {
  if (resolvedDriver) return resolvedDriver;
  const explicit = (process.env.STORAGE_DRIVER || '').trim().toLowerCase();
  if (explicit === 'local' || explicit === 'r2') {
    resolvedDriver = explicit;
  } else if (explicit) {
    throw new Error(
      `Invalid STORAGE_DRIVER=${JSON.stringify(process.env.STORAGE_DRIVER)}: expected 'local' or 'r2'`,
    );
  } else if (R2_VARS.every((v) => process.env[v])) {
    resolvedDriver = 'r2';
  } else {
    resolvedDriver = 'local';
  }
  return resolvedDriver;
}

function getLocalDir() {
  if (!localDir) {
    localDir = path.resolve(process.env.STORAGE_LOCAL_DIR || './data/media');
  }
  return localDir;
}

/** Reject absolute paths and any '..' segment so a key can never escape its root. */
function validateKey(key) {
  if (typeof key !== 'string' || key.length === 0) {
    throw new Error('Storage key must be a non-empty string');
  }
  if (path.isAbsolute(key) || key.startsWith('/')) {
    throw new Error(`Invalid storage key (absolute path): ${key}`);
  }
  const parts = key.split('/');
  if (parts.some((p) => p === '..' || p === '' || p === '.')) {
    throw new Error(`Invalid storage key: ${key}`);
  }
  return key;
}

function r2Endpoint() {
  // R2_ENDPOINT is a test-only override (e.g. a local S3-compatible
  // stand-in). In production the endpoint is always derived from the
  // account id.
  if (process.env.R2_ENDPOINT) return process.env.R2_ENDPOINT;
  return `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`;
}

/**
 * Validate env for the chosen driver and prepare it. Called once at server
 * start. Fails fast with a clear message when R2 is chosen but misconfigured.
 */
function initStorage() {
  const drv = resolveDriver();
  if (drv === 'r2') {
    const missing = R2_VARS.filter((v) => !process.env[v]);
    if (missing.length > 0) {
      throw new Error(
        `STORAGE_DRIVER=r2 requires ${missing.join(', ')} to be set`,
      );
    }
    if (!process.env.R2_PUBLIC_URL) {
      throw new Error(
        'STORAGE_DRIVER=r2 requires R2_PUBLIC_URL to be set (public/custom-domain base URL)',
      );
    }
    // Lazy require so a local-only install does not need @aws-sdk/client-s3.
    const { S3Client } = require('@aws-sdk/client-s3');
    s3Client = new S3Client({
      region: 'auto',
      endpoint: r2Endpoint(),
      credentials: {
        accessKeyId: process.env.R2_ACCESS_KEY_ID,
        secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
      },
    });
  } else {
    fs.mkdirSync(getLocalDir(), { recursive: true });
  }
  initialized = true;
}

function ensureInit() {
  if (!initialized) initStorage();
}

function requireS3() {
  ensureInit();
  if (!s3Client) throw new Error('R2 storage client is not initialized');
  return s3Client;
}

/**
 * Store a readable stream under `key`. Streams through — the whole file is
 * never buffered in memory.
 *
 * `contentLength` is the exact byte length of the stream. It is REQUIRED
 * for the R2 driver: the AWS SDK signs a streamed upload with chunked
 * encoding and derives the `x-amz-decoded-content-length` header from it,
 * so omitting it makes the SDK send the literal value "undefined" and R2
 * rejects the request ("Invalid value \"undefined\" for header
 * \"x-amz-decoded-content-length\""). The local driver ignores it.
 */
async function putObject(key, readableStream, mime, contentLength) {
  validateKey(key);
  if (!readableStream || typeof readableStream.pipe !== 'function') {
    throw new Error('putObject requires a readable stream');
  }
  if (resolveDriver() === 'r2') {
    if (!Number.isFinite(contentLength) || contentLength < 0) {
      throw new Error(
        'putObject requires the exact contentLength for the R2 driver',
      );
    }
    const { PutObjectCommand } = require('@aws-sdk/client-s3');
    await requireS3().send(
      new PutObjectCommand({
        Bucket: process.env.R2_BUCKET_NAME,
        Key: key,
        Body: readableStream,
        ContentType: mime || 'application/octet-stream',
        ContentLength: contentLength,
      }),
    );
    return;
  }
  ensureInit();
  const dest = path.join(getLocalDir(), key);
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  const out = fs.createWriteStream(dest);
  await pipeline(readableStream, out);
}

/** Return a Readable stream for `key`. Throws with code 'ENOENT' if missing. */
async function getObjectStream(key) {
  validateKey(key);
  if (resolveDriver() === 'r2') {
    const { GetObjectCommand } = require('@aws-sdk/client-s3');
    const res = await requireS3().send(
      new GetObjectCommand({
        Bucket: process.env.R2_BUCKET_NAME,
        Key: key,
      }),
    );
    if (!res.Body) {
      const err = new Error(`Object not found: ${key}`);
      err.code = 'ENOENT';
      throw err;
    }
    // SDK v3 returns a Node Readable in Node runtimes; normalize just in case.
    if (typeof res.Body.pipe === 'function') return res.Body;
    const { Readable } = require('node:stream');
    return Readable.from(res.Body);
  }
  ensureInit();
  const file = path.join(getLocalDir(), key);
  await fsp.access(file, fs.constants.R_OK); // throws ENOENT when missing
  return fs.createReadStream(file);
}

/** Delete `key`. Ignores not-found (local ENOENT / R2 NoSuchKey). */
async function deleteObject(key) {
  validateKey(key);
  if (resolveDriver() === 'r2') {
    const { DeleteObjectCommand } = require('@aws-sdk/client-s3');
    try {
      await requireS3().send(
        new DeleteObjectCommand({
          Bucket: process.env.R2_BUCKET_NAME,
          Key: key,
        }),
      );
    } catch (err) {
      if (err && (err.name === 'NoSuchKey' || err.Code === 'NoSuchKey')) return;
      throw err;
    }
    return;
  }
  ensureInit();
  try {
    await fsp.unlink(path.join(getLocalDir(), key));
  } catch (err) {
    if (err && err.code === 'ENOENT') return;
    throw err;
  }
}

/** Public URL for a stored object. */
function publicUrl(key) {
  validateKey(key);
  if (resolveDriver() === 'r2') {
    const base = process.env.R2_PUBLIC_URL;
    if (!base) {
      throw new Error(
        'R2_PUBLIC_URL is not set; cannot build a public URL for R2 storage',
      );
    }
    return `${base.replace(/\/+$/, '')}/${key}`;
  }
  return `/media/${key}`;
}

function driver() {
  return resolveDriver();
}

module.exports = {
  initStorage,
  putObject,
  getObjectStream,
  deleteObject,
  publicUrl,
  driver,
};
