/* unfeed — Social tab: people search, friend requests, friends,
   conversations; thread view with text composer, share-a-video picker,
   send-video-file via chunked upload. */

function renderSocial() {
  const view = document.getElementById('view');
  view.innerHTML =
    '<div class="page-head"><h1>Social</h1><span class="mono">friends &amp; messages</span></div>' +
    '<div class="social-grid">' +
      '<div>' +
        '<div class="section"><h2>Find people</h2>' +
          '<form id="people-search-form" class="composer" style="margin-bottom:10px">' +
            '<input id="people-search-input" type="search" placeholder="search by username or name" aria-label="Search people">' +
            '<button class="btn" type="submit">Search</button></form>' +
          '<div id="people-results"></div></div>' +
        '<div class="section"><h2>Friend requests</h2><div id="requests-host"><p class="mono muted small">loading&hellip;</p></div></div>' +
        '<div class="section"><h2>Friends</h2><div id="friends-host"><p class="mono muted small">loading&hellip;</p></div></div>' +
      '</div>' +
      '<div>' +
        '<div class="section"><h2>Conversations</h2><div id="convs-host"><p class="mono muted small">loading&hellip;</p></div></div>' +
        '<div class="section"><h2>Requests setting</h2>' +
          '<label class="check-row"><input type="checkbox" id="allow-requests-toggle"> Allow friend requests</label>' +
          '<p class="hint small muted">When off, other people see &ldquo;Not accepting requests&rdquo; on your profile.</p></div>' +
      '</div>' +
    '</div>';

  const me = App.me;
  const toggle = view.querySelector('#allow-requests-toggle');
  toggle.checked = me ? me.allowFriendRequests !== false : true;
  toggle.addEventListener('change', async () => {
    try {
      const data = await api.patch('/users/me', { allowFriendRequests: toggle.checked });
      if (data && data.user) App.setMe(data.user);
      toast(toggle.checked ? 'Friend requests allowed.' : 'Friend requests off.', 'success');
    } catch (err) {
      showError(err);
      toggle.checked = !toggle.checked;
    }
  });

  loadFriendsSection(view);
  loadConversations(view);

  view.querySelector('#people-search-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const q = view.querySelector('#people-search-input').value.trim();
    const resultsEl = view.querySelector('#people-results');
    if (q.length < 1) { resultsEl.innerHTML = ''; return; }
    resultsEl.innerHTML = '<p class="mono muted small">searching&hellip;</p>';
    try {
      const data = await api.get('/people/search?q=' + encodeURIComponent(q));
      const users = data.users || [];
      if (!users.length) { resultsEl.innerHTML = '<div class="empty">No people match &ldquo;' + esc(q) + '&rdquo;.</div>'; return; }
      resultsEl.innerHTML = users.map(personRowHtml).join('');
      resultsEl.querySelectorAll('[data-add-friend]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          try {
            await api.post('/friends/request', { username: btn.dataset.addFriend });
            btn.replaceWith(Object.assign(document.createElement('span'), { className: 'mono small muted', textContent: 'Request sent' }));
            toast('Friend request sent.', 'success');
            loadFriendsSection(view);
          } catch (err) { showError(err); }
        });
      });
    } catch (err) {
      resultsEl.innerHTML = '<div class="error-box">' + esc(err.message) + '</div>';
    }
  });
}

function personRowHtml(u) {
  const status = u.friendRequestStatus;
  let action = '';
  if (status === 'accepted' || u.isFriend) {
    action = '<button class="btn btn-sm" type="button" data-message="' + esc(u.username) + '">Message</button>';
  } else if (status === 'pending_outgoing') {
    action = '<span class="mono small muted">Request sent</span>';
  } else if (status === 'pending_incoming') {
    action = '<span class="mono small muted">Request incoming — see below</span>';
  } else if (u.allowFriendRequests === false) {
    action = '<span class="mono small muted">Not accepting requests</span>';
  } else {
    action = '<button class="btn btn-sm btn-primary" type="button" data-add-friend="' + esc(u.username) + '">Add friend</button>';
  }
  return '<div class="person-row">' + avatarHtml(u, 'sm') +
    '<span class="who"><a class="author-name" href="#/profile/' + esc(u.username) + '">' + esc(u.displayName || u.username) + '</a> ' + supporterBadge(u, true) +
    '<br><span class="mono small muted">@' + esc(u.username) + '</span></span>' + action + '</div>';
}

