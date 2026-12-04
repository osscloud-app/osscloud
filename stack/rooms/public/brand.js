// Shows the workspace's logo (People > Branding) in the room's top bar.
(function () {
  var img = document.getElementById('brand-logo');
  if (!img) return;
  fetch('/.oss-brand/brand.json', { cache: 'no-cache' })
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(function (b) {
      if (!b || !b.logo || !/^logo\.(png|webp|svg)$/.test(b.logo)) return;
      img.src = '/.oss-brand/' + b.logo;
      img.hidden = false;
      if (img.parentNode) img.parentNode.classList.add('has-logo');
    })
    .catch(function () {});
})();
