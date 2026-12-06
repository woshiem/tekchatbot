// Shared theme handler (dark/light). Loaded on every page.
// The inline <head> snippet applies the saved theme before paint to avoid a flash;
// this file provides the toggle + keeps any toggle buttons' icon in sync.
(function () {
  function current() {
    return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
  }

  function syncButtons(theme) {
    document.querySelectorAll('[data-theme-toggle]').forEach(function (btn) {
      btn.textContent = theme === 'light' ? '🌙' : '☀️';
      btn.title = theme === 'light' ? 'Karanlık temaya geç' : 'Aydınlık temaya geç';
      btn.setAttribute('aria-label', btn.title);
    });
  }

  window.toggleTheme = function () {
    var next = current() === 'light' ? 'dark' : 'light';
    if (next === 'light') document.documentElement.dataset.theme = 'light';
    else document.documentElement.removeAttribute('data-theme');
    try { localStorage.setItem('theme', next); } catch (e) {}
    syncButtons(next);
  };

  document.addEventListener('DOMContentLoaded', function () { syncButtons(current()); });
})();
