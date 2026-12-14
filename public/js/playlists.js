/* unfeed — playlists: cards, save picker, create/edit dialogs,
   profile tab, playlist page. Any logged-in user can playlist any video. */

function playlistCard(p) {
  const thumb = p.thumbnailUrl
    ? '<img src="' + esc(p.thumbnailUrl) + '" alt="" loading="lazy">'
    : '<span class="thumb-fallback">&#9776;</span>';
  return '<article class="video-card playlist-card">' +
    '<a class="thumb" href="#/playlist/' + esc(p.id) + '" aria-label="' + esc(p.title) + '">' + thumb +
      '<span class="duration-tag">' + Number(p.videoCount || 0) + ' video' + (Number(p.videoCount) === 1 ? '' : 's') + '</span></a>' +
    '<div class="card-body">' +
      '<h3 class="card-title"><a href="#/playlist/' + esc(p.id) + '">' + esc(p.title) + '</a></h3>' +
      '<div class="author-row">' + avatarHtml(p.owner, 'sm') +
        '<span>' + authorLink(p.owner, true) + '</span>' +
        (p.visibility === 'private' ? '<span class="visibility-tag">private</span>' : '') +
      '</div>' +
      '<div class="meta-line">updated ' + esc(timeAgo(p.updatedAt)) + '</div>' +
    '</div></article>';
}

/* ---------- create / edit dialog ---------- */
/* opts: { playlist (edit mode), videoId (add after create), onDone(playlist) } */
function openPlaylistDialog(opts) {
  const o = opts || {};
  const editing = o.playlist || null;
  const modal = openModal(
    '<button class="modal-close" type="button" data-close aria-label="Close">&times;</button>' +
    '<h2>' + (editing ? 'Edit playlist' : 'New playlist') + '</h2>' +
    '<form id="playlist-form">' +
      '<div class="field"><label for="pl-title">Title</label>' +
      '<input id="pl-title" type="text" required maxlength="100" value="' + esc(editing ? editing.title : '') + '"></div>' +
      '<div class="field"><label for="pl-desc">Description</label>' +
      '<textarea id="pl-desc" maxlength="1000">' + esc(editing ? (editing.description || '') : '') + '</textarea></div>' +
      '<div class="field"><label for="pl-vis">Visibility</label>' +
      '<select id="pl-vis">' +
        '<option value="public"' + (!editing || editing.visibility === 'public' ? ' selected' : '') + '>Public</option>' +
        '<option value="private"' + (editing && editing.visibility === 'private' ? ' selected' : '') + '>Private</option>' +
      '</select></div>' +
      '<p class="error-box" id="pl-error" hidden></p>' +
      '<button class="btn btn-primary" type="submit">' + (editing ? 'Save changes' : (o.videoId ? 'Create and add video' : 'Create playlist')) + '</button>' +
    '</form>'
  );
  modal.querySelector('[data-close]').addEventListener('click', closeModal);
  modal.querySelector('#pl-title').focus();
  modal.querySelector('#playlist-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = modal.querySelector('#pl-error');
    errEl.hidden = true;
    const body = {
      title: modal.querySelector('#pl-title').value.trim(),
      description: modal.querySelector('#pl-desc').value,
      visibility: modal.querySelector('#pl-vis').value,
    };
    try {
      const data = editing
        ? await api.patch('/playlists/' + encodeURIComponent(editing.id), body)
        : await api.post('/playlists', body);
      const playlist = data.playlist;
      if (!editing && o.videoId) {
        await api.post('/playlists/' + encodeURIComponent(playlist.id) + '/items', { video_id: o.videoId });
        toast('Added to "' + playlist.title + '".', 'success');
      } else {
        toast(editing ? 'Playlist updated.' : 'Playlist created.', 'success');
      }
      closeModal();
      if (o.onDone) o.onDone(playlist);
    } catch (err) {
      errEl.textContent = err.message || 'Failed to save playlist.';
      errEl.hidden = false;
    }
  });
}

