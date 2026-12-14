/* unfeed — watch page: player + fullscreen, reactions, share, comments. */

async function renderWatch(videoId, playlistId) {
  const view = document.getElementById('view');
  view.innerHTML = '<p class="mono muted">loading&hellip;</p>';
  let video;
  try {
    video = await api.get('/videos/' + encodeURIComponent(videoId));
  } catch (err) {
    view.innerHTML = '<div class="error-box">' + esc(err.message || 'Video not found.') + '</div>';
    return;
  }

  const me = App.me;
  const isOwner = !!(me && video.author && me.id === video.author.id);

  view.innerHTML =
    '<div class="watch-wrap"><div class="watch-main">' +
      '<div class="player-wrap" id="player-wrap">' +
        '<video id="player" src="' + esc(video.videoUrl) + '" controls preload="metadata"' +
          (video.thumbnailUrl ? ' poster="' + esc(video.thumbnailUrl) + '"' : '') + '></video>' +
        '<button class="fs-btn" id="fs-btn" type="button" title="Fullscreen" aria-label="Fullscreen">&#9974;</button>' +
      '</div>' +
      '<h1 class="watch-title">' + esc(video.title) + '</h1>' +
      '<div class="meta-line">' + Number(video.views || 0).toLocaleString() + ' views &middot; ' + esc(timeAgo(video.createdAt)) + ' &middot; ' + esc(fullDate(video.createdAt)) + '</div>' +
      '<div id="playlist-queue"></div>' +
      '<div class="watch-actions">' +
        '<span class="seg-pill" id="react-pill">' +
          '<button type="button" id="like-btn" aria-pressed="false">&#9650; Like <span id="like-count">' + Number(video.likes || 0) + '</span></button>' +
          '<button type="button" id="dislike-btn" aria-pressed="false">&#9660; <span id="dislike-count">' + Number(video.dislikes || 0) + '</span></button>' +
        '</span>' +
        '<button class="btn" type="button" id="share-btn">Share</button>' +
        '<button class="btn" type="button" id="save-btn">Save</button>' +
        '<button class="btn" type="button" id="report-video-btn">Report</button>' +
        '<a class="btn" href="#/dmca?url=' + encodeURIComponent(location.origin + location.pathname + '#/watch/' + videoId) + '">Copyright</a>' +
        (isOwner ? '<button class="btn" type="button" id="edit-video-btn">Edit video</button>' : '') +
      '</div>' +
      '<div class="channel-row" id="channel-row"></div>' +
      '<div class="desc-box"><div class="desc-meta">' + esc(Number(video.commentsCount || 0)) + ' comments &middot; uploaded ' + esc(timeAgo(video.createdAt)) + '</div>' +
        (video.description ? esc(video.description) : '<span class="muted">No description.</span>') + '</div>' +
      '<div class="section" id="comments-section"><h2>Comments</h2><div id="comments-host"></div></div>' +
    '</div>' +
    '<aside class="watch-side"><div class="section"><h2>Related</h2><div class="feed-grid" id="related-list" style="grid-template-columns:1fr"></div></div></aside>' +
    '</div>';

  /* --- view count: once per watch-page open, logged in only (API §6) --- */
  if (me) {
    api.post('/videos/' + encodeURIComponent(videoId) + '/view', {})
      .then((d) => {
        if (d && typeof d.views === 'number') {
          const meta = view.querySelector('.meta-line');
          if (meta) meta.innerHTML = Number(d.views).toLocaleString() + ' views &middot; ' + esc(timeAgo(video.createdAt)) + ' &middot; ' + esc(fullDate(video.createdAt));
        }
      })
      .catch(() => { /* view counting must not break playback */ });
  }

  /* --- fullscreen: Fullscreen API, in-page expanded fallback --- */
  const wrap = view.querySelector('#player-wrap');
  const player = view.querySelector('#player');
  view.querySelector('#fs-btn').addEventListener('click', () => {
    if (document.fullscreenElement) { document.exitFullscreen().catch(() => {}); return; }
    if (wrap.requestFullscreen) {
      wrap.requestFullscreen().catch(() => { wrap.classList.toggle('expanded'); });
    } else if (player.webkitEnterFullscreen) {
      try { player.webkitEnterFullscreen(); } catch (_) { wrap.classList.toggle('expanded'); }
    } else {
      wrap.classList.toggle('expanded');
    }
  });
  if (!window.__unfeedFsBound) {
    window.__unfeedFsBound = true;
    document.addEventListener('fullscreenchange', () => {
      if (!document.fullscreenElement) {
        const w = document.getElementById('player-wrap');
        if (w) w.classList.remove('expanded');
      }
    });
  }

  /* --- reactions --- */
  const likeBtn = view.querySelector('#like-btn');
  const dislikeBtn = view.querySelector('#dislike-btn');
  function paintReaction(myReaction) {
    likeBtn.classList.toggle('on', myReaction === 1);
    dislikeBtn.classList.toggle('on', myReaction === -1);
    likeBtn.setAttribute('aria-pressed', myReaction === 1 ? 'true' : 'false');
    dislikeBtn.setAttribute('aria-pressed', myReaction === -1 ? 'true' : 'false');
  }
  paintReaction(video.myReaction || 0);
  async function react(value) {
    if (!me) { location.hash = '#/login'; return; }
    const current = likeBtn.classList.contains('on') ? 1 : (dislikeBtn.classList.contains('on') ? -1 : 0);
    const next = current === value ? 0 : value;
    try {
      const d = await api.post('/videos/' + encodeURIComponent(videoId) + '/react', { value: next });
      view.querySelector('#like-count').textContent = d.likes;
      view.querySelector('#dislike-count').textContent = d.dislikes;
      paintReaction(d.myReaction);
    } catch (err) { showError(err); }
  }
  likeBtn.addEventListener('click', () => react(1));
  dislikeBtn.addEventListener('click', () => react(-1));

  /* --- share panel --- */
  view.querySelector('#share-btn').addEventListener('click', () => openSharePanel(video));
  view.querySelector('#save-btn').addEventListener('click', () => openSaveToPlaylist(videoId));
  view.querySelector('#report-video-btn').addEventListener('click', () => {
    if (!me) { location.hash = '#/login'; return; }
    openReportDialog('video', videoId);
  });

  /* --- channel row (subscribe) --- */
  renderChannelRow(view.querySelector('#channel-row'), video.author, videoId);

  /* --- owner edit --- */
  if (isOwner) {
    view.querySelector('#edit-video-btn').addEventListener('click', () => openEditVideoDialog(video, () => renderWatch(videoId, playlistId)));
  }

  /* --- comments --- */
  renderComments(view.querySelector('#comments-host'), video);

  /* --- related --- */
  const relatedEl = view.querySelector('#related-list');
  const relQ = (video.title || '').split(/\s+/).filter(Boolean).slice(0, 3).join(' ');
  api.get('/videos/related?q=' + encodeURIComponent(relQ))
    .then((data) => {
      const items = (Array.isArray(data) ? data : (data.videos || data.items || []))
        .filter((v) => v.id !== videoId).slice(0, 6);
      relatedEl.innerHTML = items.length ? items.map(videoCard).join('') : '<div class="empty">No related videos.</div>';
    })
    .catch(() => { relatedEl.innerHTML = '<div class="empty">No related videos.</div>'; });

  /* --- playlist queue ("Play all" / ?list=<playlistId>) ---
     User-started queue only: shows position + Next, advances on ended. */
  if (playlistId) {
    const queueEl = view.querySelector('#playlist-queue');
    api.get('/playlists/' + encodeURIComponent(playlistId), { redirect401: false })
      .then((data) => {
        const playlist = data.playlist;
        const items = playlist.items || [];
        const idx = items.findIndex((it) => it.video.id === videoId);
        if (idx === -1) return;
        const next = items[idx + 1] || null;
        const nextHref = next
          ? '#/watch/' + encodeURIComponent(next.video.id) + '?list=' + encodeURIComponent(playlist.id)
          : null;
        queueEl.innerHTML =
          '<div class="playlist-queue-box">' +
            '<span class="mono small">Playlist: <a href="#/playlist/' + esc(playlist.id) + '">' + esc(playlist.title) + '</a>' +
            ' &middot; ' + (idx + 1) + ' of ' + items.length + '</span>' +
            (next
              ? '<a class="btn btn-sm" href="' + nextHref + '">Next: ' + esc(next.video.title) + ' &#9654;</a>'
              : '<span class="mono small muted">last video</span>') +
          '</div>';
        if (next) {
          player.addEventListener('ended', () => { location.hash = nextHref; }, { once: true });
        }
        // Arriving via Play all / Next / queue click: try to play. Browsers
        // may block unmuted autoplay without a prior interaction; the
        // controls are right there if so.
        const playPromise = player.play();
        if (playPromise) playPromise.catch(() => { /* autoplay blocked */ });
      })
      .catch(() => { /* playlist gone or private: watch page still works */ });
  }
}

