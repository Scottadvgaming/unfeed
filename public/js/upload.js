/* unfeed — upload dialog: file picker (MP4/WebM/MOV), chunked upload with
   progress + resume, title/description, custom thumbnail picker, usage
   meter, cap errors shown plainly. */

const ACCEPTED_MIMES = ['video/mp4', 'video/webm', 'video/quicktime'];
const ACCEPTED_EXTS = ['.mp4', '.webm', '.mov'];

function guessMime(file) {
  if (file.type) return file.type;
  const name = file.name.toLowerCase();
  if (name.endsWith('.mp4')) return 'video/mp4';
  if (name.endsWith('.webm')) return 'video/webm';
  if (name.endsWith('.mov')) return 'video/quicktime';
  return '';
}

function isAcceptedVideo(file) {
  const mime = guessMime(file);
  if (ACCEPTED_MIMES.includes(mime)) return true;
  const name = file.name.toLowerCase();
  return ACCEPTED_EXTS.some((ext) => name.endsWith(ext));
}

function openUploadDialog() {
  if (!App.me) { location.hash = '#/login'; return; }
  const modal = openModal(
    '<button class="modal-close" type="button" data-close aria-label="Close">&times;</button>' +
    '<h2>Upload a video</h2>' +
    '<div id="upload-meter" class="field"><p class="mono muted small">loading usage&hellip;</p></div>' +
    '<form id="upload-form">' +
      '<div class="field"><label for="up-file">Video file (MP4, WebM, or MOV — up to 5 GB)</label>' +
      '<input id="up-file" type="file" accept="video/mp4,video/webm,video/quicktime,.mp4,.webm,.mov" required></div>' +
      '<div class="field"><label for="up-title">Title</label>' +
      '<input id="up-title" name="title" type="text" required maxlength="200" placeholder="Title"></div>' +
      '<div class="field"><label for="up-desc">Description</label>' +
      '<textarea id="up-desc" name="description" maxlength="2000" placeholder="Description (optional)"></textarea></div>' +
      '<div class="field"><label for="up-thumb">Custom thumbnail (optional, image up to 5 MB)</label>' +
      '<input id="up-thumb" type="file" accept="image/*"></div>' +
      '<div id="up-progress" hidden><div class="progress"><div class="bar"></div><div class="pct"></div></div>' +
      '<p class="mono small muted" id="up-status"></p></div>' +
      '<p class="error-box" id="up-error" hidden></p>' +
      '<button class="btn btn-primary" type="submit" id="up-submit">Upload</button> ' +
      '<button class="btn" type="button" id="up-cancel">Cancel</button>' +
    '</form>'
  );
  modal.querySelector('[data-close]').addEventListener('click', closeModal);
  modal.querySelector('#up-cancel').addEventListener('click', closeModal);

  // Usage meter.
  const meterEl = modal.querySelector('#upload-meter');
  api.get('/supporter/status')
    .then((st) => { meterEl.innerHTML = '<label>Usage this month</label>' + usageMeterHtml(st); })
    .catch((err) => { meterEl.innerHTML = '<div class="error-box">' + esc(err.message) + '</div>'; });

  modal.querySelector('#upload-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = modal.querySelector('#up-error');
    const statusEl = modal.querySelector('#up-status');
    const progEl = modal.querySelector('#up-progress');
    const bar = progEl.querySelector('.bar');
    const pct = progEl.querySelector('.pct');
    const submitBtn = modal.querySelector('#up-submit');
    errEl.hidden = true;

    const file = modal.querySelector('#up-file').files[0];
    const title = modal.querySelector('#up-title').value.trim();
    const description = modal.querySelector('#up-desc').value;
    const thumbFile = modal.querySelector('#up-thumb').files[0];
    if (!file) { errEl.textContent = 'Choose a video file first.'; errEl.hidden = false; return; }
    if (!isAcceptedVideo(file)) {
      errEl.textContent = 'That file type is not supported. Use MP4, WebM, or MOV.';
      errEl.hidden = false;
      return;
    }
    if (thumbFile && (!thumbFile.type.startsWith('image/') || thumbFile.size > 5 * 1024 * 1024)) {
      errEl.textContent = 'Thumbnail must be an image up to 5 MB.';
      errEl.hidden = false;
      return;
    }

    submitBtn.disabled = true;
    progEl.hidden = false;
    statusEl.textContent = 'Starting upload…';
    bar.style.width = '0%';
    pct.textContent = '0%';

    let uploadId = null;
    try {
      // Wrap the file with a corrected MIME when the browser left it blank.
      const mime = guessMime(file);
      const uploadFile = mime && file.type !== mime
        ? new File([file], file.name, { type: mime })
        : file;
      const done = await uploadChunked(uploadFile, {
        purpose: 'video',
        completeBody: { title, description: description || undefined },
        onProgress: (received, total) => {
          const p = total ? Math.round((received / total) * 100) : 0;
          bar.style.width = p + '%';
          pct.textContent = p + '%';
          statusEl.textContent = 'Uploading chunk ' + received + ' of ' + total + '…';
        },
      });
      uploadId = null; // completed
      const video = done.video || done;
      statusEl.textContent = 'Upload complete.';
      if (thumbFile && video && video.id) {
        statusEl.textContent = 'Upload complete — adding thumbnail…';
        const fd = new FormData();
        fd.append('file', thumbFile);
        await api.post('/videos/' + encodeURIComponent(video.id) + '/thumbnail', fd);
      }
      closeModal();
      toast('Video uploaded.', 'success');
      if (video && video.id) location.hash = '#/watch/' + video.id;
      else location.hash = '#/';
    } catch (err) {
      uploadId = err.uploadId || uploadId;
      let msg = err.message || 'Upload failed.';
      if (err.code === 'monthly_cap_exceeded') {
        msg = 'Monthly upload cap exceeded. ' + msg;
      }
      errEl.textContent = msg + (uploadId ? ' (Upload paused — you can retry; already-sent chunks are kept.)' : '');
      errEl.hidden = false;
      statusEl.textContent = 'Upload failed.';
      submitBtn.disabled = false;
    }
  });
}