/* ---------- save-to-playlist picker ---------- */
async function openSaveToPlaylist(videoId) {
  if (!App.me) { location.hash = '#/login'; return; }
  const modal = openModal(
    '<button class="modal-close" type="button" data-close aria-label="Close">&times;</button>' +
    '<h2>Save to playlist</h2>' +
    '<div id="save-list"><p class="mono muted small">loading&hellip;</p></div>' +
    '<form id="save-new-form" class="composer" style="margin-top:14px">' +
      '<input id="save-new-title" type="text" placeholder="New playlist title" maxlength="100" required>' +
      '<button class="btn btn-primary" type="submit">Create + add</button></form>' +
    '<p class="error-box" id="save-error" hidden></p>'
  );
  modal.querySelector('[data-close]').addEventListener('click', closeModal);
  const listEl = modal.querySelector('#save-list');
  const errEl = modal.querySelector('#save-error');

  async function load() {
    try {
      const data = await api.get('/playlists/mine?videoId=' + encodeURIComponent(videoId));
      const playlists = data.playlists || [];
      if (!playlists.length) {
        listEl.innerHTML = '<p class="mono muted small">No playlists yet.</p>';
        return;
      }
      listEl.innerHTML = playlists.map((p) =>
        '<label class="check-row playlist-pick-row">' +
          '<input type="checkbox" data-playlist="' + esc(p.id) + '"' + (p.containsVideo ? ' checked' : '') + '>' +
          '<span class="pick-title">' + esc(p.title) + '</span>' +
          (p.visibility === 'private' ? '<span class="visibility-tag">private</span>' : '') +
          '<span class="mono small muted">' + Number(p.videoCount || 0) + '</span>' +
        '</label>'
      ).join('');
      listEl.querySelectorAll('[data-playlist]').forEach((box) => {
        box.addEventListener('change', async () => {
          box.disabled = true;
          errEl.hidden = true;
          try {
            if (box.checked) {
              await api.post('/playlists/' + encodeURIComponent(box.dataset.playlist) + '/items', { video_id: videoId });
              toast('Added to playlist.', 'success');
            } else {
              await api.del('/playlists/' + encodeURIComponent(box.dataset.playlist) + '/items/' + encodeURIComponent(videoId));
              toast('Removed from playlist.');
            }
            load();
          } catch (err) {
            errEl.textContent = err.message || 'Failed to update playlist.';
            errEl.hidden = false;
            box.checked = !box.checked;
            box.disabled = false;
          }
        });
      });
    } catch (err) {
      listEl.innerHTML = '<div class="error-box">' + esc(err.message || 'Failed to load playlists.') + '</div>';
    }
  }
  load();

  modal.querySelector('#save-new-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    errEl.hidden = true;
    const title = modal.querySelector('#save-new-title').value.trim();
    if (!title) return;
    try {
      const data = await api.post('/playlists', { title });
      await api.post('/playlists/' + encodeURIComponent(data.playlist.id) + '/items', { video_id: videoId });
      modal.querySelector('#save-new-title').value = '';
      toast('Added to "' + data.playlist.title + '".', 'success');
      load();
    } catch (err) {
      errEl.textContent = err.message || 'Failed to create playlist.';
      errEl.hidden = false;
    }
  });
}

/* Save buttons on video cards (views.js videoCard) — one delegated handler. */
document.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-save-video]');
  if (!btn) return;
  e.preventDefault();
  openSaveToPlaylist(btn.dataset.saveVideo);
});

/* ---------- profile Playlists tab ---------- */
function renderPlaylistsTab(host, user, isOwn) {
  host.innerHTML =
    (isOwn
      ? '<div class="profile-actions"><button class="btn btn-primary" type="button" id="new-playlist-btn">+ New playlist</button></div>'
      : '') +
    '<div id="profile-playlists"><p class="mono muted small">loading&hellip;</p></div>';
  const listEl = host.querySelector('#profile-playlists');
  function load() {
    api.get('/playlists/user/' + encodeURIComponent(user.username))
      .then((data) => {
        const playlists = data.playlists || [];
        listEl.innerHTML = playlists.length
          ? '<div class="feed-grid">' + playlists.map(playlistCard).join('') + '</div>'
          : '<div class="empty">No playlists yet.</div>';
      })
      .catch((err) => { listEl.innerHTML = '<div class="error-box">' + esc(err.message) + '</div>'; });
  }
  if (isOwn) {
    host.querySelector('#new-playlist-btn').addEventListener('click', () => {
      openPlaylistDialog({ onDone: load });
    });
  }
  load();
}

