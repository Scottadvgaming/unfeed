/* unfeed — auth screens: sign up / log in / log out. */

function authFormHtml(kind) {
  const isSignup = kind === 'signup';
  return '<div class="auth-box">' +
    '<h1>' + (isSignup ? 'Sign up' : 'Log in') + '</h1>' +
    '<form id="auth-form">' +
      '<div class="field"><label for="auth-username">Username</label>' +
      '<input id="auth-username" name="username" type="text" autocomplete="username" required minlength="3" maxlength="20" pattern="[a-zA-Z0-9_]+" title="3–20 characters: letters, numbers, underscore">' +
      '<div class="hint">3–20 characters, letters, numbers, underscore only.</div></div>' +
      '<div class="field"><label for="auth-password">Password</label>' +
      '<input id="auth-password" name="password" type="password" autocomplete="' + (isSignup ? 'new-password' : 'current-password') + '" required minlength="8">' +
      '<div class="hint">Minimum 8 characters.</div></div>' +
      '<p class="error-box" id="auth-error" hidden></p>' +
      '<button class="btn btn-primary" type="submit">' + (isSignup ? 'Create account' : 'Log in') + '</button>' +
    '</form>' +
    '<p class="switch">' + (isSignup
      ? 'Already have an account? <a href="#/login">Log in</a>'
      : 'No account yet? <a href="#/signup">Sign up</a>') + '</p>' +
  '</div>';
}

function wireAuthForm(kind) {
  const form = document.getElementById('auth-form');
  const errEl = document.getElementById('auth-error');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    errEl.hidden = true;
    const username = form.username.value.trim();
    const password = form.password.value;
    const btn = form.querySelector('button[type="submit"]');
    btn.disabled = true;
    try {
      const data = await api.post('/auth/' + kind, { username, password });
      App.setMe(data.user);
      toast(kind === 'signup' ? 'Account created.' : 'Logged in.', 'success');
      location.hash = '#/';
    } catch (err) {
      errEl.textContent = err.message || (kind === 'signup' ? 'Sign up failed.' : 'Log in failed.');
      errEl.hidden = false;
    } finally {
      btn.disabled = false;
    }
  });
}

function renderLogin() {
  const view = document.getElementById('view');
  view.innerHTML = authFormHtml('login');
  wireAuthForm('login');
}

function renderSignup() {
  const view = document.getElementById('view');
  view.innerHTML = authFormHtml('signup');
  wireAuthForm('signup');
}

async function doLogout() {
  try { await api.post('/auth/logout', {}); } catch (_) { /* session may already be gone */ }
  App.setMe(null);
  toast('Logged out.');
  location.hash = '#/login';
}

window.renderLogin = renderLogin;
window.renderSignup = renderSignup;
window.doLogout = doLogout;