async function renderChannelRow(host, author, videoId) {
  let profile = null;
  try { profile = await api.get('/users/' + encodeURIComponent(author.username)); } catch (_) { /* fall back to embedded author */ }
  const subs = profile ? profile.subscribersCount : 0;
  const subscribed = profile ? profile.isSubscribed : false;
  const me = App.me;
  host.innerHTML =
    avatarHtml(author) +
    '<div class="who"><div class="name">' + authorLink(author) + '</div>' +
    '<div class="meta-line"><span id="sub-count">' + Number(subs).toLocaleString() + '</span> subscribers</div></div>' +
    (me && author.id !== me.id
      ? '<button class="btn ' + (subscribed ? '' : 'btn-primary') + '" type="button" id="sub-btn">' + (subscribed ? 'Subscribed' : 'Subscribe') + '</button>'
      : '');
  const btn = host.querySelector('#sub-btn');
  if (btn) {
    btn.addEventListener('click', async () => {
      const isSub = btn.textContent.trim() === 'Subscribed';
      try {
        const d = isSub
          ? await api.del('/subscriptions/' + encodeURIComponent(author.username))
          : await api.post('/subscriptions/' + encodeURIComponent(author.username), {});
        host.querySelector('#sub-count').textContent = Number(d.subscribersCount).toLocaleString();
        btn.textContent = d.subscribed ? 'Subscribed' : 'Subscribe';
        btn.classList.toggle('btn-primary', !d.subscribed);
      } catch (err) { showError(err); }
    });
  }
}

