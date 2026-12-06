// Lightweight toast notification — exposes window.toast(msg, type)
(function () {
  if (window.toast) return;

  let container = null;
  function ensureContainer() {
    if (container) return container;
    container = document.createElement('div');
    container.className = 'toast-container';
    document.body.appendChild(container);
    return container;
  }

  window.toast = function (message, type = 'info', duration = 3500) {
    const c = ensureContainer();
    const el = document.createElement('div');
    el.className = `toast toast-${type}`;
    el.innerHTML = `
      <span class="toast-icon">${type === 'success' ? '✓' : type === 'error' ? '✕' : type === 'warning' ? '⚠' : 'ℹ'}</span>
      <span class="toast-msg"></span>
      <button class="toast-close" aria-label="Kapat">×</button>`;
    el.querySelector('.toast-msg').textContent = message;

    const close = () => {
      el.classList.remove('show');
      setTimeout(() => el.remove(), 250);
    };
    el.querySelector('.toast-close').onclick = close;

    c.appendChild(el);
    requestAnimationFrame(() => el.classList.add('show'));
    if (duration > 0) setTimeout(close, duration);
  };
})();
