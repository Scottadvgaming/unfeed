/* unfeed — admin Reports view: filters, snapshots, resolve/dismiss/reopen,
   delete content. Admin only. */

function renderReports() {
  const view = document.getElementById('view');
  const me = App.me;
  if (!me || !me.isAdmin) {
    view.innerHTML = '<div class="error-box">Admin access only.</div>';
    return;
  }
  let status = 'open';
  view.innerHTML =
    '<div class="page-head"><h1>Reports</h1><span class="mono">admin</span></div>' +
    '<div class="tabs" role="tablist" id="report-tabs">' +
      '<button type="button" data-status="open" class="active">Open <span id="count-open"></span></button>' +
      '<button type="button" data-status="resolved">Resolved <span id="count-resolved"></span></button>' +
      '<button type="button" data-status="dismissed">Dismissed <span id="count-dismissed"></span></button>' +
    '</div>' +
    '<div id="reports-host"></div>';

  const host = view.querySelector('#reports-host');
  const tabs = view.querySelectorAll('#report-tabs [data-status]');

  async function load() {
    tabs.forEach((t) => t.classList.toggle('active', t.dataset.status === status));
    host.innerHTML = '<p class="mono muted">loading&hellip;</p>';
    try {
      const data = await api.get('/admin/reports?status=' + encodeURIComponent(status) + '&limit=20');
      const counts = data.counts || {};
      view.querySelector('#count-open').textContent = counts.open != null ? '(' + counts.open + ')' : '';
      view.querySelector('#count-resolved').textContent = counts.resolved != null ? '(' + counts.resolved + ')' : '';
      view.querySelector('#count-dismissed').textContent = counts.dismissed != null ? '(' + counts.dismissed + ')' : '';
      const reports = data.reports || [];
      if (!reports.length) {
        host.innerHTML = '<div class="empty">No ' + esc(status) + ' reports.</div>';
        return;
      }
      host.innerHTML = reports.map(reportHtml).join('');
      wireReportActions(host, load);
    } catch (err) {
      host.innerHTML = '<div class="error-box">' + esc(err.message) + '</div>';
    }
  }

  tabs.forEach((t) => t.addEventListener('click', () => { status = t.dataset.status; load(); }));
  load();
}

function reportHtml(r) {
  const snap = r.snapshot || {};
  let snapHtml = '';
  if (r.targetType === 'video') {
    snapHtml = '<div class="snapshot"><strong>' + esc(snap.title || '(deleted video)') + '</strong>' +
      '<br><span class="mono small muted">by @' + esc(snap.authorUsername || '?') + '</span>' +
      (snap.thumbnailUrl ? '<br><img src="' + esc(snap.thumbnailUrl) + '" alt="">' : '') + '</div>';
  } else {
    snapHtml = '<div class="snapshot">' + esc(snap.body || '(deleted comment)') +
      '<br><span class="mono small muted">by @' + esc(snap.authorUsername || '?') +
      (snap.videoTitle ? ' on &ldquo;' + esc(snap.videoTitle) + '&rdquo;' : '') + '</span></div>';
  }
  const reporter = r.reporter || {};
  return '<div class="report-card" data-id="' + esc(r.id) + '">' +
    '<div class="r-head"><span class="status-tag status-' + esc(r.status) + '">' + esc(r.status) + '</span>' +
    '<span>' + esc(r.targetType) + ' &middot; ' + esc(r.reason) + '</span>' +
    '<span class="muted">' + esc(timeAgo(r.createdAt)) + '</span></div>' +
    '<p>Reported by ' + (reporter.username ? '<a href="#/profile/' + esc(reporter.username) + '">' + esc(reporter.displayName || reporter.username) + '</a> ' + supporterBadge(reporter, true) : 'unknown') + '</p>' +
    (r.details ? '<p>' + esc(r.details) + '</p>' : '') +
    snapHtml +
    '<div class="report-actions">' +
      (r.status !== 'resolved' ? '<button class="btn btn-sm btn-primary" type="button" data-act="resolved">Resolve</button>' : '') +
      (r.status !== 'dismissed' ? '<button class="btn btn-sm" type="button" data-act="dismissed">Dismiss</button>' : '') +
      (r.status !== 'open' ? '<button class="btn btn-sm" type="button" data-act="open">Reopen</button>' : '') +
      '<button class="btn btn-sm btn-danger" type="button" data-act="delete-content">Delete content</button>' +
      (r.targetType === 'video' ? '<a class="btn btn-sm" href="#/watch/' + esc(r.targetId) + '">Open video</a>' : '') +
      (r.targetType === 'comment' && snap.videoId ? '<a class="btn btn-sm" href="#/watch/' + esc(snap.videoId) + '">Open video</a>' : '') +
    '</div></div>';
}

function wireReportActions(host, reload) {
  host.querySelectorAll('.report-card [data-act]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const card = btn.closest('.report-card');
      const id = card.dataset.id;
      const act = btn.dataset.act;
      try {
        if (act === 'delete-content') {
          if (!window.confirm('Delete the reported content? This cannot be undone.')) return;
          await api.post('/admin/reports/' + encodeURIComponent(id) + '/delete-content', {});
          toast('Content deleted; report resolved.', 'success');
        } else {
          await api.patch('/admin/reports/' + encodeURIComponent(id), { status: act });
          toast('Report ' + act + '.', 'success');
        }
        reload();
      } catch (err) { showError(err); }
    });
  });
}

window.renderReports = renderReports;