/* ---------- share panel ---------- */
function openSharePanel(video) {
  const modal = openModal(
    '<button class="modal-close" type="button" data-close aria-label="Close">&times;</button>' +
    '<h2>Share</h2>' +
    '<div class="field"><label>Send to a friend</label><div id="share-friends"><p class="mono muted small">loading&hellip;</p></div></div>' +
    '<div class="field"><label for="share-text">Copy share text</label>' +
    '<input class="share-text-box" id="share-text" type="text" readonly value="' + esc(shareText(video)) + '">' +
    '<div class="hint">If copy is blocked, select the text above and copy it manually (Ctrl/Cmd+C).</div></div>' +
    '<button class="btn btn-primary" type="button" id="copy-share-btn">Copy share text</button>' +
    '<p class="error-box" id="share-error" hidden></p>'
  );
  modal.querySelector('[data-close]').addEventListener('click', closeModal);
  const textInput = modal.querySelector('#share-text');
  textInput.addEventListener('click', () => textInput.select());
  modal.querySelector('#copy-share-btn').addEventListener('click', async () => {
    const text = textInput.value;
    try {
      await navigator.clipboard.writeText(text);
      toast('Share text copied.', 'success');
    } catch (_) {
      // Manual-copy fallback: select the text so the user can copy it.
      textInput.focus();
      textInput.select();
      try { document.execCommand('copy'); toast('Share text copied.', 'success'); }
      catch (__) {
        const errEl = modal.querySelector('#share-error');
        errEl.textContent = 'Clipboard is blocked — select the text above and copy it manually.';
        errEl.hidden = false;
      }
    }
  });

  // Friends list for send-to-friend.
  const friendsEl = modal.querySelector('#share-friends');
  if (!App.me) {
    friendsEl.innerHTML = '<p class="mono muted small"><a href="#/login">Log in</a> to send to a friend.</p>';
    return;
  }
  api.get('/friends')
    .then((data) => {
      const friends = data.friends || [];
      if (!friends.length) {
        friendsEl.innerHTML = '<p class="mono muted small">No friends yet — add friends in the <a href="#/social">Social tab</a>.</p>';
        return;
      }
      friendsEl.innerHTML = friends.map((f) =>
        '<div class="person-row" style="margin-bottom:6px">' + avatarHtml(f, 'sm') +
        '<span class="who"><span class="name">' + esc(f.displayName || f.username) + '</span> ' + supporterBadge(f, true) + '</span>' +
        '<button class="btn btn-sm" type="button" data-friend="' + esc(f.username) + '">Send</button></div>'
      ).join('');
      friendsEl.querySelectorAll('[data-friend]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          btn.disabled = true;
          try {
            const conv = await api.post('/conversations', { username: btn.dataset.friend });
            await api.post('/conversations/' + encodeURIComponent(conv.conversation.id) + '/messages/share', { videoId: video.id });
            closeModal();
            toast('Video sent.', 'success');
          } catch (err) {
            showError(err);
            btn.disabled = false;
          }
        });
      });
    })
    .catch((err) => { friendsEl.innerHTML = '<div class="error-box">' + esc(err.message) + '</div>'; });
}

