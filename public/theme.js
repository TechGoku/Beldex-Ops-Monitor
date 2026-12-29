/* Applies the saved theme before the first paint (loaded as a classic script in <head>),
   and keeps <meta name="theme-color"> in step with the theme that is actually shown. */
(function () {
  var COLORS = { light: '#f5f5f7', dark: '#000000' };
  var mq = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  function saved() {
    try { var t = localStorage.getItem('theme'); return t === 'light' || t === 'dark' ? t : 'auto'; } catch (e) { return 'auto'; }
  }
  function apply() {
    var t = saved();
    var root = document.documentElement;
    if (t === 'auto') root.removeAttribute('data-theme'); else root.setAttribute('data-theme', t);
    var shown = t === 'auto' ? (mq && mq.matches ? 'dark' : 'light') : t;
    var metas = document.querySelectorAll('meta[name="theme-color"]');
    for (var i = 0; i < metas.length; i++) metas[i].setAttribute('content', COLORS[shown]);
    return shown;
  }
  window.bdxTheme = {
    get: saved,
    set: function (t) { try { localStorage.setItem('theme', t); } catch (e) { /* private mode */ } return apply(); },
    apply: apply,
  };
  apply();
  if (mq) {
    if (mq.addEventListener) mq.addEventListener('change', apply); else if (mq.addListener) mq.addListener(apply);
  }
  document.addEventListener('DOMContentLoaded', apply);
})();
