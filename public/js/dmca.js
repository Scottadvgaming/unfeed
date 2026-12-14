/* unfeed — DMCA takedown / counter-notice page (#/dmca). Public, no
   account needed. Submissions go to POST /api/dmca and are reviewed in
   the admin panel. */

function renderDmca(prefillUrl) {
  const view = document.getElementById('view');
  view.innerHTML =
    '<div class="page-head"><h1>Copyright / DMCA</h1><span class="mono">takedown &amp; counter-notice</span></div>' +
    '<div class="dmca-policy">' +
      '<p>If you believe content on Unfeed infringes your copyright, send a takedown notice using the form below. ' +
      'You do not need an account. Valid notices are reviewed and the infringing content is removed.</p>' +
      '<p><strong>Repeat infringers:</strong> accounts that repeatedly upload infringing content will be terminated.</p>' +
      '<p><strong>Counter-notice:</strong> if your content was removed and you believe that was a mistake or ' +
      'misidentification, use the same form and choose &ldquo;Counter-notice&rdquo;.</p>' +
      '<p class="muted">Knowingly submitting a false notice can create legal liability. Only submit a notice for ' +
      'content you own or are authorized to act for.</p>' +
    '</div>' +
    '<form id="dmca-form" novalidate>' +
      '<div class="field"><label for="dmca-type">Request type</label>' +
        '<select id="dmca-type" name="type">' +
          '<option value="takedown">Takedown notice — remove infringing content</option>' +
          '<option value="counter_notice">Counter-notice — my content was removed in error</option>' +
        '</select></div>' +
      '<div class="field"><label for="dmca-name">Your full name</label>' +
        '<input type="text" id="dmca-name" name="name" maxlength="200" autocomplete="name" required></div>' +
      '<div class="field"><label for="dmca-company">Company / organization (optional)</label>' +
        '<input type="text" id="dmca-company" name="company" maxlength="200" autocomplete="organization"></div>' +
      '<div class="field"><label for="dmca-email">Your email</label>' +
        '<input type="email" id="dmca-email" name="email" maxlength="320" autocomplete="email" required>' +
        '<div class="hint">Used only to contact you about this request.</div></div>' +
      '<div class="field"><label for="dmca-work" id="dmca-work-label">Copyrighted work</label>' +
        '<textarea id="dmca-work" name="workDescription" maxlength="5000" required ' +
        'placeholder="Describe the copyrighted work you believe has been infringed."></textarea></div>' +
      '<div class="field"><label for="dmca-urls" id="dmca-urls-label">URL(s) of the infringing content on Unfeed</label>' +
        '<textarea id="dmca-urls" name="infringingUrls" maxlength="5000" required ' +
        'placeholder="One URL per line"></textarea>' +
        '<div class="hint">One URL per line. Copy the address from the video page.</div></div>' +
      '<div class="field"><label class="check-row">' +
        '<input type="checkbox" id="dmca-good-faith" required>' +
        '<span>I have a good-faith belief that the use of the material described above is not authorized by ' +
        'the copyright owner, its agent, or the law.</span></label></div>' +
      '<div class="field"><label class="check-row">' +
        '<input type="checkbox" id="dmca-accuracy" required>' +
        '<span>Under penalty of perjury, I state that the information in this notice is accurate and that I am ' +
        'the copyright owner or authorized to act on behalf of the copyright owner.</span></label></div>' +
      '<div class="field"><label for="dmca-signature">Electronic signature (type your full name)</label>' +
        '<input type="text" id="dmca-signature" name="signature" maxlength="200" required></div>' +
      '<div id="dmca-error"></div>' +
      '<button class="btn btn-primary" type="submit" id="dmca-submit">Submit request</button>' +
    '</form>';

  const form = view.querySelector('#dmca-form');
  const typeSel = view.querySelector('#dmca-type');
  const urlsInput = view.querySelector('#dmca-urls');
  if (prefillUrl) urlsInput.value = prefillUrl;

  typeSel.addEventListener('change', () => {
    const counter = typeSel.value === 'counter_notice';
    view.querySelector('#dmca-urls-label').textContent = counter
      ? 'URL(s) of the content that was removed'
      : 'URL(s) of the infringing content on Unfeed';
    view.querySelector('#dmca-work-label').textContent = counter
      ? 'Content that was removed'
      : 'Copyrighted work';
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errHost = view.querySelector('#dmca-error');
    errHost.innerHTML = '';
    const btn = view.querySelector('#dmca-submit');
    const payload = {
      type: typeSel.value,
      name: view.querySelector('#dmca-name').value.trim(),
      company: view.querySelector('#dmca-company').value.trim(),
      email: view.querySelector('#dmca-email').value.trim(),
      workDescription: view.querySelector('#dmca-work').value.trim(),
      infringingUrls: urlsInput.value.trim(),
      goodFaith: view.querySelector('#dmca-good-faith').checked,
      accuracy: view.querySelector('#dmca-accuracy').checked,
      signature: view.querySelector('#dmca-signature').value.trim(),
    };
    // Client-side checks mirror the server; server validation is authoritative.
    const missing = [];
    if (!payload.name) missing.push('your full name');
    if (!payload.email) missing.push('your email');
    if (!payload.workDescription) missing.push('a description of the copyrighted work');
    if (!payload.infringingUrls) missing.push('at least one URL');
    if (!payload.goodFaith) missing.push('the good-faith statement');
    if (!payload.accuracy) missing.push('the accuracy statement');
    if (!payload.signature) missing.push('your electronic signature');
    if (missing.length) {
      errHost.innerHTML = '<div class="error-box">Please provide: ' + esc(missing.join(', ')) + '.</div>';
      return;
    }
    btn.disabled = true;
    btn.textContent = 'Submitting…';
    try {
      await api.post('/dmca', payload, { redirect401: false });
      view.innerHTML =
        '<div class="page-head"><h1>Copyright / DMCA</h1></div>' +
        '<div class="empty">Request received. We will review it and contact you at the email you provided if we need more information.</div>' +
        '<p><a href="#/">Back to Unfeed</a></p>';
      window.scrollTo(0, 0);
    } catch (err) {
      errHost.innerHTML = '<div class="error-box">' + esc(err.message || 'Submission failed. Please try again.') + '</div>';
      btn.disabled = false;
      btn.textContent = 'Submit request';
    }
  });
}

window.renderDmca = renderDmca;