/* ---------- owner edit video dialog ---------- */
function openEditVideoDialog(video, onDone) {
  const modal = openModal(
    '<button class="modal-close" type="button" data-close aria-label="Close">&times;</button>' +
    '<h2>Edit video</h2>' +
    '<form id="edit-video-form">' +
      '<div class="field"><label for="ev-title">Title</label>' +
      '<input id="ev-title" name="title" type="text" required maxlength="200" value="' + esc(video.title) + '"></div>' +
      '<div class="field"><label for="ev-desc">Description</label>' +
      '<textarea id="ev-desc" name="description">' + esc(video.description || '') + '</textarea></div>' +
      '<div class="field"><label class="check-row"><input type="checkbox" id="ev-comments" name="commentsEnabled" ' + (video.commentsEnabled === false ? '' : 'checked') + '> Comments enabled</label></div>' +
      '<div class="field"><label for="ev-thumb">Custom thumbnail (image, up to 5 MB)</label>' +
      '<input id="ev-thumb" type="file" accept="image/*"></div>' +
      '<p class="error-box" id="ev-error" hidden></p>' +
      '<button class="btn btn-primary" type="submit">Save changes</button> ' +
      '<button class="btn btn-danger" type="button" id="ev-delete">Delete video</button>' +
    '</form>'
  );
  modal.querySelector('[data-close]').addEventListener('click', closeModal);
  modal.querySelector('#edit-video-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = modal.querySelector('#ev-error');
    errEl.hidden = true;
    const title = modal.querySelector('#ev-title').value.trim();
    const description = modal.querySelector('#ev-desc').value;
    const commentsEnabled = modal.querySelector('#ev-comments').checked;
    const thumbFile = modal.querySelector('#ev-thumb').files[0];
    try {
      await api.patch('/videos/' + encodeURIComponent(video.id), { title, description, commentsEnabled });
      if (thumbFile) {
        const fd = new FormData();
        fd.append('file', thumbFile);
        await api.post('/videos/' + encodeURIComponent(video.id) + '/thumbnail', fd);
      }
      closeModal();
      toast('Video updated.', 'success');
      if (onDone) onDone();
    } catch (err) {
      errEl.textContent = err.message || 'Failed to save changes.';
      errEl.hidden = false;
    }
  });
  modal.querySelector('#ev-delete').addEventListener('click', async () => {
    if (!window.confirm('Delete this video? This cannot be undone.')) return;
    try {
      await api.del('/videos/' + encodeURIComponent(video.id));
      closeModal();
      toast('Video deleted.');
      location.hash = '#/';
    } catch (err) { showError(err); }
  });
}