function loadFriendsSection(view) {
  const reqHost = view.querySelector('#requests-host');
  const friendsHost = view.querySelector('#friends-host');
  api.get('/friends')
    .then((data) => {
      const incoming = data.pendingIncoming || [];
      const outgoing = data.pendingOutgoing || [];
      const friends = data.friends || [];
      let html = '';
      if (!incoming.length && !outgoing.length) html = '<div class="empty">No pending requests.</div>';
      html += incoming.map((r) =>
        '<div class="person-row">' + avatarHtml(r.user, 'sm') +
        '<span class="who"><span class="name">' + esc(r.user.displayName || r.user.username) + '</span> ' + supporterBadge(r.user, true) +
        '<br><span class="mono small muted">wants to be friends</span></span>' +
        '<button class="btn btn-sm btn-primary" type="button" data-accept="' + esc(r.friendship.id) + '">Accept</button>' +
        '<button class="btn btn-sm" type="button" data-decline="' + esc(r.friendship.id) + '">Decline</button></div>'
      ).join('');
      html += outgoing.map((r) =>
        '<div class="person-row">' + avatarHtml(r.user, 'sm') +
        '<span class="who"><span class="name">' + esc(r.user.displayName || r.user.username) + '</span> ' + supporterBadge(r.user, true) +
        '<br><span class="mono small muted">request sent — awaiting reply</span></span></div>'
      ).join('');
      reqHost.innerHTML = html;
      reqHost.querySelectorAll('[data-accept]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          try {
            await api.post('/friends/respond', { friendshipId: btn.dataset.accept, accept: true });
            toast('Friend request accepted.', 'success');
            loadFriendsSection(view);
            loadConversations(view);
          } catch (err) { showError(err); }
        });
      });
      reqHost.querySelectorAll('[data-decline]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          try {
            await api.post('/friends/respond', { friendshipId: btn.dataset.decline, accept: false });
            toast('Friend request declined.');
            loadFriendsSection(view);
          } catch (err) { showError(err); }
        });
      });

      friendsHost.innerHTML = friends.length
        ? friends.map((f) =>
          '<div class="person-row">' + avatarHtml(f, 'sm') +
          '<span class="who"><a class="author-name" href="#/profile/' + esc(f.username) + '">' + esc(f.displayName || f.username) + '</a> ' + supporterBadge(f, true) +
          '<br><span class="mono small muted">@' + esc(f.username) + '</span></span>' +
          '<button class="btn btn-sm" type="button" data-message="' + esc(f.username) + '">Message</button>' +
          '<button class="btn btn-sm btn-danger" type="button" data-unfriend="' + esc(f.id) + '">Remove</button></div>'
        ).join('')
        : '<div class="empty">No friends yet. Search above to add people.</div>';
      friendsHost.querySelectorAll('[data-unfriend]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          if (!window.confirm('Remove this friend? Your conversation will be deleted.')) return;
          try {
            await api.del('/friends/' + encodeURIComponent(btn.dataset.unfriend));
            toast('Friend removed.');
            loadFriendsSection(view);
            loadConversations(view);
          } catch (err) { showError(err); }
        });
      });
    })
    .catch((err) => {
      reqHost.innerHTML = '<div class="error-box">' + esc(err.message) + '</div>';
      friendsHost.innerHTML = '<div class="error-box">' + esc(err.message) + '</div>';
    });
}

function loadConversations(view) {
  const host = view.querySelector('#convs-host');
  if (!host) return;
  api.get('/conversations')
    .then((data) => {
      const convs = data.conversations || [];
      if (!convs.length) { host.innerHTML = '<div class="empty">No conversations yet. Message a friend to start one.</div>'; return; }
      host.innerHTML = convs.map((c) => {
        const other = c.otherUser || {};
        const last = c.lastMessage;
        const preview = last
          ? (last.kind === 'text' ? (last.body || '') : (last.kind === 'shared_video' ? 'Shared a video' : 'Sent a video file'))
          : 'No messages yet';
        return '<a class="conv-row" href="#/social/' + esc(c.id) + '">' + avatarHtml(other, 'sm') +
          '<span class="who"><span class="name">' + esc(other.displayName || other.username) + '</span> ' + supporterBadge(other, true) +
          '<br><span class="preview">' + esc(preview) + '</span></span>' +
          (c.unreadCount ? '<span class="unread-dot">' + Number(c.unreadCount) + '</span>' : '') + '</a>';
      }).join('');
    })
    .catch((err) => { host.innerHTML = '<div class="error-box">' + esc(err.message) + '</div>'; });
}

