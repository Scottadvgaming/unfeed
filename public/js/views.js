/* unfeed — shared view helpers: escaping, formatting, cards, modals, toasts.
   Every user-generated string goes through esc() before entering HTML. */

/* Escape HTML — use everywhere user text is injected. */
function esc(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function fmtBytes(n) {
  if (n == null || isNaN(n)) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = Number(n), u = 0;
  while (v >= 1024 && u < units.length - 1) { v /= 1024; u++; }
  return (u === 0 ? v : v.toFixed(v >= 100 ? 0 : 1)) + ' ' + units[u];
}

function fmtDuration(seconds) {
  if (seconds == null || isNaN(seconds)) return null;
  const s = Math.floor(seconds);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const mm = h > 0 ? String(m).padStart(2, '0') : String(m);
  return (h > 0 ? h + ':' : '') + mm + ':' + String(sec).padStart(2, '0');
}

function timeAgo(ms) {
  if (!ms) return '';
  const diff = Date.now() - Number(ms);
  const sec = Math.floor(diff / 1000);
  if (sec < 60) return 'just now';
  const min = Math.floor(sec / 60);
  if (min < 60) return min + 'm ago';
  const hr = Math.floor(min / 60);
  if (hr < 24) return hr + 'h ago';
  const d = Math.floor(hr / 24);
  if (d < 30) return d + 'd ago';
  const mo = Math.floor(d / 30);
  if (mo < 12) return mo + 'mo ago';
  return Math.floor(mo / 12) + 'y ago';
}

function fullDate(ms) {
  if (!ms) return '';
  return new Date(Number(ms)).toLocaleString(undefined, {
    year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
  });
}

function initials(name) {
  const s = String(name || '?').trim();
  return (s.charAt(0) || '?').toUpperCase();
}

/* Mini user shape -> avatar html. size: 'sm' | 'lg' | '' */
function avatarHtml(user, size) {
  const cls = 'avatar' + (size ? ' avatar-' + size : '');
  const name = (user && (user.displayName || user.username)) || '?';
  if (user && user.avatarUrl) {
    return '<span class="' + cls + '"><img src="' + esc(user.avatarUrl) + '" alt="' + esc(name) + '"></span>';
  }
  return '<span class="' + cls + '">' + esc(initials(name)) + '</span>';
}

/* Effective supporter: server computes isSupporter on read (API §3). */
function isSupporter(user) {
  return !!(user && user.isSupporter);
}

/* Gold heart "Supporter" badge. compact=true → heart-disc for tight rows. */
function supporterBadge(user, compact) {
  if (!isSupporter(user)) return '';
  if (compact) {
    return '<span class="supporter-disc" title="Supporter" aria-label="Supporter"><span class="heart" aria-hidden="true">&#10084;</span></span>';
  }
  return '<span class="supporter-badge"><span class="heart" aria-hidden="true">&#10084;</span>Supporter</span>';
}

function authorLink(user, compact) {
  if (!user) return '<span class="muted">unknown</span>';
  return '<a class="author-name" href="#/profile/' + esc(user.username) + '">' + esc(user.displayName || user.username) + '</a>' +
    supporterBadge(user, compact);
}

function videoUrl(video) {
  return location.origin + '/#/watch/' + video.id;
}

function shareText(video) {
  return 'Watch "' + (video.title || 'a video') + '" on unfeed: ' + videoUrl(video);
}

/* One video card (feed / search / most-viewed / profile / related). */
function videoCard(v) {
  const dur = fmtDuration(v.durationSeconds);
  const thumb = v.thumbnailUrl
    ? '<img src="' + esc(v.thumbnailUrl) + '" alt="" loading="lazy">'
    : '<span class="thumb-fallback">unfeed</span>';
  return '<article class="video-card">' +
    '<a class="thumb" href="#/watch/' + esc(v.id) + '" aria-label="' + esc(v.title) + '">' + thumb +
      (dur ? '<span class="duration-tag">' + esc(dur) + '</span>' : '') + '</a>' +
    '<div class="card-body">' +
      '<h3 class="card-title"><a href="#/watch/' + esc(v.id) + '">' + esc(v.title) + '</a></h3>' +
      '<div class="author-row">' + avatarHtml(v.author, 'sm') +
        '<span>' + authorLink(v.author, true) + '</span></div>' +
      '<div class="meta-line">' + Number(v.views || 0).toLocaleString() + ' views &middot; ' + esc(timeAgo(v.createdAt)) +
        ' <button class="btn btn-sm card-save-btn" type="button" data-save-video="' + esc(v.id) + '">Save</button></div>' +
    '</div></article>';
}

/* Cursor-paged list renderer with a "Load more" button (no infinite scroll).
   fetchPage(cursor) must resolve { items, nextCursor } (or a raw array for
   the first page). Returns the container element. */
function pagedList(container, fetchPage, renderItem, emptyText, opts) {
  let cursor = null;
  let loading = false;
  let done = false;
  const listEl = document.createElement('div');
  if (opts && opts.listClass) listEl.className = opts.listClass;
  const moreWrap = document.createElement('div');
  moreWrap.className = 'load-more-wrap';
  container.appendChild(listEl);
  container.appendChild(moreWrap);

  function renderMoreBtn() {
    moreWrap.innerHTML = '';
    if (done) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn';
    btn.textContent = 'Load more';
    btn.addEventListener('click', load);
    moreWrap.appendChild(btn);
  }

  async function load() {
    if (loading || done) return;
    loading = true;
    moreWrap.innerHTML = '<p class="mono muted small">loading&hellip;</p>';
    try {
      const page = await fetchPage(cursor);
      const items = Array.isArray(page) ? page : (page.items || []);
      const next = Array.isArray(page) ? null : (page.nextCursor || null);
      if (cursor === null && items.length === 0) {
        listEl.innerHTML = '<div class="empty">' + esc(emptyText || 'Nothing here yet.') + '</div>';
        done = true;
        moreWrap.innerHTML = '';
        return;
      }
      for (const item of items) listEl.insertAdjacentHTML('beforeend', renderItem(item));
      cursor = next;
      done = !next;
      renderMoreBtn();
    } catch (err) {
      moreWrap.innerHTML = '<div class="error-box">' + esc(err.message || 'Failed to load.') + '</div>';
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'btn btn-sm';
      retry.textContent = 'Retry';
      retry.addEventListener('click', () => { loading = false; load(); });
      moreWrap.appendChild(retry);
    } finally {
      loading = false;
    }
  }
  load();
  return { reload() { listEl.innerHTML = ''; cursor = null; done = false; load(); } };
}

/* Toasts */
function toast(msg, kind) {
  const root = document.getElementById('toast-root');
  const el = document.createElement('div');
  el.className = 'toast' + (kind ? ' ' + kind : '');
  el.textContent = msg;
  root.appendChild(el);
  setTimeout(() => { el.remove(); }, 4200);
}
function showError(err) {
  toast(err && err.message ? err.message : 'Something went wrong.', 'error');
}

/* Modal helpers. openModal(html) returns the modal element; closeModal() removes it. */
function openModal(html) {
  closeModal();
  const root = document.getElementById('modal-root');
  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  backdrop.innerHTML = '<div class="modal" role="dialog" aria-modal="true">' + html + '</div>';
  backdrop.addEventListener('click', (e) => { if (e.target === backdrop) closeModal(); });
  root.appendChild(backdrop);
  return backdrop.querySelector('.modal');
}
function closeModal() {
  document.getElementById('modal-root').innerHTML = '';
}
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModal(); });