/* Supporter panel (from the account menu). */
function openSupporterPanel() {
  const modal = openModal(
    '<button class="modal-close" type="button" data-close aria-label="Close">&times;</button>' +
    '<h2>Supporter</h2>' +
    '<div id="supporter-body"><p class="mono muted">loading&hellip;</p></div>'
  );
  modal.querySelector('[data-close]').addEventListener('click', closeModal);
  const body = modal.querySelector('#supporter-body');

  function load() {
    api.get('/supporter/status')
      .then((st) => {
        // Tier switched off (SUPPORTER_ENABLED=false on the server):
        // show a plain note, never any activation buttons.
        if (st.supporterEnabled === false) {
          body.innerHTML =
            '<p>Status: <strong>Free</strong></p>' +
            '<p>The Supporter tier is currently unavailable. It will return once real billing is set up.</p>' +
            usageMeterHtml(st);
          return;
        }
        const active = !!st.isSupporter;
        const until = st.supporterUntil ? fullDate(st.supporterUntil) : null;
        body.innerHTML =
          '<p>Status: <strong>' + (active ? 'Supporter' : 'Free') + '</strong>' +
          (active && until ? ' — active until ' + esc(until) : '') +
          (active && st.supporterCancelled ? ' (cancelled — stays active until ' + esc(until || 'expiry') + ')' : '') + '</p>' +
          '<p>$5/month. Supporter cap: ' + esc(fmtBytes(st.monthlyCapBytes)) + '/month (free: ' + esc(fmtBytes(3 * 1024 * 1024 * 1024)) + '/month). Per-video cap: ' + esc(fmtBytes(st.perVideoCapBytes)) + '.</p>' +
          usageMeterHtml(st) +
          '<p class="small muted">Payments aren\'t connected yet — activating Supporter is simulated and doesn\'t charge you.</p>' +
          '<p class="error-box" id="sup-error" hidden></p>' +
          '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
          (!active ? '<button class="btn btn-primary" type="button" id="sup-activate">Activate Supporter — $5/month</button>' : '') +
          (active && !st.supporterCancelled ? '<button class="btn" type="button" id="sup-cancel">Cancel Supporter</button>' : '') +
          (active && st.supporterCancelled ? '<button class="btn btn-primary" type="button" id="sup-resume">Resume Supporter</button>' : '') +
          '</div>';
        const errEl = body.querySelector('#sup-error');
        const act = body.querySelector('#sup-activate');
        if (act) act.addEventListener('click', async () => {
          try { await api.post('/supporter/activate', {}); toast('Supporter activated.', 'success'); App.refreshMe(); load(); }
          catch (err) { errEl.textContent = err.message; errEl.hidden = false; }
        });
        const cancel = body.querySelector('#sup-cancel');
        if (cancel) cancel.addEventListener('click', async () => {
          try { await api.post('/supporter/cancel', {}); toast('Supporter cancelled — stays active until expiry.'); App.refreshMe(); load(); }
          catch (err) { errEl.textContent = err.message; errEl.hidden = false; }
        });
        const resume = body.querySelector('#sup-resume');
        if (resume) resume.addEventListener('click', async () => {
          try { await api.post('/supporter/resume', {}); toast('Supporter resumed.', 'success'); App.refreshMe(); load(); }
          catch (err) { errEl.textContent = err.message; errEl.hidden = false; }
        });
      })
      .catch((err) => { body.innerHTML = '<div class="error-box">' + esc(err.message) + '</div>'; });
  }
  load();
}

window.openUploadDialog = openUploadDialog;
window.openSupporterPanel = openSupporterPanel;