/* ---------- comments ---------- */
function renderComments(host, video) {
  const me = App.me;
  const isOwner = !!(me && video.author && me.id === video.author.id);
  const disabledNote = video.commentsEnabled === false;

  host.innerHTML =
    (me && !disabledNote
      ? '<form id="comment-form"><div class="field"><label for="comment-body">Add a comment</label>' +
        '<textarea id="comment-body" maxlength="1000" placeholder="Write a comment&hellip;" required></textarea></div>' +
        '<p class="error-box" id="comment-error" hidden></p>' +
        '<button class="btn btn-primary" type="submit">Post comment</button></form>'
      : (disabledNote
        ? '<div class="empty">Comments are disabled on this video.</div>'
        : '<div class="empty"><a href="#/login">Log in</a> to comment.</div>')) +
    '<div id="comment-list" style="margin-top:14px"></div>';

  const listHost = host.querySelector('#comment-list');
  let list;

  function commentHtml(c) {
    const flags = [];
    if (c.pinned) flags.push('pinned');
    if (c.hidden) flags.push('hidden');
    const canMod = !!c.canModerate || isOwner;
    const isOwn = !!c.isOwn || (me && c.author && me.id === c.author.id);
    let actions = '';
    if (isOwn) actions += '<button type="button" data-act="delete">Delete</button>';
    if (canMod) {
      if (!isOwn) actions += '<button type="button" data-act="delete">Delete</button>';
      actions += '<button type="button" data-act="pin">' + (c.pinned ? 'Unpin' : 'Pin') + '</button>';
      actions += '<button type="button" data-act="hide">' + (c.hidden ? 'Unhide' : 'Hide') + '</button>';
      actions += '<button type="button" data-act="ban">Ban author</button>';
      if (!isOwn) actions += '<button type="button" data-act="mod">Make moderator</button>';
    }
    actions += '<button type="button" data-act="report">Report</button>';
    return '<div class="comment' + (c.pinned ? ' pinned' : '') + (c.hidden ? ' hidden-comment' : '') + '" data-id="' + esc(c.id) + '">' +
      avatarHtml(c.author, 'sm') +
      '<div class="c-body"><div class="c-head">' + authorLink(c.author, true) +
        '<span class="mono muted small">' + esc(timeAgo(c.createdAt)) + '</span>' +
        (flags.length ? '<span class="c-flags">[' + flags.join(', ') + ']</span>' : '') + '</div>' +
      '<div class="c-text">' + esc(c.body) + '</div>' +
      '<div class="c-actions">' + actions + '</div></div></div>';
  }

  list = pagedList(listHost, async (cursor) => {
    const q = cursor ? ('?cursor=' + encodeURIComponent(cursor) + '&limit=20') : '?limit=20';
    const page = await api.get('/videos/' + encodeURIComponent(video.id) + '/comments' + q);
    if (Array.isArray(page)) return { items: page, nextCursor: null };
    return { items: page.items || page.comments || [], nextCursor: page.nextCursor || null };
  }, commentHtml, 'No comments yet.');

  // Comment actions (event delegation).
  listHost.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const commentEl = e.target.closest('.comment');
    if (!commentEl) return;
    const cid = commentEl.dataset.id;
    const act = btn.dataset.act;
    try {
      if (act === 'delete') {
        if (!window.confirm('Delete this comment?')) return;
        await api.del('/comments/' + encodeURIComponent(cid));
        commentEl.remove();
        toast('Comment deleted.');
      } else if (act === 'pin') {
        const pinned = btn.textContent.trim() === 'Pin';
        await api.post('/comments/' + encodeURIComponent(cid) + '/pin', { pinned });
        list.reload();
      } else if (act === 'hide') {
        const hidden = btn.textContent.trim() === 'Hide';
        await api.post('/comments/' + encodeURIComponent(cid) + '/hide', { hidden });
        list.reload();
      } else if (act === 'ban') {
        if (!window.confirm('Ban this author from your channel? Their comments will be hidden from other viewers.')) return;
        await api.post('/comments/' + encodeURIComponent(cid) + '/ban', {});
        toast('Author banned from your channel.', 'success');
        list.reload();
      } else if (act === 'mod') {
        await api.post('/comments/' + encodeURIComponent(cid) + '/make-moderator', {});
        toast('Author is now a moderator of your channel.', 'success');
      } else if (act === 'report') {
        if (!me) { location.hash = '#/login'; return; }
        openReportDialog('comment', cid);
      }
    } catch (err) { showError(err); }
  });

  // Composer submit.
  const form = host.querySelector('#comment-form');
  if (form) {
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const errEl = host.querySelector('#comment-error');
      errEl.hidden = true;
      const body = host.querySelector('#comment-body').value.trim();
      if (!body) return;
      try {
        await api.post('/videos/' + encodeURIComponent(video.id) + '/comments', { body });
        host.querySelector('#comment-body').value = '';
        toast('Comment posted.', 'success');
        list.reload();
      } catch (err) {
        errEl.textContent = err.message || 'Failed to post comment.';
        errEl.hidden = false;
      }
    });
  }
}

window.renderWatch = renderWatch;