/* ---------- playlist page ---------- */
async function renderPlaylistPage(playlistId) {
  const view = document.getElementById('view');
  view.innerHTML = '<p class="mono muted">loading&hellip;</p>';
  let playlist;
  try {
    const data = await api.get('/playlists/' + encodeURIComponent(playlistId), { redirect401: false });
    playlist = data.playlist;
  } catch (err) {
    view.innerHTML = '<div class="error-box">' + esc(err.message || 'Playlist not found.') + '</div>';
    return;
  }
  const items = playlist.items || [];
  const isOwner = !!playlist.isOwner;
  const watchHref = (videoId) => '#/watch/' + encodeURIComponent(videoId) + '?list=' + encodeURIComponent(playlist.id);

  view.innerHTML =
    '<div class="page-head"><h1>' + esc(playlist.title) + '</h1>' +
      (playlist.visibility === 'private' ? '<span class="visibility-tag">private</span>' : '') +
    '</div>' +
    '<div class="channel-row">' + avatarHtml(playlist.owner) +
      '<div class="who"><div class="name">' + authorLink(playlist.owner) + '</div>' +
      '<div class="meta-line">' + items.length + ' video' + (items.length === 1 ? '' : 's') +
        ' &middot; updated ' + esc(timeAgo(playlist.updatedAt)) + '</div></div>' +
      (items.length ? '<a class="btn btn-primary" href="' + watchHref(items[0].video.id) + '">&#9654; Play all</a>' : '') +
    '</div>' +
    (playlist.description ? '<div class="desc-box">' + esc(playlist.description) + '</div>' : '') +
    (isOwner
      ? '<div class="profile-actions">' +
          '<button class="btn" type="button" id="pl-edit-btn">Edit</button>' +
          '<button class="btn" type="button" id="pl-vis-btn">Make ' + (playlist.visibility === 'private' ? 'public' : 'private') + '</button>' +
          '<button class="btn btn-danger" type="button" id="pl-delete-btn">Delete playlist</button>' +
        '</div>'
      : '') +
    '<div id="playlist-items">' +
      (items.length ? items.map((item, i) => playlistItemHtml(item, i, items.length, isOwner, watchHref)).join('')
        : '<div class="empty">No videos in this playlist yet.</div>') +
    '</div>';

  if (!isOwner) return;

  const rerender = () => {
    const y = window.scrollY;
    renderPlaylistPage(playlistId).then(() => window.scrollTo(0, y));
  };

  view.querySelector('#pl-edit-btn').addEventListener('click', () => {
    openPlaylistDialog({ playlist, onDone: rerender });
  });
  view.querySelector('#pl-vis-btn').addEventListener('click', async () => {
    try {
      await api.patch('/playlists/' + encodeURIComponent(playlist.id), {
        visibility: playlist.visibility === 'private' ? 'public' : 'private',
      });
      rerender();
    } catch (err) { showError(err); }
  });
  view.querySelector('#pl-delete-btn').addEventListener('click', async () => {
    if (!window.confirm('Delete this playlist? The videos themselves stay on unfeed.')) return;
    try {
      await api.del('/playlists/' + encodeURIComponent(playlist.id));
      toast('Playlist deleted.');
      location.hash = '#/profile/' + encodeURIComponent(playlist.owner.username);
    } catch (err) { showError(err); }
  });

  view.querySelector('#playlist-items').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-pl-act]');
    if (!btn) return;
    const row = e.target.closest('[data-video-id]');
    if (!row) return;
    const videoId = row.dataset.videoId;
    const act = btn.dataset.plAct;
    try {
      if (act === 'remove') {
        await api.del('/playlists/' + encodeURIComponent(playlist.id) + '/items/' + encodeURIComponent(videoId));
        toast('Removed from playlist.');
        rerender();
      } else if (act === 'up' || act === 'down') {
        const ids = items.map((it) => it.video.id);
        const idx = ids.indexOf(videoId);
        const swap = act === 'up' ? idx - 1 : idx + 1;
        if (swap < 0 || swap >= ids.length) return;
        [ids[idx], ids[swap]] = [ids[swap], ids[idx]];
        await api.patch('/playlists/' + encodeURIComponent(playlist.id) + '/items/order', { video_ids: ids });
        rerender();
      }
    } catch (err) { showError(err); }
  });
}

function playlistItemHtml(item, index, total, isOwner, watchHref) {
  const v = item.video;
  const dur = fmtDuration(v.durationSeconds);
  const thumb = v.thumbnailUrl
    ? '<img src="' + esc(v.thumbnailUrl) + '" alt="" loading="lazy">'
    : '<span class="thumb-fallback">unfeed</span>';
  return '<div class="playlist-item" data-video-id="' + esc(v.id) + '">' +
    '<span class="pl-index mono">' + (index + 1) + '</span>' +
    '<a class="pl-thumb" href="' + watchHref(v.id) + '">' + thumb +
      (dur ? '<span class="duration-tag">' + esc(dur) + '</span>' : '') + '</a>' +
    '<div class="pl-body">' +
      '<h3 class="card-title"><a href="' + watchHref(v.id) + '">' + esc(v.title) + '</a></h3>' +
      '<div class="meta-line">' + authorLink(v.author, true) + ' &middot; ' +
        Number(v.views || 0).toLocaleString() + ' views &middot; ' + esc(timeAgo(v.createdAt)) + '</div>' +
    '</div>' +
    (isOwner
      ? '<div class="pl-controls">' +
          '<button class="btn btn-sm" type="button" data-pl-act="up" aria-label="Move up"' + (index === 0 ? ' disabled' : '') + '>&#9650;</button>' +
          '<button class="btn btn-sm" type="button" data-pl-act="down" aria-label="Move down"' + (index === total - 1 ? ' disabled' : '') + '>&#9660;</button>' +
          '<button class="btn btn-sm btn-danger" type="button" data-pl-act="remove">Remove</button>' +
        '</div>'
      : '') +
  '</div>';
}

window.playlistCard = playlistCard;
window.openPlaylistDialog = openPlaylistDialog;
window.openSaveToPlaylist = openSaveToPlaylist;
window.renderPlaylistsTab = renderPlaylistsTab;
window.renderPlaylistPage = renderPlaylistPage;
