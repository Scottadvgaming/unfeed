/* unfeed — profiles: public page, edit dialog, moderators tab. */

async function renderProfile(username) {
  const view = document.getElementById('view');
  view.innerHTML = '<p class="mono muted">loading&hellip;</p>';
  let data;
  try {
    data = await api.get('/users/' + encodeURIComponent(username));
  } catch (err) {
    view.innerHTML = '<div class="error-box">' + esc(err.message || 'Profile not found.') + '</div>';
    return;
  }
  const user = data.user;
  const me = App.me;
  const isOwn = !!(me && me.id === user.id);
  const accent = user.accentColor || '#c6f135';

  view.innerHTML =
    '<div class="banner" style="' + (user.bannerUrl ? '' : 'background:' + esc(accent)) + '">' +
      (user.bannerUrl ? '<img src="' + esc(user.bannerUrl) + '" alt="">' : '') + '</div>' +
    '<div class="profile-head">' + avatarHtml(user, 'lg') +
      '<div class="profile-id"><h1>' + esc(user.displayName || user.username) + ' ' + supporterBadge(user) + '</h1>' +
      '<div class="handle">@' + esc(user.username) + (user.isAdmin ? ' &middot; admin' : '') + '</div></div>' +
    '</div>' +
    (user.bio ? '<p style="white-space:pre-wrap">' + esc(user.bio) + '</p>' : '') +
    '<p class="mono small muted">' +
      (user.location ? '&#9873; ' + esc(user.location) + ' &nbsp;' : '') +
      (user.website ? '<a href="' + esc(user.website) + '" target="_blank" rel="noopener">' + esc(user.website) + '</a>' : '') +
    '</p>' +
    '<div class="profile-stats">' +
      '<span><b>' + Number(data.videosCount || 0) + '</b> videos</span>' +
      '<span><b>' + Number(data.totalViews || 0).toLocaleString() + '</b> views</span>' +
      '<span><b>' + Number(data.totalLikes || 0).toLocaleString() + '</b> likes</span>' +
      '<span><b id="profile-sub-count">' + Number(data.subscribersCount || 0).toLocaleString() + '</b> subscribers</span>' +
    '</div>' +
    '<div class="profile-actions" id="profile-actions"></div>' +
    '<div class="tabs" role="tablist">' +
      '<button type="button" class="active" data-tab="videos">Videos</button>' +
      '<button type="button" data-tab="playlists">Playlists</button>' +
      (isOwn ? '<button type="button" data-tab="moderators">Moderators</button>' : '') +
    '</div>' +
    '<div id="profile-tab-host"></div>';

  wireProfileActions(view.querySelector('#profile-actions'), data, isOwn);
  wireProfileTabs(view, user, isOwn);
}

function wireProfileActions(host, data, isOwn) {
  const user = data.user;
  const me = App.me;
  host.innerHTML = '';
  if (isOwn) {
    const editBtn = document.createElement('button');
    editBtn.className = 'btn btn-primary';
    editBtn.type = 'button';
    editBtn.textContent = 'Edit profile';
    editBtn.addEventListener('click', () => openEditProfileDialog(user, () => renderProfile(user.username)));
    host.appendChild(editBtn);
    return;
  }
  if (!me) {
    host.innerHTML = '<a class="btn" href="#/login">Log in to subscribe or add as friend</a>';
    return;
  }
  // Subscribe button.
  const subBtn = document.createElement('button');
  subBtn.className = 'btn' + (data.isSubscribed ? '' : ' btn-primary');
  subBtn.type = 'button';
  subBtn.textContent = data.isSubscribed ? 'Subscribed' : 'Subscribe';
  subBtn.addEventListener('click', async () => {
    try {
      const d = subBtn.textContent.trim() === 'Subscribed'
        ? await api.del('/subscriptions/' + encodeURIComponent(user.username))
        : await api.post('/subscriptions/' + encodeURIComponent(user.username), {});
      subBtn.textContent = d.subscribed ? 'Subscribed' : 'Subscribe';
      subBtn.classList.toggle('btn-primary', !d.subscribed);
      const countEl = document.getElementById('profile-sub-count');
      if (countEl) countEl.textContent = Number(d.subscribersCount).toLocaleString();
    } catch (err) { showError(err); }
  });
  host.appendChild(subBtn);

  // Friend / Message buttons.
  if (data.isFriend) {
    const msgBtn = document.createElement('button');
    msgBtn.className = 'btn';
    msgBtn.type = 'button';
    msgBtn.textContent = 'Message';
    msgBtn.addEventListener('click', async () => {
      try {
        const conv = await api.post('/conversations', { username: user.username });
        location.hash = '#/social/' + conv.conversation.id;
      } catch (err) { showError(err); }
    });
    host.appendChild(msgBtn);
  } else if (data.friendRequestStatus === 'pending') {
    const pend = document.createElement('span');
    pend.className = 'mono small muted';
    pend.textContent = 'Friend request pending';
    host.appendChild(pend);
  } else if (data.allowFriendRequests === false) {
    const na = document.createElement('span');
    na.className = 'mono small muted';
    na.textContent = 'Not accepting requests';
    host.appendChild(na);
  } else {
    const addBtn = document.createElement('button');
    addBtn.className = 'btn';
    addBtn.type = 'button';
    addBtn.textContent = 'Add friend';
    addBtn.addEventListener('click', async () => {
      try {
        await api.post('/friends/request', { username: user.username });
        addBtn.replaceWith(Object.assign(document.createElement('span'), { className: 'mono small muted', textContent: 'Friend request sent' }));
        toast('Friend request sent.', 'success');
      } catch (err) { showError(err); }
    });
    host.appendChild(addBtn);
  }
}

