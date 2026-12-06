(function () {
  const token = localStorage.getItem('token');
  if (!token) { window.location.href = '/login'; return; }
  let user = JSON.parse(localStorage.getItem('user') || '{}');

  const T = (k) => (window.i18n ? window.i18n.t(k) : k);
  window.logout = () => { localStorage.clear(); window.location.href = '/chat'; };

  function authFetch(url, opts = {}) {
    opts.headers = Object.assign({ 'Authorization': 'Bearer ' + token }, opts.headers || {});
    return fetch(url, opts);
  }
  function fmt(n) {
    const loc = (window.i18n && window.i18n.lang === 'en') ? 'en-US' : 'tr-TR';
    return (n || 0).toLocaleString(loc);
  }

  function setBalance(n) {
    document.getElementById('curBalance').textContent = fmt(n);
    user.tokenBalance = n;
    localStorage.setItem('user', JSON.stringify(user));
  }

  async function loadBalance() {
    const res = await authFetch('/api/user/stats');
    if (res.status === 401) {
      const cur = localStorage.getItem('token');
      if (cur && cur !== token) { location.reload(); return; }   // başka sekmede şifre değişti
      localStorage.clear(); location.href = '/login'; return;
    }
    if (!res.ok) return;
    const d = await res.json();
    setBalance(d.tokenBalance || 0);
  }

  // ── Packages: open the order / free popup ─────
  function openModal(icon, title, body) {
    document.getElementById('orderIcon').textContent = icon;
    document.getElementById('orderTitle').textContent = title;
    document.getElementById('orderBody').textContent = body;
    document.getElementById('orderModal').classList.add('show');
  }
  window.openOrder = function (amountLabel) {
    openModal('📦', amountLabel + ' ' + T('redeem.unit'), T('redeem.orderNote'));
  };
  window.openFree = function () {
    openModal('🎁', T('redeem.free50Title'), T('redeem.free50Note'));
  };
  window.closeOrder = function () {
    document.getElementById('orderModal').classList.remove('show');
  };

  let cooldownTimer = null;
  function startCooldown(seconds) {
    const btn = document.getElementById('redeemBtn');
    let left = seconds;
    btn.disabled = true;
    clearInterval(cooldownTimer);
    const tick = () => {
      if (left <= 0) { clearInterval(cooldownTimer); btn.disabled = false; btn.textContent = T('redeem.btn'); return; }
      btn.textContent = left + 's';
      left--;
    };
    tick();
    cooldownTimer = setInterval(tick, 1000);
  }

  window.redeem = async function () {
    const input = document.getElementById('codeInput');
    const btn = document.getElementById('redeemBtn');
    const code = input.value.trim();
    if (!code) return toast(T('redeem.empty'), 'warning');

    btn.disabled = true;
    let res, d;
    try {
      res = await authFetch('/api/user/redeem', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code })
      });
      d = await res.json().catch(() => ({}));
    } catch {
      btn.disabled = false;
      return toast('Bağlantı hatası, tekrar deneyin.', 'error');
    }

    if (res.ok && d.success) {
      setBalance(d.tokenBalance);
      input.value = '';
      toast(T('redeem.success').replace('{n}', fmt(d.amount)), 'success');
      btn.disabled = false;
    } else if (res.status === 429 || d.locked) {
      startCooldown(d.retryAfter || 60);
      toast(d.error || T('redeem.empty'), 'error');
    } else {
      toast(d.error || 'Kod kullanılamadı', 'error');
      btn.disabled = false;
    }
  };

  document.getElementById('codeInput').addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); redeem(); }
  });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') closeOrder(); });

  loadBalance();
})();