/* ---------- thread view ---------- */
async function renderThread(conversationId) {
  const view = document.getElementById('view');
  view.innerHTML = '<p class="mono muted">loading&hellip;</p>';
  let data;
  try {
    data = await api.get('/conversations/' + encodeURIComponent(conversationId) + '/messages?limit=30');
  } catch (err) {
    view.innerHTML = '<div class="error-box">' + esc(err.message || 'Conversation not found.') + '</div>';
    return;
  }
  // Newest first from the API; display oldest → newest.
  const messages = (data.messages || []).slice().reverse();
  // The other participant: from the newest message's sender, or load conversations list.
  let other = null;
  const me = App.me;
  for (const m of messages) {
    if (m.sender && m.sender.id !== (me && me.id)) { other = m.sender; break; }
  }
  if (!other) {
    try {
      const convs = await api.get('/conversations');
      const conv = (convs.conversations || []).find((c) => c.id === conversationId);
      if (conv) other = conv.otherUser;
    } catch (_) { /* leave unknown */ }
  }

  view.innerHTML =
    '<p><a href="#/social">&larr; All conversations</a></p>' +
    '<div class="thread-head">' + avatarHtml(other) +
      '<div class="who"><div class="name">' + (other ? '<a class="author-name" href="#/profile/' + esc(other.username) + '">' + esc(other.displayName || other.username) + '</a> ' + supporterBadge(other) : 'Conversation') + '</div>' +
      (other ? '<div class="mono small muted">@' + esc(other.username) + '</div>' : '') + '</div></div>' +
    '<div class="thread"><div class="messages" id="messages-list"></div>' +
    '<div id="thread-more" class="center" style="margin-bottom:12px"></div>' +
    '<div class="watch-actions" style="margin:0 0 12px">' +
      '<button class="btn btn-sm" type="button" id="share-video-btn">Share a video</button>' +
      '<button class="btn btn-sm" type="button" id="send-file-btn">Send video file</button>' +
      '<input type="file" id="dm-file-input" accept="video/mp4,video/webm,video/quicktime,.mp4,.webm,.mov" hidden>' +
    '</div>' +
    '<div id="dm-progress" hidden><div class="progress"><div class="bar"></div><div class="pct"></div></div><p class="error-box" id="dm-error" hidden></p></div>' +
    '<form id="msg-form" class="composer"><input id="msg-input" type="text" placeholder="Write a message&hellip;" autocomplete="off" maxlength="2000" required>' +
    '<button class="btn btn-primary" type="submit">Send</button></form>' +
    '<p class="error-box" id="msg-error" hidden></p></div>';

  const listEl = view.querySelector('#messages-list');
  let before = null; // oldest loaded message id, for paging older messages
  if (messages.length) before = messages[0].id;
  let hasMore = (data.nextCursor != null) || messages.length >= 30;

  function messageHtml(m) {
    const mine = me && m.sender && m.sender.id === me.id;
    let inner = '';
    if (m.kind === 'text') {
      inner = esc(m.body || '');
    } else if (m.kind === 'shared_video' && m.video) {
      inner = '<a class="shared-video" href="#/watch/' + esc(m.video.id) + '">' +
        (m.video.thumbnailUrl ? '<img src="' + esc(m.video.thumbnailUrl) + '" alt="">' : '') +
        '<br>' + esc(m.video.title || 'Shared video') + '</a>';
    } else if (m.kind === 'video_file') {
      inner = m.fileUrl
        ? '<video src="' + esc(m.fileUrl) + '" controls preload="metadata"></video>'
        : '<span class="muted">Video file' + (m.fileSize ? ' (' + esc(fmtBytes(m.fileSize)) + ')' : '') + '</span>';
    } else {
      inner = esc(m.body || '');
    }
    return '<div class="msg ' + (mine ? 'mine' : 'theirs') + '">' + inner +
      '<div class="msg-meta">' + esc(mine ? 'you' : (m.sender ? (m.sender.displayName || m.sender.username) : '')) +
      ' &middot; ' + esc(timeAgo(m.createdAt)) + '</div></div>';
  }

  function renderAll() {
    listEl.innerHTML = messages.length
      ? messages.map(messageHtml).join('')
      : '<div class="empty">No messages yet — say hello.</div>';
    const moreEl = view.querySelector('#thread-more');
    if (hasMore && messages.length) {
      moreEl.innerHTML = '<button class="btn btn-sm" type="button" id="load-older">Load older messages</button>';
      moreEl.querySelector('#load-older').addEventListener('click', loadOlder);
    } else {
      moreEl.innerHTML = '';
    }
    listEl.scrollIntoView({ block: 'end' });
  }

  async function loadOlder() {
    if (!before) return;
    try {
      const d = await api.get('/conversations/' + encodeURIComponent(conversationId) + '/messages?before=' + encodeURIComponent(before) + '&limit=30');
      const older = (d.messages || []).slice().reverse();
      if (older.length) {
        messages.unshift(...older);
        before = older[0].id;
      }
      hasMore = d.nextCursor != null;
      renderAll();
    } catch (err) { showError(err); }
  }

  renderAll();

  // Text composer.
  view.querySelector('#msg-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = view.querySelector('#msg-error');
    errEl.hidden = true;
    const input = view.querySelector('#msg-input');
    const body = input.value.trim();
    if (!body) return;
    try {
      const msg = await api.post('/conversations/' + encodeURIComponent(conversationId) + '/messages', { kind: 'text', body });
      const created = msg.message || msg;
      messages.push(created);
      input.value = '';
      renderAll();
    } catch (err) {
      errEl.textContent = err.message || 'Failed to send message.';
      errEl.hidden = false;
    }
  });

  // Share-a-video picker.
  view.querySelector('#share-video-btn').addEventListener('click', () => openVideoPickerDialog(conversationId, (msg) => {
    messages.push(msg.message || msg);
    renderAll();
  }));

  // Send video file (chunked dm_video upload).
  const fileInput = view.querySelector('#dm-file-input');
  view.querySelector('#send-file-btn').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files[0];
    if (!file) return;
    const prog = view.querySelector('#dm-progress');
    const bar = prog.querySelector('.bar');
    const pct = prog.querySelector('.pct');
    const errEl = view.querySelector('#dm-error');
    prog.hidden = false;
    errEl.hidden = true;
    try {
      const done = await uploadChunked(file, {
        purpose: 'dm_video',
        conversationId,
        onProgress: (received, total) => {
          const p = total ? Math.round((received / total) * 100) : 0;
          bar.style.width = p + '%';
          pct.textContent = p + '%';
        },
      });
      prog.hidden = true;
      fileInput.value = '';
      const msg = done.message || done;
      messages.push(msg);
      toast('Video sent.', 'success');
      renderAll();
    } catch (err) {
      errEl.textContent = err.message || 'Upload failed.';
      errEl.hidden = false;
      prog.hidden = true;
    }
  });
}