/* Generic report dialog (video or comment). onDone called after a report is filed. */
const REPORT_REASONS = ['spam', 'harassment', 'violence', 'sexual', 'misinformation', 'other'];
function openReportDialog(kind, targetId, onDone) {
  const modal = openModal(
    '<button class="modal-close" type="button" data-close aria-label="Close">&times;</button>' +
    '<h2>Report ' + esc(kind) + '</h2>' +
    '<form id="report-form">' +
      '<div class="field"><label for="report-reason">Reason</label>' +
      '<select id="report-reason" name="reason">' +
        REPORT_REASONS.map((r) => '<option value="' + r + '">' + r + '</option>').join('') +
      '</select></div>' +
      '<div class="field"><label for="report-details">Details (optional)</label>' +
      '<textarea id="report-details" name="details" maxlength="1000"></textarea></div>' +
      '<p class="error-box" id="report-error" hidden></p>' +
      '<button class="btn btn-primary" type="submit">Submit report</button>' +
    '</form>'
  );
  modal.querySelector('[data-close]').addEventListener('click', closeModal);
  modal.querySelector('#report-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = modal.querySelector('#report-error');
    errEl.hidden = true;
    const reason = modal.querySelector('#report-reason').value;
    const details = modal.querySelector('#report-details').value.trim();
    try {
      const path = kind === 'video'
        ? '/videos/' + encodeURIComponent(targetId) + '/report'
        : '/comments/' + encodeURIComponent(targetId) + '/report';
      await api.post(path, { reason, details: details || undefined });
      closeModal();
      toast('Report submitted.', 'success');
      if (onDone) onDone();
    } catch (err) {
      errEl.textContent = err.message || 'Failed to submit report.';
      errEl.hidden = false;
    }
  });
}

/* Usage meter (bytes used / cap for the current month). */
function usageMeterHtml(status) {
  if (!status) return '';
  const used = status.bytesUsedThisMonth || 0;
  const cap = status.monthlyCapBytes || 0;
  const pct = cap > 0 ? Math.min(100, (used / cap) * 100) : 0;
  return '<div class="meter" role="meter" aria-valuenow="' + Math.round(pct) + '" aria-valuemin="0" aria-valuemax="100">' +
      '<div class="fill" style="width:' + pct.toFixed(1) + '%"></div></div>' +
    '<div class="meter-label">' + esc(fmtBytes(used)) + ' of ' + esc(fmtBytes(cap)) + ' used this month' +
    (status.month ? ' (' + esc(status.month) + ')' : '') + '</div>';
}

window.esc = esc;
window.fmtBytes = fmtBytes;
window.fmtDuration = fmtDuration;
window.timeAgo = timeAgo;
window.fullDate = fullDate;
window.avatarHtml = avatarHtml;
window.isSupporter = isSupporter;
window.supporterBadge = supporterBadge;
window.authorLink = authorLink;
window.videoUrl = videoUrl;
window.shareText = shareText;
window.videoCard = videoCard;
window.pagedList = pagedList;
window.toast = toast;
window.showError = showError;
window.openModal = openModal;
window.closeModal = closeModal;
window.openReportDialog = openReportDialog;
window.usageMeterHtml = usageMeterHtml;
