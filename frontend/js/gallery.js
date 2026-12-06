(function () {
  const token = localStorage.getItem('token');
  if (!token) { window.location.href = '/login'; return; }
  const user = JSON.parse(localStorage.getItem('user') || '{}');

  const T = (k) => (window.i18n ? window.i18n.t(k) : k);
  window.logout = () => { localStorage.clear(); window.location.href = '/chat'; };

  // Görseller yalnız bu cihazda (js/localdb.js) durur — sunucuya istek yok.
  const DB = window.LocalChats;

  // Görseli yalnız hücresi ekrana gelince Blob'tan nesne URL'sine çevir (bellek hafif kalsın)
  const io = new IntersectionObserver((entries) => {
    entries.forEach(async (entry) => {
      if (!entry.isIntersecting) return;
      const box = entry.target;
      io.unobserve(box);
      try {
        const m = await DB.getMedia(box.dataset.id);
        if (!m || !m.blob) return;
        const url = URL.createObjectURL(m.blob);
        const img = document.createElement('img');
        img.src = url; img.loading = 'lazy'; img.alt = '';
        box.innerHTML = '';
        box.appendChild(img);
        box._url = url;
      } catch (e) {}
    });
  }, { rootMargin: '300px' });

  function cell(item) {
    const c = document.createElement('div');
    c.className = 'gal-cell';
    const date = item.ts ? new Date(item.ts).toLocaleDateString(window.i18n && window.i18n.lang === 'en' ? 'en-US' : 'tr-TR', { day: 'numeric', month: 'short' }) : '';
    c.innerHTML = `
      <div class="gal-imgbox" data-id="${esc(item.id)}"><span class="ph">🎨</span></div>
      <div class="gal-meta">
        <div class="gal-cap" title="${esc(item.title || '')}">${esc((item.title || date).slice(0, 80))}</div>
        <div class="gal-acts">
          <button class="gal-btn dl">⬇</button>
          <a class="gal-btn" href="/chat">${esc(T('gallery.open'))}</a>
          <button class="gal-btn del">🗑</button>
        </div>
      </div>`;
    const box = c.querySelector('.gal-imgbox');
    io.observe(box);
    c.querySelector('.dl').onclick = () => {
      if (!box._url) return toast(T('gallery.wait'), 'warning');
      const ext = /png/.test(item.mime || '') ? '.png' : (/webp/.test(item.mime || '') ? '.webp' : '.jpg');
      const a = document.createElement('a');
      a.href = box._url; a.download = 'gorsel-' + String(item.ts || Date.now()).replace(/[:.]/g, '-') + ext;
      document.body.appendChild(a); a.click(); a.remove();
    };
    c.querySelector('.del').onclick = async () => {
      if (!confirm(T('gallery.deleteConfirm'))) return;
      try {
        await deleteImageTurn(item);
        if (box._url) URL.revokeObjectURL(box._url);
        c.remove(); toast(T('gallery.deleted'), 'success'); updateCount();
      } catch (e) { toast('Silinemedi', 'error'); }
    };
    return c;
  }

  // Görseli ve onu üreten turu (istem + görsel) sohbetten kaldır; sohbet boşalırsa sohbeti de sil
  async function deleteImageTurn(item) {
    await DB.deleteMedia(item.id);
    const conv = item.convId ? await DB.getConv(item.convId) : null;
    if (!conv) return;
    const i = conv.messages.findIndex(m => m.role === 'assistant' && m.content === 'img:local:' + item.id);
    if (i < 0) return;
    const withPrompt = i > 0 && conv.messages[i - 1].role === 'user';
    conv.messages.splice(withPrompt ? i - 1 : i, withPrompt ? 2 : 1);
    if (conv.messages.length) await DB.putConv(conv);
    else await DB.deleteConv(conv.id);
  }

  function updateCount() {
    const n = document.querySelectorAll('.gal-cell').length;
    document.getElementById('galCount').textContent = n ? n + (window.i18n && window.i18n.lang === 'en' ? ' images' : ' görsel') : '';
    document.getElementById('galEmpty').style.display = n ? 'none' : '';
  }

  async function load() {
    try { await DB.open(user.id); } catch (e) { updateCount(); return; }
    const items = await DB.listMedia('image');
    const grid = document.getElementById('galGrid');
    items.forEach(item => grid.appendChild(cell(item)));
    updateCount();
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  load();
})();
