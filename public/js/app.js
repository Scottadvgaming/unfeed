/* unfeed — shell wiring + hash router. */

const App = {
  me: null,
  supporterEnabled: null, // cached from GET /supporter/status; null = unknown

  /* Whether the Supporter tier is switched on. Cached after the first
   * fetch; defaults to false (hidden) when the check fails, so the
   * Supporter panel can never appear while the tier is disabled. */
  async ensureSupporterEnabled() {
    if (this.supporterEnabled !== null) return this.supporterEnabled;
    try {
      const st = await api.get('/supporter/status', { redirect401: false });
      this.supporterEnabled = !!st.supporterEnabled;
    } catch (_) {
      this.supporterEnabled = false;
    }
    return this.supporterEnabled;
  },

  async ensureMe() {
    if (this.me) return this.me;
    try {
      const data = await api.get('/auth/me', { redirect401: false });
      this.me = data.user || null;
    } catch (_) {
      this.me = null;
    }
    this.paintShell();
    return this.me;
  },

  async refreshMe() {
    try {
      const data = await api.get('/auth/me', { redirect401: false });
      this.me = data.user || null;
    } catch (_) { this.me = null; }
    this.paintShell();
    return this.me;
  },

  setMe(user) {
    this.me = user || null;
    this.paintShell();
    if (user) this.refreshUnread();
  },

  paintShell() {
    const slot = document.getElementById('avatar-slot');
    const me = this.me;
    if (me && me.avatarUrl) {
      slot.innerHTML = '<img src="' + esc(me.avatarUrl) + '" alt="' + esc(me.displayName || me.username) + '">';
    } else {
      slot.textContent = me ? initials(me.displayName || me.username) : '?';
    }
    document.getElementById('avatar-btn').setAttribute('aria-label', me ? 'Account: ' + (me.displayName || me.username) : 'Account');
  },

  async refreshUnread() {
    if (!this.me) { setBellBadge(0); return; }
    try {
      const data = await api.get('/notifications?limit=1', { redirect401: false });
      setBellBadge(data.unreadCount || 0);
    } catch (_) { /* bell stays quiet on failure */ }
  },
};

function setBellBadge(n) {
  const badge = document.getElementById('bell-badge');
  badge.textContent = n > 99 ? '99+' : String(n);
  badge.hidden = !n;
}

/* ---------- notifications bell ---------- */
function wireBell() {
  const btn = document.getElementById('bell-btn');
  const panel = document.getElementById('bell-panel');
  const menu = document.getElementById('account-menu');
  btn.addEventListener('click', async (e) => {
    e.stopPropagation();
    menu.hidden = true;
    if (!panel.hidden) { panel.hidden = true; return; }
    if (!App.me) { location.hash = '#/login'; return; }
    panel.hidden = false;
    btn.setAttribute('aria-expanded', 'true');
    panel.innerHTML = '<div class="panel-head"><span>Notifications</span><button type="button" id="mark-read">Mark all read</button></div><p class="notif-empty">loading&hellip;</p>';
    panel.querySelector('#mark-read').addEventListener('click', async (ev) => {
      ev.stopPropagation();
      try {
        await api.post('/notifications/read-all', {});
        setBellBadge(0);
        panel.querySelectorAll('.notif-item.unread').forEach((el) => el.classList.remove('unread'));
        toast('All notifications marked read.');
      } catch (err) { showError(err); }
    });
    try {
      const data = await api.get('/notifications?limit=20');
      setBellBadge(data.unreadCount || 0);
      const items = data.notifications || [];
      if (!items.length) {
        panel.insertAdjacentHTML('beforeend', '<p class="notif-empty">No notifications yet.</p>');
        return;
      }
      const list = document.createElement('div');
      list.innerHTML = items.map((n) => {
        const actor = n.actor;
        const label = n.message || notificationLabel(n);
        return '<button type="button" class="notif-item' + (n.read ? '' : ' unread') + '" data-nid="' + esc(n.id) + '"' +
          ' data-type="' + esc(n.type) + '" data-video="' + esc(n.videoId || '') + '"' +
          ' data-actor="' + esc(actor ? actor.username : '') + '">' +
          esc(label) +
          '<div class="n-meta">' + (actor ? esc(actor.displayName || actor.username) + ' ' + supporterBadge(actor, true) + ' &middot; ' : '') + esc(timeAgo(n.createdAt)) + '</div></button>';
      }).join('');
      panel.appendChild(list);
      list.addEventListener('click', (ev) => {
        const item = ev.target.closest('.notif-item');
        if (!item) return;
        panel.hidden = true;
        const type = item.dataset.type;
        if (item.dataset.video && (type === 'upload' || type === 'comment')) {
          location.hash = '#/watch/' + item.dataset.video;
        } else if (item.dataset.actor) {
          location.hash = '#/profile/' + item.dataset.actor;
        } else if (type === 'friend_request' || type === 'friend_accepted') {
          location.hash = '#/social';
        }
      });
    } catch (err) {
      panel.insertAdjacentHTML('beforeend', '<div class="error-box">' + esc(err.message) + '</div>');
    }
  });
  document.addEventListener('click', (e) => {
    if (!panel.hidden && !panel.contains(e.target) && e.target !== btn) panel.hidden = true;
  });
}