function wireProfileTabs(view, user, isOwn) {
  const host = view.querySelector('#profile-tab-host');
  const tabs = view.querySelectorAll('.tabs [data-tab]');
  function show(tab) {
    tabs.forEach((t) => t.classList.toggle('active', t.dataset.tab === tab));
    if (tab === 'videos') {
      host.innerHTML = '<div id="profile-videos"></div>';
      pagedList(host.querySelector('#profile-videos'), async (cursor) => {
        const q = cursor ? ('?cursor=' + encodeURIComponent(cursor) + '&limit=20') : '?limit=20';
        const page = await api.get('/users/' + encodeURIComponent(user.username) + '/videos' + q);
        if (Array.isArray(page)) return { items: page, nextCursor: null };
        return { items: page.items || page.videos || [], nextCursor: page.nextCursor || null };
      }, videoCard, 'No videos yet.', { listClass: 'feed-grid' });
    } else if (tab === 'playlists') {
      renderPlaylistsTab(host, user, isOwn);
    } else if (tab === 'moderators') {
      renderModeratorsTab(host);
    }
  }
  tabs.forEach((t) => t.addEventListener('click', () => show(t.dataset.tab)));
  show('videos');
}

/* ---------- own profile: moderators tab ---------- */
function renderModeratorsTab(host) {
  host.innerHTML =
    '<div class="section"><h2>Moderators</h2>' +
    '<form id="add-mod-form" class="composer" style="margin-bottom:12px">' +
      '<input id="add-mod-username" type="text" placeholder="username" required minlength="3" maxlength="20">' +
      '<button class="btn btn-primary" type="submit">Add moderator</button></form>' +
    '<p class="error-box" id="mod-error" hidden></p>' +
    '<div id="mod-list"><p class="mono muted small">loading&hellip;</p></div></div>' +
    '<div class="section"><h2>Banned from this channel</h2><div id="ban-list"><p class="mono muted small">loading&hellip;</p></div></div>';

  const modList = host.querySelector('#mod-list');
  const banList = host.querySelector('#ban-list');
  const errEl = host.querySelector('#mod-error');

  function loadMods() {
    api.get('/channels/me/moderators')
      .then((data) => {
        const mods = data.moderators || [];
        modList.innerHTML = mods.length
          ? mods.map((m) => '<div class="person-row">' + avatarHtml(m, 'sm') +
              '<span class="who"><span class="name">' + esc(m.displayName || m.username) + '</span> ' + supporterBadge(m, true) + '<br><span class="mono small muted">@' + esc(m.username) + '</span></span>' +
              '<button class="btn btn-sm" type="button" data-remove-mod="' + esc(m.id) + '">Remove</button></div>').join('')
          : '<div class="empty">No moderators yet.</div>';
        modList.querySelectorAll('[data-remove-mod]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            try {
              await api.del('/channels/me/moderators/' + encodeURIComponent(btn.dataset.removeMod));
              toast('Moderator removed.');
              loadMods();
            } catch (err) { showError(err); }
          });
        });
      })
      .catch((err) => { modList.innerHTML = '<div class="error-box">' + esc(err.message) + '</div>'; });
  }
  function loadBans() {
    api.get('/channels/me/bans')
      .then((data) => {
        const bans = data.bans || [];
        banList.innerHTML = bans.length
          ? bans.map((b) => '<div class="person-row">' + avatarHtml(b, 'sm') +
              '<span class="who"><span class="name">' + esc(b.displayName || b.username) + '</span> ' + supporterBadge(b, true) + '<br><span class="mono small muted">@' + esc(b.username) + '</span></span>' +
              '<button class="btn btn-sm" type="button" data-unban="' + esc(b.id) + '">Unban</button></div>').join('')
          : '<div class="empty">Nobody is banned from this channel.</div>';
        banList.querySelectorAll('[data-unban]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            try {
              await api.del('/channels/me/bans/' + encodeURIComponent(btn.dataset.unban));
              toast('User unbanned.', 'success');
              loadBans();
            } catch (err) { showError(err); }
          });
        });
      })
      .catch((err) => { banList.innerHTML = '<div class="error-box">' + esc(err.message) + '</div>'; });
  }
  loadMods();
  loadBans();

  host.querySelector('#add-mod-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    errEl.hidden = true;
    const username = host.querySelector('#add-mod-username').value.trim();
    try {
      await api.post('/channels/me/moderators', { username });
      host.querySelector('#add-mod-username').value = '';
      toast('Moderator added.', 'success');
      loadMods();
    } catch (err) {
      errEl.textContent = err.message || 'Failed to add moderator.';
      errEl.hidden = false;
    }
  });
}

