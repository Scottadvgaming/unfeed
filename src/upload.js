'use strict';

/**
 * Temp chunk management for chunked uploads (API.md Section 4.8).
 *
 * Chunks are ALWAYS local temp files, regardless of storage driver:
 *  - local driver: <STORAGE_LOCAL_DIR>/tmp/chunks/<uploadId>/
 *  - r2 driver:    os.tmpdir()/unfeed-chunks/<uploadId>/
 *
 * Assembly streams the chunk files in index order — a multi-GB upload is
 * never buffered in memory.
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

const CHUNK_SIZE = 4 * 1024 * 1024; // 4 MiB, per API.md Section 4.8

/** Upload IDs are crypto.randomUUID() hex+hyphens; reject anything else so a
 *  client-supplied id can never escape the chunk root via path traversal. */
function validateUploadId(uploadId) {
  if (typeof uploadId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(uploadId)) {
    const err = new Error(`Invalid uploadId: ${String(uploadId)}`);
    err.code = 'validation';
    throw err;
  }
  return uploadId;
}

function chunkBaseDir() {
  // Lazily require storage so this module stays usable standalone in tests.
  const { driver } = require('./storage');
  if (driver() === 'r2') {
    return path.join(os.tmpdir(), 'unfeed-chunks');
  }
  return path.join(
    path.resolve(process.env.STORAGE_LOCAL_DIR || './data/media'),
    'tmp',
    'chunks',
  );
}

function chunkDir(uploadId) {
  return path.join(chunkBaseDir(), validateUploadId(uploadId));
}

function chunkPath(uploadId, index) {
  return path.join(chunkDir(uploadId), `${index}.chunk`);
}

function validateIndex(index) {
  if (!Number.isInteger(index) || index < 0) {
    const err = new Error(`Invalid chunk index: ${String(index)}`);
    err.code = 'validation';
    throw err;
  }
  return index;
}

/** Write (or overwrite) one chunk. `buffer` must be a Buffer. */
async function writeChunk(uploadId, index, buffer) {
  validateUploadId(uploadId);
  validateIndex(index);
  if (!Buffer.isBuffer(buffer)) {
    throw new Error('writeChunk requires a Buffer body');
  }
  const dir = chunkDir(uploadId);
  await fsp.mkdir(dir, { recursive: true });
  // Write to a temp name then rename so a concurrent reader never sees a
  // partially written chunk.
  const tmpPath = path.join(dir, `${index}.chunk.tmp-${process.pid}`);
  await fsp.writeFile(tmpPath, buffer);
  await fsp.rename(tmpPath, chunkPath(uploadId, index));
}

/** True if chunk `index` has been received for this upload. */
async function hasChunk(uploadId, index) {
  validateUploadId(uploadId);
  validateIndex(index);
  try {
    await fsp.access(chunkPath(uploadId, index), fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/** Sorted list of received chunk indexes (ascending). [] if none / no dir. */
async function receivedIndexes(uploadId) {
  validateUploadId(uploadId);
  let names;
  try {
    names = await fsp.readdir(chunkDir(uploadId));
  } catch (err) {
    if (err && err.code === 'ENOENT') return [];
    throw err;
  }
  return names
    .filter((n) => /^\d+\.chunk$/.test(n))
    .map((n) => parseInt(n, 10))
    .sort((a, b) => a - b);
}

/**
 * Expected byte size of chunk `index` (0-based) in an upload of
 * `chunksTotal` chunks of `chunkSize` bytes totalling `totalSize` bytes.
 * Every chunk is `chunkSize` except the last, which may be shorter.
 */
function expectedChunkSize(index, chunksTotal, chunkSize, totalSize) {
  validateIndex(index);
  if (!Number.isInteger(chunksTotal) || chunksTotal < 1) {
    throw new Error('chunksTotal must be a positive integer');
  }
  if (index >= chunksTotal) {
    throw new Error(`Chunk index ${index} out of range (chunksTotal=${chunksTotal})`);
  }
  if (index === chunksTotal - 1) {
    return totalSize - chunkSize * (chunksTotal - 1);
  }
  return chunkSize;
}

/**
 * Return a Readable that streams all chunks in index order.
 * Throws (code 'missing_chunks', with `missing` = [indexes]) if any chunk
 * is absent. Chunks are streamed one at a time — never buffered in memory.
 */
async function assembleStream(uploadId, chunksTotal, chunkSize) {
  validateUploadId(uploadId);
  if (!Number.isInteger(chunksTotal) || chunksTotal < 1) {
    throw new Error('chunksTotal must be a positive integer');
  }
  const received = new Set(await receivedIndexes(uploadId));
  const missing = [];
  for (let i = 0; i < chunksTotal; i += 1) {
    if (!received.has(i)) missing.push(i);
  }
  if (missing.length > 0) {
    const err = new Error(`Missing chunks: ${missing.join(', ')}`);
    err.code = 'missing_chunks';
    err.missing = missing;
    throw err;
  }

  const dir = chunkDir(uploadId);
  async function* generate() {
    for (let i = 0; i < chunksTotal; i += 1) {
      const stream = fs.createReadStream(path.join(dir, `${i}.chunk`));
      yield* stream;
    }
  }
  return Readable.from(generate());
}

/** Delete all temp chunks for an upload. Never throws (best-effort). */
async function cleanup(uploadId) {
  try {
    validateUploadId(uploadId);
  } catch {
    return;
  }
  try {
    await fsp.rm(chunkDir(uploadId), { recursive: true, force: true });
  } catch {
    // Best-effort: temp leftovers are harmless and can be swept later.
  }
}

module.exports = {
  CHUNK_SIZE,
  writeChunk,
  hasChunk,
  receivedIndexes,
  assembleStream,
  cleanup,
  expectedChunkSize,
  // Exposed for tests / debugging; not part of the route contract.
  chunkDir,
};
