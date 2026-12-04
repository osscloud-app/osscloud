// phone.js: calls a phone link in the CRM through the person's phone.
//
// The front door adds this script to CRM pages of workspaces with phone
// lines (X-Oss-Phone, edge/caddy/Caddyfile). A click on a tel: link (a
// person's phone field, a task's phone line) is sent to the launcher, which
// dials it from the person's line; the person shown on a record page goes
// with it, so the call is filed on them. Outside the launcher, it opens the
// launcher in a small window to dial. Other clicks are left alone.
(() => {
  const me = document.currentScript;
  const launcher = me && me.dataset.launcher;
  if (!launcher || !/^https:\/\/[a-z0-9.-]+(:\d+)?$/.test(launcher) || window.ossPhone) return;
  window.ossPhone = true;
  const framed = window.parent !== window;

  // The person whose record page is open (/object/person/<id>).
  const personId = () => (/\/object\/person\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/.exec(location.pathname) || [])[1] || '';

  addEventListener('click', (e) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = e.target instanceof Element && e.target.closest('a[href^="tel:"]');
    if (!a) return;
    const number = decodeURIComponent(a.getAttribute('href').slice(4)).replace(/[^+0-9]/g, '');
    if (number.replace(/\D/g, '').length < 7) return;
    e.preventDefault();
    e.stopPropagation();
    const pid = personId();
    if (framed) {
      window.parent.postMessage({ type: 'oss:phone-dial', number, personId: pid }, launcher);
    } else {
      window.open(`${launcher}/#phone-dial=${encodeURIComponent(number)}${pid ? `&person=${pid}` : ''}`, 'oss-phone', 'popup,width=420,height=720');
    }
  }, true);
})();