function notificationLabel(n) {
  switch (n.type) {
    case 'upload': return 'New video uploaded';
    case 'subscriber': return 'New subscriber';
    case 'comment': return 'New comment on your video';
    case 'friend_request': return 'New friend request';
    case 'friend_accepted': return 'Friend request accepted';
    default: return 'Notification';
  }
}

/* ---------- account menu ---------- */
function wireAccountMenu() {
  const btn = document.getElementById('avatar-btn');
  const menu = document.getElementById('account-menu');
  const bellPanel = document.getElementById('bell-panel');
  btn.addEventListener('click', async (e) => {
    e.stopPropagation();
    bellPanel.hidden = true;
    if (!menu.hidden) { menu.hidden = true; return; }
    const me = App.me;
    if (!me) {
      menu.innerHTML = '<ul class="menu-list">' +
        '<li><a href="#/login">Log in</a></li>' +
        '<li><a href="#/signup">Sign up</a></li>' +
        '<li><a href="#/dmca">Copyright / DMCA</a></li></ul>';
    } else {
      // The Supporter entry only exists while the tier is switched on
      // (SUPPORTER_ENABLED on the server); otherwise it is hidden entirely.
      const supporterOn = await App.ensureSupporterEnabled();
      menu.innerHTML = '<ul class="menu-list">' +
        '<li><a href="#/you">' + avatarHtml(me, 'sm') + ' ' + esc(me.displayName || me.username) + ' ' + supporterBadge(me) + '</a></li>' +
        '<li><a href="#/profile/' + esc(me.username) + '">View public profile</a></li>' +
        (supporterOn ? '<li><button type="button" id="menu-supporter">Supporter' + (isSupporter(me) ? ' — active' : '') + '</button></li>' : '') +
        (me.isAdmin ? '<li><a href="#/admin/reports">Admin: Reports</a></li>' : '') +
        (me.isAdmin ? '<li><a href="#/admin/dmca">Admin: DMCA requests</a></li>' : '') +
        '<li><a href="#/dmca">Copyright / DMCA</a></li>' +
        '<li><button type="button" id="menu-logout">Log out</button></li></ul>';
      const supBtn = menu.querySelector('#menu-supporter');
      if (supBtn) supBtn.addEventListener('click', () => { menu.hidden = true; openSupporterPanel(); });
      menu.querySelector('#menu-logout').addEventListener('click', () => { menu.hidden = true; doLogout(); });
    }
    menu.hidden = false;
    btn.setAttribute('aria-expanded', 'true');
  });
  document.addEventListener('click', (e) => {
    if (!menu.hidden && !menu.contains(e.target) && e.target !== btn && !btn.contains(e.target)) menu.hidden = true;
  });
  menu.addEventListener('click', (e) => {
    if (e.target.closest('a')) menu.hidden = true;
  });
}