/* ---------- admin DMCA requests view ---------- */

function renderDmcaAdmin() {
  const view = document.getElementById('view');
  const me = App.me;
  if (!me || !me.isAdmin) {
    view.innerHTML = '<div class="error-box">Admin access only.</div>';
    return;
  }
  let status = 'new';
  view.innerHTML =
    '<div class="page-head"><h1>DMCA requests</h1><span class="mono">admin</span></div>' +
    '<div class="tabs" role="tablist" id="dmca-tabs">' +
      '<button type="button" data-status="new" class="active">New <span id="dmca-count-new"></span></button>' +
      '<button type="button" data-status="reviewed">Reviewed <span id="dmca-count-reviewed"></span></button>' +
      '<button type="button" data-status="actioned">Actioned <span id="dmca-count-actioned"></span></button>' +
      '<button type="button" data-status="rejected">Rejected <span id="dmca-count-rejected"></span></button>' +
    '</div>' +
    '<div id="dmca-host"></div>';

  const host = view.querySelector('#dmca-host');
  const tabs = view.querySelectorAll('#dmca-tabs [data-status]');

  async function load() {
    tabs.forEach((t) => t.classList.toggle('active', t.dataset.status === status));
    host.innerHTML = '<p class="mono muted">loading&hellip;</p>';
    try {
      const data = await api.get('/dmca/admin?status=' + encodeURIComponent(status));
      const counts = data.counts || {};
      ['new', 'reviewed', 'actioned', 'rejected'].forEach((s) => {
        const el = view.querySelector('#dmca-count-' + s);
        if (el) el.textContent = counts[s] != null ? '(' + counts[s] + ')' : '';
      });
      const requests = data.requests || [];
      if (!requests.length) {
        host.innerHTML = '<div class="empty">No ' + esc(status) + ' DMCA requests.</div>';
        return;
      }
      host.innerHTML = requests.map(dmcaRequestHtml).join('');
      wireDmcaActions(host, load);
    } catch (err) {
      host.innerHTML = '<div class="error-box">' + esc(err.message) + '</div>';
    }
  }

  tabs.forEach((t) => t.addEventListener('click', () => { status = t.dataset.status; load(); }));
  load();
}

/* Extract a video id from a submitted URL (#/watch/<id>), else null. */
function dmcaVideoIdFromUrl(url) {
  const m = String(url || '').match(/#\/watch\/([^/?#\s]+)/);
  return m ? decodeURIComponent(m[1]) : null;
}

function dmcaRequestHtml(r) {
  const urls = String(r.infringingUrls || '').split(/\r?\n/).map((u) => u.trim()).filter(Boolean);
  const urlHtml = urls.map((u) => {
    const vid = dmcaVideoIdFromUrl(u);
    return '<div class="dmca-url"><span class="mono small">' + esc(u) + '</span>' +
      (vid ? ' <a class="btn btn-sm" href="#/watch/' + esc(vid) + '">Open video</a>' +
             ' <button class="btn btn-sm btn-danger" type="button" data-delete-video="' + esc(vid) + '">Delete video</button>' : '') +
      '</div>';
  }).join('');
  const statusBtn = (s, label) => r.status !== s
    ? '<button class="btn btn-sm' + (s === 'actioned' ? ' btn-primary' : '') + '" type="button" data-dmca-status="' + s + '">' + label + '</button>'
    : '';
  return '<div class="report-card" data-id="' + esc(r.id) + '">' +
    '<div class="r-head"><span class="status-tag status-' + esc(r.status) + '">' + esc(r.status) + '</span>' +
    '<span>' + esc(r.type === 'counter_notice' ? 'counter-notice' : 'takedown') + '</span>' +
    '<span class="muted">' + esc(timeAgo(r.createdAt)) + '</span>' +
    '</div>' +
    '<p><strong>' + esc(r.name) + '</strong>' +
      (r.company ? ' &middot; ' + esc(r.company) : '') +
      ' &middot; <a href="mailto:' + esc(r.email) + '">' + esc(r.email) + '</a></p>' +
    '<p><span class="mono small muted">copyrighted work</span><br>' + esc(r.workDescription) + '</p>' +
    '<p><span class="mono small muted">url(s)</span></p>' + urlHtml +
    '<p class="muted small">Signed: ' + esc(r.signature) + '</p>' +
    '<div class="report-actions">' +
      statusBtn('reviewed', 'Mark reviewed') +
      statusBtn('actioned', 'Mark actioned') +
      statusBtn('rejected', 'Reject') +
      statusBtn('new', 'Reopen') +
    '</div></div>';
}

function wireDmcaActions(host, reload) {
  host.querySelectorAll('[data-dmca-status]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.closest('.report-card').dataset.id;
      try {
        await api.patch('/dmca/admin/' + encodeURIComponent(id), { status: btn.dataset.dmcaStatus });
        toast('DMCA request ' + btn.dataset.dmcaStatus + '.', 'success');
        reload();
      } catch (err) { showError(err); }
    });
  });
  host.querySelectorAll('[data-delete-video]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!window.confirm('Delete this video and its file? This cannot be undone.')) return;
      try {
        await api.post('/dmca/admin/videos/' + encodeURIComponent(btn.dataset.deleteVideo) + '/delete', {});
        toast('Video deleted.', 'success');
        btn.disabled = true;
        btn.textContent = 'Deleted';
      } catch (err) { showError(err); }
    });
  });
}

window.renderDmcaAdmin = renderDmcaAdmin;