/* ---------- edit profile dialog ---------- */
function openEditProfileDialog(user, onDone) {
  const modal = openModal(
    '<button class="modal-close" type="button" data-close aria-label="Close">&times;</button>' +
    '<h2>Edit profile</h2>' +
    '<form id="edit-profile-form">' +
      '<div class="field"><label>Photo</label><div style="display:flex;gap:10px;align-items:center">' + avatarHtml(user) +
      '<input id="ep-avatar" type="file" accept="image/*"></div>' +
      '<div class="hint"><button type="button" class="btn btn-sm" id="ep-avatar-remove">Remove photo</button></div></div>' +
      '<div class="field"><label>Banner</label><input id="ep-banner" type="file" accept="image/*">' +
      '<div class="hint"><button type="button" class="btn btn-sm" id="ep-banner-remove">Remove banner</button></div></div>' +
      '<div class="field"><label for="ep-display">Display name</label>' +
      '<input id="ep-display" name="displayName" type="text" maxlength="50" value="' + esc(user.displayName || '') + '"></div>' +
      '<div class="field"><label for="ep-username">Username</label>' +
      '<input id="ep-username" name="username" type="text" minlength="3" maxlength="20" pattern="[a-zA-Z0-9_]+" value="' + esc(user.username) + '">' +
      '<div class="hint">3–20 characters, letters, numbers, underscore only.</div></div>' +
      '<div class="field"><label for="ep-bio">Bio</label><textarea id="ep-bio" name="bio" maxlength="500">' + esc(user.bio || '') + '</textarea></div>' +
      '<div class="field"><label for="ep-location">Location</label><input id="ep-location" name="location" type="text" maxlength="100" value="' + esc(user.location || '') + '"></div>' +
      '<div class="field"><label for="ep-website">Website</label><input id="ep-website" name="website" type="url" maxlength="200" value="' + esc(user.website || '') + '"></div>' +
      '<div class="field"><label for="ep-accent">Accent color</label><input id="ep-accent" name="accentColor" type="color" value="' + esc(user.accentColor || '#c6f135') + '"></div>' +
      '<div class="field"><label class="check-row"><input type="checkbox" id="ep-allow" name="allowFriendRequests" ' + (user.allowFriendRequests === false ? '' : 'checked') + '> Allow friend requests</label></div>' +
      '<p class="error-box" id="ep-error" hidden></p>' +
      '<button class="btn btn-primary" type="submit">Save profile</button>' +
    '</form>'
  );
  modal.querySelector('[data-close]').addEventListener('click', closeModal);

  modal.querySelector('#ep-avatar-remove').addEventListener('click', async () => {
    try { await api.del('/users/me/avatar'); toast('Photo removed.', 'success'); if (onDone) onDone(); closeModal(); }
    catch (err) { showError(err); }
  });
  modal.querySelector('#ep-banner-remove').addEventListener('click', async () => {
    try { await api.del('/users/me/banner'); toast('Banner removed.', 'success'); if (onDone) onDone(); closeModal(); }
    catch (err) { showError(err); }
  });

  modal.querySelector('#edit-profile-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = modal.querySelector('#ep-error');
    errEl.hidden = true;
    const patch = {
      displayName: modal.querySelector('#ep-display').value.trim(),
      username: modal.querySelector('#ep-username').value.trim(),
      bio: modal.querySelector('#ep-bio').value,
      location: modal.querySelector('#ep-location').value.trim(),
      website: modal.querySelector('#ep-website').value.trim(),
      accentColor: modal.querySelector('#ep-accent').value,
      allowFriendRequests: modal.querySelector('#ep-allow').checked,
    };
    const avatarFile = modal.querySelector('#ep-avatar').files[0];
    const bannerFile = modal.querySelector('#ep-banner').files[0];
    try {
      const data = await api.patch('/users/me', patch);
      if (avatarFile) {
        const fd = new FormData();
        fd.append('file', avatarFile);
        await api.post('/users/me/avatar', fd);
      }
      if (bannerFile) {
        const fd = new FormData();
        fd.append('file', bannerFile);
        await api.post('/users/me/banner', fd);
      }
      if (data && data.user) App.setMe(data.user);
      closeModal();
      toast('Profile saved.', 'success');
      if (onDone) onDone();
    } catch (err) {
      errEl.textContent = err.message || 'Failed to save profile.';
      errEl.hidden = false;
    }
  });
}

window.renderProfile = renderProfile;
window.openEditProfileDialog = openEditProfileDialog;
