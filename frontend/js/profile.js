(function () {
  let token = localStorage.getItem('token');
  if (!token) { window.location.href = '/login'; return; }
  let user = JSON.parse(localStorage.getItem('user') || '{}');
  let pendingAvatar; // undefined = unchanged · null = remove · string = new image

  const T = (k) => (window.i18n ? window.i18n.t(k) : k);

  window.logout = () => { localStorage.clear(); window.location.href = '/chat'; };

  // Oturum geçersiz (şifre değişti / hesap silindi / süre doldu). Başka sekmede şifre
  // değiştiyse localStorage'da yeni anahtar vardır: çıkış yerine onunla yenile.
  function sessionExpired() {
    const cur = localStorage.getItem('token');
    if (cur && cur !== token) { location.reload(); return; }
    localStorage.clear(); location.href = '/login';
  }
  async function authFetch(url, opts = {}) {
    opts.headers = Object.assign({ 'Authorization': 'Bearer ' + token }, opts.headers || {});
    const res = await fetch(url, opts);
    if (res.status === 401) sessionExpired();
    return res;
  }

  function setAvatarPreview(dataUrl, name) {
    const el = document.getElementById('avatarPreview');
    const removeBtn = document.getElementById('avatarRemoveBtn');
    if (dataUrl) {
      el.textContent = '';
      el.style.backgroundImage = `url("${dataUrl}")`;
      removeBtn.style.display = '';
    } else {
      el.style.backgroundImage = '';
      el.textContent = (name || '?').charAt(0).toUpperCase();
      removeBtn.style.display = 'none';
    }
  }

  function syncSeg(groupId, attr, val) {
    document.querySelectorAll('#' + groupId + ' button').forEach(b =>
      b.classList.toggle('active', b.getAttribute('data-' + attr) === val));
  }

  async function load() {
    const res = await authFetch('/api/user/profile');
    if (!res.ok) return;   // 401 → authFetch oturumu kapattı
    const d = await res.json();
    document.getElementById('nameInput').value = d.name || '';
    document.getElementById('emailInput').value = d.email || '';
    setAvatarPreview(d.avatar, d.name);

    const theme = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
    syncSeg('themeSeg', 'theme-val', theme);
    const lang = localStorage.getItem('lang') || 'tr';
    syncSeg('langSeg', 'lang-val', lang);
  }

  window.onAvatarPick = function (e) {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const max = 256;
        let w = img.width, h = img.height;
        if (w > h) { if (w > max) { h = Math.round(h * max / w); w = max; } }
        else { if (h > max) { w = Math.round(w * max / h); h = max; } }
        const canvas = document.createElement('canvas');
        canvas.width = w; canvas.height = h;
        canvas.getContext('2d').drawImage(img, 0, 0, w, h);
        pendingAvatar = canvas.toDataURL('image/jpeg', 0.85);
        setAvatarPreview(pendingAvatar, null);
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  };

  window.removeAvatar = function () {
    pendingAvatar = null;
    setAvatarPreview(null, document.getElementById('nameInput').value);
  };

  window.saveProfile = async function () {
    const name = document.getElementById('nameInput').value.trim();
    if (name.length < 2) return toast('İsim en az 2 karakter olmalı', 'warning');
    const body = { name };
    if (pendingAvatar !== undefined) body.avatar = pendingAvatar; // string or null
    const res = await authFetch('/api/user/profile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) return toast(d.error || 'Kaydedilemedi', 'error');
    // Keep localStorage user in sync so the chat sidebar updates
    user.name = d.name; user.avatar = d.avatar;
    localStorage.setItem('user', JSON.stringify(user));
    pendingAvatar = undefined;
    toast('Profil güncellendi', 'success');
  };

  window.changePassword = async function () {
    const cur = document.getElementById('curPw').value;
    const np  = document.getElementById('newPw').value;
    const np2 = document.getElementById('newPw2').value;
    if (!cur || !np) return toast('Tüm alanları doldurun', 'warning');
    if (np.length < 6) return toast('Yeni şifre en az 6 karakter olmalı', 'warning');
    if (np !== np2) return toast('Yeni şifreler eşleşmiyor', 'warning');
    const res = await authFetch('/api/user/password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPassword: cur, newPassword: np })
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) return toast(d.error || 'Değiştirilemedi', 'error');
    // Bu cihaz yeni anahtarla devam eder; diğer cihazlardaki oturumlar kapandı
    if (d.token) { token = d.token; localStorage.setItem('token', d.token); }
    document.getElementById('curPw').value = '';
    document.getElementById('newPw').value = '';
    document.getElementById('newPw2').value = '';
    toast('Şifreniz güncellendi. Diğer cihazlardaki oturumlar kapatıldı.', 'success');
  };

  window.setThemeChoice = function (t) {
    if (t === 'light') document.documentElement.dataset.theme = 'light';
    else document.documentElement.removeAttribute('data-theme');
    try { localStorage.setItem('theme', t); } catch (e) {}
    syncSeg('themeSeg', 'theme-val', t);
  };

  window.setLangChoice = function (l) {
    if (window.setLang) window.setLang(l);  // applies translations across the page
    else { try { localStorage.setItem('lang', l); } catch (e) {} }
    syncSeg('langSeg', 'lang-val', l);
    toast(l === 'en' ? 'Language set to English' : 'Dil Türkçe olarak ayarlandı', 'success');
  };

  // ── Account deletion (irreversible, password-confirmed) ──
  window.openDeleteAccount = function () {
    let ov = document.getElementById('delAcctModal');
    if (!ov) {
      ov = document.createElement('div'); ov.id = 'delAcctModal'; ov.className = 'access-overlay';
      document.body.appendChild(ov);
    }
    ov.innerHTML = `<div class="prompt-modal" onclick="event.stopPropagation()">
      <h3 style="color:#ef4444">${T('profile.deleteTitle')}</h3>
      <p class="cd-msg" style="margin-bottom:12px">${T('profile.deleteConfirm')}</p>
      <input id="delAcctPw" class="pm-input" type="password" autocomplete="current-password" placeholder="${T('profile.deletePwPh')}">
      <div class="prompt-modal-btns">
        <button class="access-btn confirm-cancel" id="delAcctCancel">${T('ui.cancel')}</button>
        <button class="access-btn danger" id="delAcctOk">${T('profile.deleteOk')}</button>
      </div>
    </div>`;
    const close = () => ov.classList.remove('show');
    const pw = ov.querySelector('#delAcctPw');
    ov.onclick = close;
    ov.querySelector('#delAcctCancel').onclick = close;
    ov.querySelector('#delAcctOk').onclick = () => doDeleteAccount(pw.value);
    pw.onkeydown = (e) => { if (e.key === 'Enter') doDeleteAccount(pw.value); else if (e.key === 'Escape') close(); };
    ov.classList.add('show');
    setTimeout(() => pw.focus(), 50);
  };

  async function doDeleteAccount(password) {
    if (!password) return toast(T('profile.deleteNeedPw'), 'warning');
    const res = await authFetch('/api/user/account', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password })
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) return toast(d.error || 'Silinemedi', 'error');
    toast(T('profile.deleteDone'), 'success');
    // Hesap gitti → bu cihazdaki sohbetleri de sil (sohbetler yalnız cihazda tutuluyor, js/localdb.js)
    try { if (window.indexedDB && /^[A-Za-z0-9_-]{1,64}$/.test(String(user.id || ''))) indexedDB.deleteDatabase('chatbot-' + user.id); } catch (e) {}
    localStorage.clear();
    setTimeout(() => { window.location.href = '/chat'; }, 900);
  }

  // ── Uygulama olarak kur (PWA) ──
  // Kurulum izni (beforeinstallprompt) yalnizca Chrome/Edge/Samsung'da gelir ve profile.html
  // <head>'de window.__bip'e yakalanir. iOS programatik kuruluma izin vermez → talimat gosterilir.
  const APP_STATES = ['appInstalled', 'appInstallBtn', 'appIos', 'appManual'];
  const showApp = (id) => APP_STATES.forEach(x => { const el = document.getElementById(x); if (el) el.hidden = x !== id; });
  const isStandalone = () => window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  function refreshAppCard() {
    if (isStandalone()) return showApp('appInstalled');
    if (window.__bip) return showApp('appInstallBtn');
    if (isIOS) return showApp('appIos');
    showApp('appManual');
  }
  window.installApp = async function () {
    const e = window.__bip;
    if (!e) return refreshAppCard();
    e.prompt();
    const choice = await e.userChoice.catch(() => ({}));
    window.__bip = null;                       // ayni olay ikinci kez kullanilamaz
    if (choice.outcome === 'accepted') { showApp('appInstalled'); toast(T('profile.appDone'), 'success'); }
    else refreshAppCard();
  };
  document.addEventListener('bip-ready', refreshAppCard);
  window.addEventListener('appinstalled', () => { window.__bip = null; showApp('appInstalled'); });
  refreshAppCard();

  load();
})();