/* Share-a-video picker dialog: search videos, pick one to share into the thread. */
function openVideoPickerDialog(conversationId, onShared) {
  const modal = openModal(
    '<button class="modal-close" type="button" data-close aria-label="Close">&times;</button>' +
    '<h2>Share a video</h2>' +
    '<form id="picker-search-form" class="composer" style="margin-bottom:12px">' +
      '<input id="picker-search-input" type="search" placeholder="search videos" aria-label="Search videos">' +
      '<button class="btn" type="submit">Search</button></form>' +
    '<div id="picker-results"><p class="mono muted small">Search for a video to share.</p></div>' +
    '<p class="error-box" id="picker-error" hidden></p>'
  );
  modal.querySelector('[data-close]').addEventListener('click', closeModal);
  const resultsEl = modal.querySelector('#picker-results');
  modal.querySelector('#picker-search-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const q = modal.querySelector('#picker-search-input').value.trim();
    if (!q) return;
    resultsEl.innerHTML = '<p class="mono muted small">searching&hellip;</p>';
    try {
      const data = await api.get('/videos/search?q=' + encodeURIComponent(q));
      const videos = data.videos || [];
      if (!videos.length) { resultsEl.innerHTML = '<div class="empty">No videos match &ldquo;' + esc(q) + '&rdquo;.</div>'; return; }
      resultsEl.innerHTML = videos.map((v) =>
        '<div class="person-row">' +
        (v.thumbnailUrl ? '<img src="' + esc(v.thumbnailUrl) + '" alt="" style="width:72px;aspect-ratio:16/9;object-fit:cover;border:1.5px solid var(--ink)">' : '') +
        '<span class="who"><span class="name">' + esc(v.title) + '</span><br><span class="mono small muted">' + esc(v.author ? (v.author.displayName || v.author.username) : '') + '</span></span>' +
        '<button class="btn btn-sm btn-primary" type="button" data-share-video="' + esc(v.id) + '">Share</button></div>'
      ).join('');
      resultsEl.querySelectorAll('[data-share-video]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          btn.disabled = true;
          try {
            const msg = await api.post('/conversations/' + encodeURIComponent(conversationId) + '/messages/share', { videoId: btn.dataset.shareVideo });
            closeModal();
            toast('Video shared.', 'success');
            if (onShared) onShared(msg);
          } catch (err) {
            const errEl = modal.querySelector('#picker-error');
            errEl.textContent = err.message || 'Failed to share video.';
            errEl.hidden = false;
            btn.disabled = false;
          }
        });
      });
    } catch (err) {
      resultsEl.innerHTML = '<div class="error-box">' + esc(err.message) + '</div>';
    }
  });
}

window.renderSocial = renderSocial;
window.renderThread = renderThread;
