/* unfeed — feeds: home (newest first), most viewed, subscriptions, search. */

function feedPage(path, emptyText) {
  return async (cursor) => {
    const q = cursor ? ('?cursor=' + encodeURIComponent(cursor) + '&limit=20') : '?limit=20';
    const page = await api.get(path + q);
    if (Array.isArray(page)) return { items: page, nextCursor: null };
    return { items: page.items || page.videos || [], nextCursor: page.nextCursor || null };
  };
}

function renderFeedInto(view, title, sub, fetchPage, emptyText) {
  view.innerHTML = '<div class="page-head"><h1>' + esc(title) + '</h1>' +
    (sub ? '<span class="mono">' + esc(sub) + '</span>' : '') + '</div>' +
    '<div id="feed-host"></div>';
  pagedList(view.querySelector('#feed-host'), fetchPage, (v) => videoCard(v), emptyText, { listClass: 'feed-grid' });
}

function renderHome() {
  const view = document.getElementById('view');
  renderFeedInto(view, 'Latest', 'newest first', feedPage('/videos'), 'No videos yet.');
}

function renderMostViewed() {
  const view = document.getElementById('view');
  renderFeedInto(view, 'Most viewed', 'by views', feedPage('/videos/most-viewed'), 'No videos yet.');
}

function renderSubscriptionsFeed() {
  const view = document.getElementById('view');
  renderFeedInto(view, 'Subscriptions', 'channels you follow', feedPage('/feed/subscriptions'), 'No videos from your subscriptions yet.');
}

/* Search: bar results + popular searches + Most viewed + Related lists. */
function renderSearch(params) {
  const q = (params.get('q') || '').trim();
  const view = document.getElementById('view');
  view.innerHTML =
    '<div class="page-head"><h1>Search</h1>' +
    (q ? '<span class="mono">results for &ldquo;' + esc(q) + '&rdquo;</span>' : '') + '</div>' +
    '<div id="search-results"></div>' +
    '<div class="section"><h2>Popular searches</h2><div id="popular-list"><p class="mono muted small">loading&hellip;</p></div></div>' +
    '<div class="section"><h2>Most viewed</h2><div class="feed-grid" id="search-most"></div></div>' +
    (q ? '<div class="section"><h2>Related to &ldquo;' + esc(q) + '&rdquo;</h2><div class="feed-grid" id="search-related"></div></div>' : '');

  const resultsEl = view.querySelector('#search-results');
  const popularEl = view.querySelector('#popular-list');

  // Popular searches + (when q) search results come from one call.
  api.get('/videos/search?q=' + encodeURIComponent(q))
    .then((data) => {
      const terms = data.popularSearches || [];
      popularEl.innerHTML = terms.length
        ? terms.map((t) => '<a class="btn btn-sm" style="margin:0 6px 6px 0" href="#/search?q=' + encodeURIComponent(t) + '">' + esc(t) + '</a>').join('')
        : '<p class="mono muted small">No popular searches yet.</p>';
      if (q) {
        const videos = data.videos || [];
        if (!videos.length) {
          resultsEl.innerHTML = '<div class="empty">No videos match &ldquo;' + esc(q) + '&rdquo;.</div>';
        } else {
          resultsEl.innerHTML = '<div class="feed-grid">' + videos.map(videoCard).join('') + '</div>';
        }
      }
    })
    .catch((err) => {
      popularEl.innerHTML = '<div class="error-box">' + esc(err.message) + '</div>';
      if (q) resultsEl.innerHTML = '<div class="error-box">' + esc(err.message) + '</div>';
    });

  // Most viewed list (top 6).
  api.get('/videos/most-viewed?limit=6')
    .then((page) => {
      const items = Array.isArray(page) ? page : (page.items || []);
      view.querySelector('#search-most').innerHTML = items.length
        ? items.map(videoCard).join('')
        : '<div class="empty">No videos yet.</div>';
    })
    .catch((err) => { view.querySelector('#search-most').innerHTML = '<div class="error-box">' + esc(err.message) + '</div>'; });

  // Related-to-search list, ordered by views.
  if (q) {
    api.get('/videos/related?q=' + encodeURIComponent(q))
      .then((data) => {
        const items = Array.isArray(data) ? data : (data.videos || data.items || []);
        view.querySelector('#search-related').innerHTML = items.length
          ? items.map(videoCard).join('')
          : '<div class="empty">Nothing related found.</div>';
      })
      .catch((err) => { view.querySelector('#search-related').innerHTML = '<div class="error-box">' + esc(err.message) + '</div>'; });
  }
}

window.renderHome = renderHome;
window.renderMostViewed = renderMostViewed;
window.renderSubscriptionsFeed = renderSubscriptionsFeed;
window.renderSearch = renderSearch;
