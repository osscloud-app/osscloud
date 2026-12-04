// The unsubscribe confirm page: shows the address from the link and the
// workspace logo, and posts the form back to the same link.
(() => {
  const $ = (id) => document.getElementById(id);

  // /email/unsubscribe/<id>/<email>/<hash> or /email/dnc/<id>/<email>/<hash>
  const parts = location.pathname.split('/');
  let email = '';
  try { email = decodeURIComponent(parts[4] || ''); } catch (e) { email = ''; }
  if (!/^[^\s@]+@[^\s@]+$/.test(email)) email = '';

  const say = (el, before, after) => {
    if (!email) return;
    const who = document.createElement('span');
    who.className = 'who';
    who.textContent = email;
    el.replaceChildren(before, who, after);
  };
  say($('askText'), "We'll stop sending marketing emails to ", '.');
  say($('doneText'), "We won't send any more marketing emails to ", '.');

  fetch('/.oss-brand/brand.json', { cache: 'no-cache' })
    .then((r) => (r.ok ? r.json() : null))
    .then((b) => {
      if (!b || !/^logo\.(png|webp|svg)$/.test(b.logo || '')) return;
      const img = $('logo');
      img.addEventListener('load', () => { img.hidden = false; });
      img.src = `/.oss-brand/${b.logo}`;
    })
    .catch(() => {});

  $('form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    $('go').disabled = true;
    $('error').hidden = true;
    try {
      const r = await fetch(location.pathname, { method: 'POST', body: new URLSearchParams({ unsubscribe_all: '1' }), credentials: 'omit' });
      if (!r.ok) throw new Error(String(r.status));
      $('ask').hidden = true;
      $('done').hidden = false;
    } catch (e) {
      $('error').hidden = false;
      $('go').disabled = false;
    }
  });
})();