/* ---------- router ---------- */
const ROUTES = [
  { re: /^#\/$/, route: 'home', render: () => renderHome() },
  { re: /^#\/most-viewed$/, route: 'most-viewed', render: () => renderMostViewed() },
  { re: /^#\/subscriptions$/, route: 'subscriptions', render: () => renderSubscriptionsFeed(), auth: true },
  { re: /^#\/search(?:\?(.*))?$/, route: 'search', render: (m) => renderSearch(new URLSearchParams(m[1] || '')) },
  { re: /^#\/watch\/([^/?#]+)(?:\?(.*))?$/, route: 'watch', render: (m) => renderWatch(decodeURIComponent(m[1]), new URLSearchParams(m[2] || '').get('list')) },
  { re: /^#\/playlist\/([^/?#]+)$/, route: 'playlist', render: (m) => renderPlaylistPage(decodeURIComponent(m[1])) },
  { re: /^#\/profile\/([^/?#]+)$/, route: 'profile', render: (m) => renderProfile(decodeURIComponent(m[1])) },
  { re: /^#\/social\/([^/?#]+)$/, route: 'social', render: (m) => renderThread(decodeURIComponent(m[1])), auth: true },
  { re: /^#\/social$/, route: 'social', render: () => renderSocial(), auth: true },
  { re: /^#\/you$/, route: 'you', render: async () => {
      const me = await App.ensureMe();
      if (!me) { location.hash = '#/login'; return; }
      renderProfile(me.username);
    }, auth: true },
  { re: /^#\/admin\/reports$/, route: 'admin', render: () => renderReports(), auth: true },
  { re: /^#\/admin\/dmca$/, route: 'admin', render: () => renderDmcaAdmin(), auth: true },
  { re: /^#\/dmca(?:\?(.*))?$/, route: 'dmca', render: (m) => renderDmca(new URLSearchParams(m[1] || '').get('url')) },
  { re: /^#\/login$/, route: 'login', render: () => renderLogin() },
  { re: /^#\/signup$/, route: 'signup', render: () => renderSignup() },
];

function setActiveTab(route) {
  const map = { home: 'home', 'most-viewed': 'most-viewed', social: 'social', you: 'you', subscriptions: 'home' };
  const key = map[route] || null;
  document.querySelectorAll('[data-route]').forEach((el) => {
    el.classList.toggle('active', !!key && el.dataset.route === key);
  });
}

async function route() {
  const hash = location.hash || '#/';
  closeModal();
  document.getElementById('bell-panel').hidden = true;
  document.getElementById('account-menu').hidden = true;
  for (const r of ROUTES) {
    const m = hash.match(r.re);
    if (!m) continue;
    if (r.auth) {
      const me = await App.ensureMe();
      if (!me) { location.hash = '#/login'; return; }
    }
    setActiveTab(r.route);
    window.scrollTo(0, 0);
    try {
      await r.render(m);
    } catch (err) {
      document.getElementById('view').innerHTML = '<div class="error-box">' + esc(err.message || 'Failed to load this page.') + '</div>';
    }
    return;
  }
  // Unknown hash → home.
  location.hash = '#/';
}

/* ---------- boot ---------- */
function wireShell() {
  // Search form → #/search?q=...
  document.getElementById('search-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const q = document.getElementById('search-input').value.trim();
    location.hash = '#/search?q=' + encodeURIComponent(q);
    if (location.hash === '#/search?q=' + encodeURIComponent(q)) route();
  });
  // Upload triggers.
  document.getElementById('rail-upload').addEventListener('click', () => openUploadDialog());
  document.getElementById('tab-upload').addEventListener('click', () => openUploadDialog());
  // One delegated handler for every "Message" button ([data-message] in
  // Social/people-search/friends lists): open or create the conversation.
  document.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-message]');
    if (!btn || btn.disabled) return;
    if (!App.me) { location.hash = '#/login'; return; }
    btn.disabled = true;
    try {
      const conv = await api.post('/conversations', { username: btn.dataset.message });
      location.hash = '#/social/' + conv.conversation.id;
    } catch (err) {
      showError(err);
      btn.disabled = false;
    }
  });
  wireBell();
  wireAccountMenu();
  window.addEventListener('hashchange', route);
}

window.App = App;
document.addEventListener('DOMContentLoaded', async () => {
  wireShell();
  await App.ensureMe();
  await App.ensureSupporterEnabled();
  await App.refreshUnread();
  route();
});
