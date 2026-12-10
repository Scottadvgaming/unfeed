/* unfeed — API fetch wrapper + chunked upload helper.
   Contract: docs/API.md §4. JSON in/out, credentials included,
   401 → redirect to #/login (unless opts.redirect401 === false). */

const CHUNK_SIZE = 4 * 1024 * 1024; // 4 MiB, API §4.8

class ApiError extends Error {
  constructor(status, code, message) {
    super(message || code || ('HTTP ' + status));
    this.status = status;
    this.code = code || null;
  }
}

async function parseError(res) {
  let data = null;
  try { data = await res.json(); } catch (_) { /* non-JSON error body */ }
  const err = data && data.error ? data.error : {};
  return new ApiError(res.status, err.code || null, err.message || ('Request failed (' + res.status + ')'));
}

async function request(method, path, body, opts = {}) {
  const headers = {};
  let payload;
  if (body instanceof FormData) {
    payload = body; // browser sets multipart boundary
  } else if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch('/api' + path, {
    method,
    headers,
    body: payload,
    credentials: 'include',
  });
  if (res.status === 401) {
    if (opts.redirect401 !== false && location.hash !== '#/login' && location.hash !== '#/signup') {
      location.hash = '#/login';
    }
    throw await parseError(res);
  }
  if (!res.ok) throw await parseError(res);
  if (res.status === 204) return null;
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

const api = {
  get(path, opts) { return request('GET', path, undefined, opts); },
  post(path, body, opts) { return request('POST', path, body, opts); },
  patch(path, body, opts) { return request('PATCH', path, body, opts); },
  del(path, opts) { return request('DELETE', path, undefined, opts); },
  // raw octet-stream POST (video chunks)
  postRaw(path, blob, opts = {}) {
    return fetch('/api' + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: blob,
      credentials: 'include',
    }).then(async (res) => {
      if (res.status === 401) {
        if (opts.redirect401 !== false) location.hash = '#/login';
        throw await parseError(res);
      }
      if (!res.ok) throw await parseError(res);
      const text = await res.text();
      return text ? JSON.parse(text) : null;
    });
  },
};

/* Chunked upload — API §4.8 flow:
   init → PUT chunks sequentially (resume via /status) → complete.
   completeBody: for purpose 'video' { title, description? };
   for purpose 'dm_video' {} (conversationId given at init).
   Returns the complete response ({ video } or { message }). */
async function uploadChunked(file, opts) {
  const { purpose, conversationId, onProgress, completeBody = {} } = opts || {};
  if (!purpose) throw new Error('uploadChunked: purpose is required');

  const init = await api.post('/uploads/init', {
    filename: file.name,
    mime: file.type,
    totalSize: file.size,
    purpose,
    conversationId: conversationId || undefined,
  });
  const uploadId = init.uploadId;
  const chunkSize = init.chunkSize || CHUNK_SIZE;
  const chunksTotal = init.chunksTotal;

  // Resume: ask the server which chunks it already has.
  let received = new Set();
  try {
    const st = await api.get('/uploads/' + uploadId + '/status');
    received = new Set(st.receivedIndexes || []);
  } catch (e) {
    received = new Set(); // fresh upload; status check is best-effort
  }
  if (onProgress) onProgress(received.size, chunksTotal);

  try {
    for (let i = 0; i < chunksTotal; i++) {
      if (received.has(i)) continue;
      const start = i * chunkSize;
      const end = Math.min(start + chunkSize, file.size);
      await api.postRaw('/uploads/' + uploadId + '/chunk/' + i, file.slice(start, end));
      received.add(i);
      if (onProgress) onProgress(received.size, chunksTotal);
    }
    return await api.post('/uploads/' + uploadId + '/complete', completeBody);
  } catch (err) {
    // Leave the session resumable; caller may retry or abort.
    err.uploadId = uploadId;
    throw err;
  }
}

async function abortUpload(uploadId) {
  try { await api.post('/uploads/' + uploadId + '/abort', {}); } catch (_) { /* best effort */ }
}

window.api = api;
window.ApiError = ApiError;
window.uploadChunked = uploadChunked;
window.abortUpload = abortUpload;
window.CHUNK_SIZE = CHUNK_SIZE;
