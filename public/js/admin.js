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
