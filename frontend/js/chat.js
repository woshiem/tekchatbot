(function () {
  const token = localStorage.getItem('token');
  // Üyeliksiz ziyaretçi de /chat'i gezebilir (salt-okunur vitrin). Hiçbir
  // yazma işlemi yapamaz; bir şeye dokunmaya çalışınca hesap daveti çıkar.
  // PASİF MOD (06.12.2026): proje kapandı, herkes salt okunur vitrini görür (server.js PASSIVE).
  const PASSIVE = true;
  const isGuest = PASSIVE || !token;

  let user = JSON.parse(localStorage.getItem('user') || '{}');
  let currentConvId = null;
  let currentModel  = 'haiku';
  let pendingAttachments = []; // [{ kind: 'image'|'text', ...metadata }]
  let waiting = false;
  let currentAbort = null; // AbortController for active stream

  // i18n helper (safe if i18n.js not loaded)
  const T = (k) => (window.i18n ? window.i18n.t(k) : k);

  const LOW_THRESHOLD = 20000; // bakiye uyarı eşiği (1 görsel ≈ 20k)
  const BIG_MSG_TOKENS = 15000; // bu tahmini token'ı aşan mesajlarda "büyük mesaj" onayı iste (dosya dökümü koruması)

  const PROMPTS = {
    cv:       'Bana profesyonel bir CV yazmama yardım et.\n\nMesleğim: [buraya yaz]\nHedef pozisyon: [buraya yaz]\nDeneyim yılım: [buraya yaz]',
    debug:    'Bu kodu debug etmeme yardım et, hatayı bul ve düzelt:\n\n```\n// kodunu buraya yapıştır\n```\n\nAlınan hata: [hata mesajı]',
    youtube:  'Şu konu için YouTube video scripti yaz:\n\nKonu: [buraya yaz]\nHedef süre: [X] dakika\nHedef kitle: [buraya yaz]\nTon: samimi / profesyonel / eğlenceli',
    stocks:   'Şu varlığı analiz et:\n\nVarlık: [hisse adı veya kripto sembolü]\n\nTeknik analiz (destek/direnç, trend) ve temel analiz (şirket/proje durumu) yap. Kısa ve uzun vadeli görüş ver.',
    summary:  'Şu metni Türkçe olarak özetle. Ana noktaları, önemli detayları ve çıkarımları maddeler halinde listele:\n\n[metni buraya yapıştır]',
    translate:'Şu metni [hedef dil] diline çevir. Doğal ve akıcı bir çeviri yap:\n\n[metni buraya yapıştır]'
  };

  // ── Init ──────────────────────────────────────
  async function init() {
    if (isGuest) return initGuest();
    renderAvatar();
    document.getElementById('userName').textContent   = user.name || 'User';
    // Refresh user data (balances) from server, then pick an accessible default model
    await refreshUser();
    await refreshModelCosts();
    document.querySelectorAll('.model-btn').forEach(btn => btn.classList.toggle('active', btn.dataset.m === currentModel));
    initModelBar();
    refreshBalanceDisplay();
    initFloatTip();
    document.addEventListener('click', () => document.querySelectorAll('.save-menu').forEach(m => m.classList.add('hidden')));
    initSpeech();
    updateLangBtn();
    // Sohbetler yalnız bu cihazda: hesaba özel yerel depoyu aç
    try { await DB.open(user.id); } catch (e) {}
    if (DB.volatile) toast(T('chat.storageVolatile'), 'warning', 12000);
    await migrateServerChats();   // sunucuda kalmış eski sohbetler varsa cihaza al, sunucudan sil
    await loadConversationList();
    loadPersonas();
  }

  // ── Eski sohbetlerin cihaza aktarımı (bir kerelik) ──
  // 23.10.2026 öncesi sohbetler sunucudaydı. Giriş yapan müşterinin hepsi (görsel/videolarıyla)
  // bu cihaza kopyalanır, tamamı başarıyla yazılınca sunucudakiler sildirilir. Bir şey
  // yarım kalırsa silme yapılmaz, sonraki açılışta yeniden denenir.
  async function migrateServerChats() {
    if (isDemoUser || DB.volatile) return;
    const flag = 'srvMigrated:' + user.id;
    try { if (localStorage.getItem(flag)) return; } catch (e) {}
    try {
      const lr = await authFetch('/api/chat/conversations');
      if (!lr || !lr.ok) return;
      const list = await lr.json();
      if (Array.isArray(list) && list.length) {
        toast(T('chat.migrating').replace('{n}', list.length), 'info', 8000);
        const pr = await authFetch('/api/chat/projects');
        const projects = (pr && pr.ok) ? await pr.json() : [];
        for (const p of projects) {
          if (p && p.id && p.name) await DB.putProject({ id: p.id, name: String(p.name).slice(0, 60), createdAt: p.createdAt || new Date().toISOString() });
        }
        for (const meta of list) {
          if (await DB.getConv(meta.id)) continue;      // önceki yarım denemede alınmış
          const r = await authFetch('/api/chat/conversations/' + encodeURIComponent(meta.id));
          if (!r || !r.ok) return;                       // yarım kaldı → sunucudan SİLME
          const conv = await r.json();
          const messages = [];
          for (const m of conv.messages || []) {
            let content = typeof m.content === 'string' ? m.content : '';
            if (m.role === 'assistant') {
              let blob = null, kind = null;
              if (content.startsWith('data:image')) { blob = dataUrlToBlob(content); kind = 'image'; }
              else if (content.startsWith('img:')) { blob = await fetchBlobRetry(content.slice(4), 2); kind = 'image'; }
              else if (content.startsWith('vid:')) { blob = await fetchBlobRetry(content.slice(4), 2); kind = 'video'; }
              if (kind) {
                if (blob) {
                  const mediaId = DB.uuid();
                  await DB.putMedia({ id: mediaId, convId: conv.id, kind, mime: blob.type || (kind === 'video' ? 'video/mp4' : 'image/jpeg'), blob, ts: m.ts, title: kind === 'image' ? String(conv.title || '').slice(0, 120) : '' });
                  content = (kind === 'image' ? 'img:local:' : 'vid:local:') + mediaId;
                } else {
                  content = kind === 'video' ? 'vid-expired' : '[görsel]';
                }
              }
            }
            messages.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content, ts: m.ts || conv.updatedAt, ...(m.model ? { model: m.model } : {}) });
          }
          await DB.putConv({
            id: conv.id, title: conv.title || T('chat.untitled'), projectId: conv.projectId || null, pinned: !!conv.pinned,
            models: conv.models || [], tokensUsed: conv.tokensUsed || 0,
            createdAt: conv.createdAt || conv.updatedAt, updatedAt: conv.updatedAt || conv.createdAt, messages
          });
        }
      }
      const cr = await authFetch('/api/chat/conversations/clear', { method: 'POST' });
      if (cr && cr.ok) {
        try { localStorage.setItem(flag, '1'); } catch (e) {}
        if (Array.isArray(list) && list.length) toast(T('chat.migrated'), 'success', 9000);
      }
    } catch (e) {}
  }

  // ── Misafir (üyeliksiz) vitrin modu ───────────
  // Ziyaretçi sohbetleri okuyabilir; yazma/işlem yolları kapalı.
  async function initGuest() {
    // chat.js, defer'li i18n.js'ten önce çalışır → T() henüz anahtarı döndürür.
    // data-i18n vererek çeviriyi i18n.apply()'a bırakıyoruz (dil değişiminde de doğru kalır).
    const nameEl = document.getElementById('userName');
    nameEl.setAttribute('data-i18n', 'chat.guest');
    nameEl.textContent = T('chat.guest');
    const q = document.getElementById('userQuota');
    if (q) q.innerHTML = '<span class="q-row active" data-i18n="chat.guestCta"></span>';
    const av = document.getElementById('userAvatar');
    if (av) av.textContent = '✦';
    // Çıkış butonu misafirde anlamsız — yerine giriş bağlantısı
    const logoutBtn = document.querySelector('.user-section .icon-btn[onclick="logout()"]');
    if (logoutBtn) logoutBtn.remove();

    initModelBar();
    // Rozet ve ipucu misafirde de CANLI degerlerle dolsun (uc nokta herkese acik).
    // T() icin defer'li i18n.js yuklenmis olmali → DOMContentLoaded'i bekle.
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', refreshModelCosts);
    else refreshModelCosts();
    initFloatTip();
    updateLangBtn();
    document.addEventListener('click', () => document.querySelectorAll('.save-menu').forEach(m => m.classList.add('hidden')));
    setupGuestGuards();
    await loadShowcase();
  }

  // Tek merkezî koruma: her etkileşimi capture aşamasında yakalar, böylece
  // inline onclick'ler hiç çalışmaz. Sadece gezinme/görünüm serbest.
  function setupGuestGuards() {
    // Halka açık hedefler misafire serbest: logo (ana sayfa) ve SSS/KVKK/Blog.
    // Kısıt yalnızca hesap gerektiren eylemlerde (mesaj, model, bakiye, galeri...).
    const ALLOW = '#authPrompt, .conv-item, .proj-head, #langToggle, [data-theme-toggle], #hamburgerBtn, #sidebarBackdrop, .model-group-head, .lp-btn, .auth-cta, .wm-logo, .footer-links a';
    document.addEventListener('click', (e) => {
      if (e.target.closest(ALLOW)) return;
      if (!e.target.closest('button, a, .model-btn')) return;
      e.preventDefault();
      e.stopPropagation();
      showAuthPrompt();
    }, true);

    // Mesaj kutusu: yazdırmıyoruz, dokununca hesap daveti çıkıyor
    const input = document.getElementById('msgInput');
    if (input) {
      input.readOnly = true;
      // i18n.apply() data-i18n-ph'ye bakıp placeholder'ı yeniden yazıyor;
      // anahtarı misafir metniyle değiştir ki dil değişiminde de korunsun.
      input.setAttribute('data-i18n-ph', 'chat.guestInput');
      input.placeholder = T('chat.guestInput');
      const nudge = (e) => { e.preventDefault(); input.blur(); showAuthPrompt(); };
      input.addEventListener('mousedown', nudge);
      input.addEventListener('focus', nudge);
    }
  }

  // Hesap daveti — misafir bir şeye dokunduğunda.
  // data-i18n attr'ları sayesinde i18n.apply() her koşulda doğru çeviriyi basar
  // (ham anahtar görünme ihtimali kalmaz), T() ile de anında doldurulur.
  function showAuthPrompt() {
    let ov = document.getElementById('authPrompt');
    if (!ov) {
      ov = document.createElement('div');
      ov.id = 'authPrompt';
      ov.className = 'gp-overlay';
      ov.innerHTML = `
        <div class="gp-modal" onclick="event.stopPropagation()">
          <button class="gp-close" onclick="document.getElementById('authPrompt').classList.remove('show')" aria-label="Kapat">✕</button>
          <div class="gp-icon">✦</div>
          <h3 class="gp-title" id="apTitle" data-i18n="chat.guestTitle"></h3>
          <p class="gp-body" id="apBody" data-i18n="chat.guestBody"></p>
          ${PASSIVE ? '' : `<a class="gp-primary auth-cta" href="/login?tab=register" id="apCreate" data-i18n="chat.guestCreate"></a>
          <a class="gp-secondary auth-cta" href="/login" id="apLogin" data-i18n="chat.guestLogin"></a>`}
          <button class="gp-dismiss" onclick="document.getElementById('authPrompt').classList.remove('show')" id="apBrowse" data-i18n="chat.guestBrowse"></button>
        </div>`;
      ov.onclick = () => ov.classList.remove('show');
      document.body.appendChild(ov);
    }
    document.getElementById('apTitle').textContent  = T('chat.guestTitle');
    document.getElementById('apBody').textContent   = T('chat.guestBody');
    if (!PASSIVE) {
      document.getElementById('apCreate').textContent = T('chat.guestCreate');
      document.getElementById('apLogin').textContent  = T('chat.guestLogin');
    }
    document.getElementById('apBrowse').textContent = T('chat.guestBrowse');
    ov.classList.add('show');
  }

  // Vitrin içeriği (salt-okunur, public uç)
  async function loadShowcase() {
    try {
      const res = await fetch('/api/public/showcase');
      if (res.ok) {
        const d = await res.json();
        allConvs = d.conversations || [];
      }
    } catch {}
    allProjects = [];
    renderSidebar();
    if (allConvs.length > 0) await loadConversation(allConvs[0].id);
  }

  function updateLangBtn() {
    const b = document.getElementById('langToggle');
    if (b) b.textContent = (window.i18n ? window.i18n.lang : 'tr').toUpperCase();
  }

  window.cycleLang = function () {
    const cur = window.i18n ? window.i18n.lang : 'tr';
    const next = cur === 'en' ? 'tr' : 'en';
    if (window.setLang) window.setLang(next);   // re-applies all static data-i18n
    updateLangBtn();
    renderSidebar();            // dynamic sidebar (projects/chats)
    if (isGuest) {
      // Misafirde bakiye/persona yok; vitrin metinlerini yeniden çevir
      document.getElementById('userName').textContent = T('chat.guest');
      const q = document.getElementById('userQuota');
      if (q) q.innerHTML = `<span class="q-row active" data-i18n="chat.guestCta">${esc(T('chat.guestCta'))}</span>`;
      const gi = document.getElementById('msgInput');
      if (gi) gi.placeholder = T('chat.guestInput');
      refreshModelCosts();        // rozet etiketleri yeni dilde (carpanlar onbellekte)
    } else {
      refreshBalanceDisplay();    // banners + quota
      refreshModelCosts();        // model cost labels
      updateActivePersonaTag();
    }
    const wrap = document.getElementById('messagesWrap');
    if (window.i18n && wrap) window.i18n.apply(wrap);  // re-translate welcome if shown
    toast(next === 'en' ? 'Language: English' : 'Dil: Türkçe', 'success');
  };

  // ── Floating tooltip (body-level, never clipped) ──
  let floatTip = null;
  function initFloatTip() {
    floatTip = document.createElement('div');
    floatTip.className = 'float-tip';
    document.body.appendChild(floatTip);

    const quota = document.getElementById('userQuota');
    quota.addEventListener('mouseover', (e) => {
      const row = e.target.closest('.q-row');
      if (!row || !row.dataset.tip) return;
      floatTip.textContent = row.dataset.tip;
      floatTip.style.display = 'block';
      const r = row.getBoundingClientRect();
      // default: to the right, vertically centered
      let left = r.right + 12;
      let top = r.top + r.height / 2;
      floatTip.style.left = left + 'px';
      floatTip.style.top = top + 'px';
      floatTip.style.transform = 'translateY(-50%)';
      // if it overflows the right edge, open upward-left instead
      requestAnimationFrame(() => {
        const t = floatTip.getBoundingClientRect();
        if (t.right > window.innerWidth - 8) {
          floatTip.style.left = r.left + 'px';
          floatTip.style.top = (r.top - 8) + 'px';
          floatTip.style.transform = 'translateY(-100%)';
        }
        floatTip.classList.add('show');
      });
    });
    quota.addEventListener('mouseout', (e) => {
      if (e.target.closest('.q-row')) {
        floatTip.classList.remove('show');
        floatTip.style.display = 'none';
      }
    });
  }

  // Pull live multipliers and update the "N× token" labels on model buttons
  // Map a token multiplier to an intuitive consumption level (avoids the
  // "15× = 15 tokens per message" misread). Exact multiplier stays in tooltip.
  function costInfo(mult) {
    let coins, key;
    if (mult <= 1.5)      { coins = 1; key = 'cost.veryLow'; }
    else if (mult <= 3)   { coins = 2; key = 'cost.low'; }
    else if (mult <= 4)   { coins = 3; key = 'cost.mid'; }
    else if (mult <= 8)   { coins = 4; key = 'cost.high'; }
    else                  { coins = 5; key = 'cost.veryHigh'; }
    return {
      label: '💰'.repeat(coins) + ' ' + T(key),
      tip: T('cost.tip').replace('{n}', mult)
    };
  }

  let lastMultipliers = null;
  let lastImageCost = 20000;
  async function refreshModelCosts() {
    try {
      if (!lastMultipliers) {
        const res = await authFetch('/api/chat/models');
        if (!res || !res.ok) return;
        const d = await res.json();
        lastMultipliers = d.multipliers;
        if (typeof d.imageCost === 'number') lastImageCost = d.imageCost;
      }
      document.querySelectorAll('.model-btn').forEach(btn => {
        const m = btn.dataset.m;
        const costEl = btn.querySelector('.mb-cost');
        if (m === 'fable') {
          // Fable çarpana göre değil, her zaman sabit "ÖNERİLMEZ!" uyarısı gösterir
          if (costEl) costEl.textContent = '🚫 ' + T('cost.notRecommended');
          return;
        }
        if (costEl && lastMultipliers[m] != null) {
          const info = costInfo(lastMultipliers[m]);
          costEl.textContent = info.label;
          costEl.title = info.tip;
        }
      });
      const imgEl = document.getElementById('imgCostLabel');
      if (imgEl) imgEl.textContent = lastImageCost.toLocaleString('tr-TR') + ' ' + T('chat.imgUnit');
    } catch {}
  }

  function renderAvatar() {
    const el = document.getElementById('userAvatar');
    if (user.avatar) {
      el.textContent = '';
      el.style.backgroundImage = `url("${user.avatar}")`;
      el.style.backgroundSize = 'cover';
      el.style.backgroundPosition = 'center';
    } else {
      el.style.backgroundImage = '';
      el.textContent = (user.name || '?')[0].toUpperCase();
    }
  }

  // ── Personas (saved custom system prompts) ──────────
  let personasCache = [];
  let activePersonaId = null;
  let editingPersonaId = null;
  let responseLengthCache = 'short';
  const PERSONA_PRESETS = [
    { id: 'short', rec: true }, { id: 'code' }, { id: 'translator' }, { id: 'teacher' }, { id: 'formal' }
  ];
  const GREEDY = ['detaylı','ayrıntılı','uzun uzun','her şeyi','araştır','derinlemesine','kapsamlı','uzun cevap','mümkün olduğunca','olabildiğince'];

  async function loadPersonas() {
    try {
      const res = await authFetch('/api/user/personas');
      if (!res || !res.ok) return;
      const d = await res.json();
      personasCache = d.personas || [];
      activePersonaId = d.activePersona || null;
      responseLengthCache = d.responseLength || 'short';
      updateActivePersonaTag();
    } catch {}
  }

  function updateActivePersonaTag() {
    const tag = document.getElementById('activePersonaTag');
    if (!tag) return;
    const active = personasCache.find(p => p.id === activePersonaId);
    tag.textContent = active ? active.name : '';
  }

  window.openPersonas = function () {
    let ov = document.getElementById('personaModal');
    if (!ov) {
      ov = document.createElement('div');
      ov.id = 'personaModal';
      ov.className = 'access-overlay';
      ov.onclick = () => closePersonas();
      document.body.appendChild(ov);
    }
    // Rebuilt each open so it always reflects the current language
    ov.innerHTML = `
      <div class="persona-modal" onclick="event.stopPropagation()">
        <h3>${esc(T('persona.title'))}</h3>
        <p class="persona-sub">${esc(T('persona.sub'))}</p>

        <div class="persona-len">
          <div class="persona-len-title">${esc(T('persona.lenTitle'))}</div>
          <div class="seg-toggle" id="lenSeg">
            <button data-len="short" onclick="setLen('short')">${esc(T('persona.lenShort'))}</button>
            <button data-len="medium" onclick="setLen('medium')">${esc(T('persona.lenMedium'))}</button>
            <button data-len="long" onclick="setLen('long')">${esc(T('persona.lenLong'))}</button>
          </div>
          <p class="persona-len-warn hidden" id="lenWarn">${esc(T('persona.lenWarn'))}</p>
        </div>

        <div class="persona-presets-label">${esc(T('persona.presets'))}</div>
        <div class="persona-presets" id="personaPresets"></div>

        <div class="persona-list" id="personaList"></div>
        <button class="persona-add" id="personaAddBtn" onclick="newPersona()">${esc(T('persona.add'))}</button>
        <div class="persona-form hidden" id="personaForm">
          <input id="personaName" maxlength="40" placeholder="${esc(T('persona.namePh'))}" oninput="checkGreedy()">
          <textarea id="personaPrompt" maxlength="2000" rows="4" placeholder="${esc(T('persona.promptPh'))}" oninput="checkGreedy()"></textarea>
          <p class="persona-warn hidden" id="personaWarn">${T('persona.warn')}</p>
          <div class="persona-form-btns">
            <button class="access-btn confirm-cancel" onclick="closePersonaForm()">${esc(T('chat.cancel'))}</button>
            <button class="access-btn" onclick="submitPersona()">${esc(T('persona.save'))}</button>
          </div>
        </div>
        <button class="persona-close" onclick="closePersonas()">${esc(T('persona.close'))}</button>
      </div>`;
    renderPresets();
    syncLen();
    renderPersonas();
    ov.classList.add('show');
  };

  function renderPresets() {
    const box = document.getElementById('personaPresets');
    if (!box) return;
    box.innerHTML = PERSONA_PRESETS.map(p =>
      `<button class="preset-chip${p.rec ? ' rec' : ''}" onclick="usePreset('${p.id}')">${esc(T('preset.' + p.id + '.name'))}${p.rec ? `<span class="preset-rec">${esc(T('persona.recommended'))}</span>` : ''}</button>`
    ).join('');
  }

  window.usePreset = function (id) {
    newPersona(); // opens the form
    document.getElementById('personaName').value = T('preset.' + id + '.name');
    document.getElementById('personaPrompt').value = T('preset.' + id + '.prompt');
    checkGreedy();
  };

  function syncLen() {
    document.querySelectorAll('#lenSeg button').forEach(b =>
      b.classList.toggle('active', b.getAttribute('data-len') === responseLengthCache));
    const warn = document.getElementById('lenWarn');
    if (warn) warn.classList.toggle('hidden', responseLengthCache !== 'long');
  }

  window.setLen = async function (v) {
    responseLengthCache = v;
    syncLen();
    const res = await authFetch('/api/user/response-length', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ length: v })
    });
    if (res && res.ok) toast(T('persona.lenSaved'), 'success');
  };

  window.closePersonas = function () {
    document.getElementById('personaModal')?.classList.remove('show');
  };

  function renderPersonas() {
    const list = document.getElementById('personaList');
    if (!list) return;
    if (!personasCache.length) {
      list.innerHTML = `<p class="persona-empty">${esc(T('persona.empty'))}</p>`;
      return;
    }
    list.innerHTML = personasCache.map(p => {
      const active = p.id === activePersonaId;
      return `<div class="persona-item${active ? ' active' : ''}">
        <div class="persona-item-main" onclick="toggleActive('${p.id}')">
          <div class="persona-item-name">${esc(p.name)}${active ? `<span class="persona-on">${esc(T('persona.on'))}</span>` : ''}</div>
          <div class="persona-item-prompt">${esc(p.prompt)}</div>
        </div>
        <div class="persona-item-acts">
          <button onclick="event.stopPropagation();editPersona('${p.id}')" title="${esc(T('persona.editTip'))}">✏️</button>
          <button onclick="event.stopPropagation();removePersona('${p.id}')" title="${esc(T('persona.deleteTip'))}">🗑️</button>
        </div>
      </div>`;
    }).join('');
  }

  window.toggleActive = async function (id) {
    const next = activePersonaId === id ? null : id;
    const res = await authFetch('/api/user/personas/active', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: next })
    });
    if (res && res.ok) {
      activePersonaId = next;
      renderPersonas();
      updateActivePersonaTag();
      toast(next ? T('persona.activated') : T('persona.deactivated'), 'success');
    }
  };

  window.newPersona = function () {
    editingPersonaId = null;
    document.getElementById('personaName').value = '';
    document.getElementById('personaPrompt').value = '';
    document.getElementById('personaWarn').classList.add('hidden');
    document.getElementById('personaForm').classList.remove('hidden');
    document.getElementById('personaAddBtn').classList.add('hidden');
  };

  window.editPersona = function (id) {
    const p = personasCache.find(x => x.id === id);
    if (!p) return;
    editingPersonaId = id;
    document.getElementById('personaName').value = p.name;
    document.getElementById('personaPrompt').value = p.prompt;
    checkGreedy();
    document.getElementById('personaForm').classList.remove('hidden');
    document.getElementById('personaAddBtn').classList.add('hidden');
  };

  window.closePersonaForm = function () {
    document.getElementById('personaForm')?.classList.add('hidden');
    document.getElementById('personaAddBtn')?.classList.remove('hidden');
    editingPersonaId = null;
  };

  window.checkGreedy = function () {
    const txt = (document.getElementById('personaName').value + ' ' + document.getElementById('personaPrompt').value).toLowerCase();
    const greedy = GREEDY.some(w => txt.includes(w));
    document.getElementById('personaWarn').classList.toggle('hidden', !greedy);
  };

  window.submitPersona = async function () {
    const name = document.getElementById('personaName').value.trim();
    const prompt = document.getElementById('personaPrompt').value.trim();
    if (!name || !prompt) return toast(T('persona.required'), 'warning');
    const body = { name, prompt };
    if (editingPersonaId) body.id = editingPersonaId;
    const res = await authFetch('/api/user/personas', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) return toast(d.error || 'Kaydedilemedi', 'error');
    personasCache = d.personas || [];
    closePersonaForm();
    renderPersonas();
    updateActivePersonaTag();
    toast(T('persona.saved'), 'success');
  };

  window.removePersona = async function (id) {
    if (!(await uiConfirm(T('persona.deleteConfirm')))) return;
    const res = await authFetch('/api/user/personas/' + id, { method: 'DELETE' });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) return toast(d.error || 'Silinemedi', 'error');
    personasCache = d.personas || [];
    activePersonaId = d.activePersona || null;
    renderPersonas();
    updateActivePersonaTag();
    toast(T('persona.deleted'), 'success');
  };

  // Pull fresh balances/plan from server (localStorage may be stale)
  async function refreshUser() {
    try {
      const res = await authFetch('/api/user/stats');
      if (res && res.ok) {
        const d = await res.json();
        if (typeof d.tokenBalance === 'number') user.tokenBalance = d.tokenBalance;
        user.planExpiry = d.planExpiry || null;
        if (typeof d.fableAccess === 'boolean') user.fableAccess = d.fableAccess;
        if (typeof d.gpt6Access  === 'boolean') user.gpt6Access  = d.gpt6Access;
        localStorage.setItem('user', JSON.stringify(user));
      }
    } catch {}
  }

  // ── Voice input (Web Speech API) ──────────────
  let recognition = null;
  let recognizing = false;
  let baseTextBeforeRec = '';

  function initSpeech() {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) return; // browser doesn't support → mic stays hidden
    document.getElementById('micBtn').classList.remove('hidden');

    recognition = new SR();
    recognition.lang = 'tr-TR';
    recognition.continuous = true;
    recognition.interimResults = true;

    recognition.onresult = (e) => {
      let finalText = '';
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const t = e.results[i][0].transcript;
        if (e.results[i].isFinal) finalText += t;
        else interim += t;
      }
      const input = document.getElementById('msgInput');
      const combined = (baseTextBeforeRec + ' ' + finalText + interim).trim();
      input.value = combined;
      autoResize(input);
      if (finalText) baseTextBeforeRec = (baseTextBeforeRec + ' ' + finalText).trim();
    };

    recognition.onend = () => {
      recognizing = false;
      document.getElementById('micBtn').classList.remove('recording');
    };

    recognition.onerror = (e) => {
      recognizing = false;
      document.getElementById('micBtn').classList.remove('recording');
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
        toast('Mikrofon izni reddedildi. Tarayıcı ayarlarından izin verin.', 'error');
      } else if (e.error !== 'no-speech' && e.error !== 'aborted') {
        toast('Ses tanıma hatası: ' + e.error, 'error');
      }
    };
  }

  window.toggleMic = function () {
    if (!recognition) return;
    if (recognizing) {
      recognition.stop();
    } else {
      baseTextBeforeRec = document.getElementById('msgInput').value;
      try {
        recognition.start();
        recognizing = true;
        document.getElementById('micBtn').classList.add('recording');
      } catch {
        // already started
      }
    }
  };

  // ── Providers & balances ──────────────────────
  const MODEL_PROVIDER = {
    haiku: 'claude', sonnet: 'claude', opus: 'claude', fable: 'claude',
    'gemini-flash': 'gemini', 'gemini-pro': 'gemini',
    'gpt-5': 'openai', 'gpt-5.4': 'openai', 'gpt-5-mini': 'openai', 'gpt-6': 'openai', image: 'image', video: 'video'
  };
  // Asiri pahali modeller: yetki verilmeden secilemez (sunucu da ayrica reddeder)
  const RESTRICTED_MODELS = { fable: 'fableAccess', 'gpt-6': 'gpt6Access' };
  // Display labels for the per-message model badge
  const MODEL_LABELS = {
    haiku: 'Haiku 5.5', sonnet: 'Sonnet 5.5', opus: 'Opus 5.5', fable: 'Fable 5.2',
    'gemini-flash': 'Gemini 4 Hydrogen', 'gemini-pro': 'Gemini 4 Carbon',
    'gpt-5': 'GPT-6.1 Sol', 'gpt-5.4': 'GPT-6.1 Terra', 'gpt-5-mini': 'GPT-6 Luna',
    'gpt-6': 'GPT-6 Astra', image: 'Nano Banana 2.1', video: 'Veo 3.1 Lite'
  };
  // Inline provider logos (inherit text color via currentColor)
  const PROVIDER_LOGO = {
    claude: '<svg class="prov-logo" viewBox="0 0 24 24" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><line x1="12" y1="2.5" x2="12" y2="21.5"/><line x1="2.5" y1="12" x2="21.5" y2="12"/><line x1="3.77" y1="7.25" x2="20.23" y2="16.75"/><line x1="7.25" y1="3.77" x2="16.75" y2="20.23"/><line x1="16.75" y1="3.77" x2="7.25" y2="20.23"/><line x1="20.23" y1="7.25" x2="3.77" y2="16.75"/></g></svg>',
    gemini: '<svg class="prov-logo" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 2c.4 3.3 1.5 5.6 3.3 7.4C17.1 11.2 19.4 12.3 22 12c-2.6.4-4.9 1.5-6.7 3.3C13.5 17.1 12.4 19.4 12 22c-.4-2.6-1.5-4.9-3.3-6.7C6.9 13.5 4.6 12.4 2 12c2.6-.4 4.9-1.5 6.7-3.3C10.5 6.9 11.6 4.6 12 2z"/></svg>',
    openai: '<svg class="prov-logo" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M22.282 9.821a5.985 5.985 0 0 0-.516-4.91 6.046 6.046 0 0 0-6.51-2.9A6.065 6.065 0 0 0 4.981 4.18a5.985 5.985 0 0 0-3.998 2.9 6.046 6.046 0 0 0 .743 7.097 5.98 5.98 0 0 0 .51 4.911 6.051 6.051 0 0 0 6.515 2.9A5.985 5.985 0 0 0 13.26 24a6.056 6.056 0 0 0 5.772-4.206 5.99 5.99 0 0 0 3.997-2.9 6.056 6.056 0 0 0-.747-7.073zM13.26 22.43a4.476 4.476 0 0 1-2.876-1.04l.141-.081 4.779-2.758a.795.795 0 0 0 .392-.681v-6.737l2.02 1.168a.071.071 0 0 1 .038.052v5.583a4.504 4.504 0 0 1-4.494 4.494zM3.6 18.304a4.47 4.47 0 0 1-.535-3.014l.142.085 4.783 2.759a.771.771 0 0 0 .78 0l5.843-3.369v2.332a.08.08 0 0 1-.033.062L9.74 19.95a4.5 4.5 0 0 1-6.14-1.646zM2.34 7.896a4.485 4.485 0 0 1 2.366-1.973V11.6a.766.766 0 0 0 .388.676l5.815 3.355-2.02 1.168a.076.076 0 0 1-.071.006l-4.83-2.786A4.504 4.504 0 0 1 2.34 7.872zm16.597 3.855l-5.833-3.387L15.119 7.2a.076.076 0 0 1 .071-.006l4.83 2.791a4.494 4.494 0 0 1-.676 8.105v-5.678a.79.79 0 0 0-.407-.667zm2.01-3.025l-.141-.085-4.774-2.782a.776.776 0 0 0-.785 0L9.409 9.23V6.897a.066.066 0 0 1 .028-.061l4.83-2.787a4.5 4.5 0 0 1 6.68 4.68zm-12.64 4.135l-2.02-1.164a.08.08 0 0 1-.038-.057V6.075a4.5 4.5 0 0 1 7.375-3.453l-.142.08L8.704 5.46a.795.795 0 0 0-.393.681z"/></svg>',
    image:  '🎨 ',
    video:  '🎬 '
  };
  // Single shared token balance. Falls back to summing the old per-provider
  // shape in case localStorage still holds a pre-merge `user` object.
  function currentBalance() {
    if (typeof user.tokenBalance === 'number') return user.tokenBalance;
    const b = user.balances || {};
    return (b.claude || 0) + (b.gemini || 0);
  }

  // Sidebar shows the single shared balance
  function refreshBalanceDisplay() {
    localStorage.setItem('user', JSON.stringify(user));
    const n = currentBalance();
    const planExpiry = (typeof user.planExpiry === 'string') ? user.planExpiry : null;
    const el = document.getElementById('userQuota');

    let txt = `${fmtTokens(n)} ${T('chat.tokens')}`;
    let title = `${n.toLocaleString('tr-TR')} token`;
    if (planExpiry) {
      const days = Math.ceil((new Date(planExpiry) - Date.now()) / 86400000);
      if (days > 0) {
        txt += ` · ${days}g`;
        const lang = window.i18n ? window.i18n.lang : 'tr';
        const dateStr = new Date(planExpiry).toLocaleDateString(lang === 'en' ? 'en-US' : 'tr-TR', { day: 'numeric', month: 'long', year: 'numeric' });
        title += T('chat.tip.planDays').replace('{d}', days).replace('{date}', dateStr);
      } else {
        title += T('chat.tip.planExpired');
      }
    } else if (n > 0) {
      title += T('chat.tip.active');
    } else {
      title += T('chat.tip.none');
    }
    el.innerHTML = `<span class="q-row active" data-tip="${esc(title)}">${txt}</span>`;

    const limitBanner = document.getElementById('limitBanner');
    const lowBanner   = document.getElementById('lowBanner');
    const sendBtn = document.getElementById('sendBtn');
    const msgInput = document.getElementById('msgInput');

    if (n <= 0) {
      limitBanner.classList.remove('hidden');
      limitBanner.innerHTML =
        `${esc(T('chat.noBalanceBanner'))} <a href="/balance" class="low-ref-link">${esc(T('chat.lowTopup'))}</a>`;
      lowBanner.classList.add('hidden');
      sendBtn.disabled = true;
      msgInput.disabled = true;
    } else if (n < LOW_THRESHOLD) {
      limitBanner.classList.add('hidden');
      lowBanner.classList.remove('hidden');
      document.getElementById('lowBannerText').innerHTML =
        `${esc(T('chat.lowMsg').replace('{n}', fmtTokens(n)))} <a href="/balance" class="low-ref-link">${esc(T('chat.lowTopup'))}</a>`;
      sendBtn.disabled = false;
      msgInput.disabled = false;
    } else {
      limitBanner.classList.add('hidden');
      lowBanner.classList.add('hidden');
      sendBtn.disabled = false;
      msgInput.disabled = false;
    }
  }

  function fmtTokens(n) {
    if (n >= 1000000) return (n / 1000000).toFixed(1) + 'M';
    if (n >= 1000)    return (n / 1000).toFixed(1) + 'K';
    return String(n);
  }

  // ── Model selection (with provider access check) ──
  window.setModel = async function (m) {
    if (currentBalance() <= 0) {
      // No balance → show pop-up, do NOT switch
      showNoBalanceModal();
      return;
    }
    // Fable yetki gerektirir — yetkisiz kullanıcıya bilgi modalı, model değişmez
    const axField = RESTRICTED_MODELS[m];
    if (axField && !user[axField]) { showModelAccessModal(m); return; }
    // Opus / Fable are the most expensive models → always confirm before selecting
    if ((m === 'opus' || m === 'fable' || m === 'gpt-6') && currentModel !== m) {
      const ok = await confirmExpensiveModel(m);
      if (!ok) return; // stay on the current model
    }
    currentModel = m;
    document.querySelectorAll('.model-btn').forEach(b => b.classList.toggle('active', b.dataset.m === m));
    updateMtActive();
    refreshBalanceDisplay();
  };

  // Secili modelin bulundugu grup, kapaliyken de basliginda gorunur.
  // (Eskiden "Tum Modeller" cubugundaki gosterge bu isi yapiyordu.)
  function updateMtActive() { markActiveGroup(); }

  // ── Akordiyon: ayni anda tek saglayici acik ──
  window.toggleModelGroup = function (btn) {
    const grp = btn.closest('.model-group');
    const acikti = grp.classList.contains('open');
    document.querySelectorAll('.model-group.open').forEach(g => {
      g.classList.remove('open');
      g.querySelector('.model-group-head')?.setAttribute('aria-expanded', 'false');
    });
    if (!acikti) {
      grp.classList.add('open');
      btn.setAttribute('aria-expanded', 'true');
      // Acilan grubun basligini panelin ustune hizala — telefonda "neresi acildi"
      // belirsizligini bitirir. Yukseklik animasyonu bitince calisir (zamanlayici yedek).
      const hizala = () => {
        const bar = document.getElementById('modelBtns');
        if (!bar || bar.scrollHeight <= bar.clientHeight) return;
        const fark = grp.getBoundingClientRect().top - bar.getBoundingClientRect().top;
        if (Math.abs(fark) > 2) bar.scrollTop = bar.scrollTop + fark;
      };
      grp.querySelector('.model-group-btns')?.addEventListener('transitionend', hizala, { once: true });
      setTimeout(hizala, 400);
    }
    try { localStorage.setItem('openModelGroup', acikti ? '' : (grp.dataset.g || '')); } catch (e) {}
  };

  // Secili model hangi gruptaysa, grup kapaliyken de basliginda gorunsun
  function markActiveGroup() {
    document.querySelectorAll('.model-group').forEach(g => {
      const sahip = !!g.querySelector('.model-btn[data-m="' + currentModel + '"]');
      const sel = g.querySelector('.group-sel');
      if (sel) sel.textContent = sahip ? (MODEL_LABELS[currentModel] || currentModel) : '';
    });
  }

  function initModelBar() {
    updateMtActive();
    try {
      const son = localStorage.getItem('openModelGroup');
      if (son) {
        const g = document.querySelector('.model-group[data-g="' + son + '"]');
        if (g) { g.classList.add('open'); g.querySelector('.model-group-head')?.setAttribute('aria-expanded', 'true'); }
      }
    } catch (e) {}
  }

  // Pop-up when the user has no token balance left
  function showNoBalanceModal() {
    let overlay = document.getElementById('accessModal');
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.id = 'accessModal';
      overlay.className = 'access-overlay';
      overlay.innerHTML = `
        <div class="access-modal" onclick="event.stopPropagation()">
          <div class="access-icon">🪙</div>
          <h3 id="accessTitle"></h3>
          <p id="accessBody"></p>
          <a class="access-btn" id="accessTopup" href="/balance"></a>
          <button class="access-later" id="accessLater" onclick="document.getElementById('accessModal').classList.remove('show')"></button>
        </div>`;
      overlay.onclick = () => overlay.classList.remove('show');
      document.body.appendChild(overlay);
    }
    document.getElementById('accessTitle').textContent = T('chat.noBalanceTitle');
    document.getElementById('accessBody').textContent = T('chat.noBalanceBody');
    document.getElementById('accessTopup').textContent = T('chat.lowTopup');
    document.getElementById('accessLater').textContent = T('chat.notNow');
    overlay.classList.add('show');
  }

  // Kisitli model yetki modali — yetkisiz kullanici secince "yetki talep edin" der
  function showModelAccessModal(modelKey) {
    let ov = document.getElementById('fableAccessModal');
    if (!ov) {
      ov = document.createElement('div');
      ov.id = 'fableAccessModal';
      ov.className = 'access-overlay';
      ov.innerHTML = `
        <div class="access-modal" onclick="event.stopPropagation()">
          <div class="access-icon">👑</div>
          <h3 id="fableAxTitle"></h3>
          <p id="fableAxBody"></p>
          <button class="access-btn" id="fableAxOk"></button>
        </div>`;
      ov.onclick = () => ov.classList.remove('show');
      document.body.appendChild(ov);
    }
    const mName = MODEL_LABELS[modelKey] || modelKey;
    document.getElementById('fableAxTitle').textContent = T('chat.modelAccess.title').replace('{model}', mName);
    document.getElementById('fableAxBody').innerHTML = T('chat.modelAccess.body').replace(/\{model\}/g, mName);
    const ok = document.getElementById('fableAxOk');
    ok.textContent = T('chat.modelAccess.ok');
    ok.onclick = () => ov.classList.remove('show');
    ov.classList.add('show');
  }

  // Büyük mesaj onay modalı — dosya/metin çok büyükse uyarır ve daha ucuz modele
  // (Haiku) geçme seçeneği sunar. 'haiku' | 'send' | 'cancel' döndürür.
  function confirmBigMessage() {
    return new Promise((resolve) => {
      const isHaiku = currentModel === 'haiku';
      let ov = document.getElementById('bigMsgModal');
      if (!ov) {
        ov = document.createElement('div');
        ov.id = 'bigMsgModal';
        ov.className = 'access-overlay';
        ov.innerHTML = `
          <div class="access-modal" onclick="event.stopPropagation()">
            <div class="access-icon">⚠️</div>
            <h3 id="bigMsgTitle"></h3>
            <p id="bigMsgBody"></p>
            <button class="access-btn" id="bigMsgHaiku"></button>
            <button class="access-btn confirm-cancel" id="bigMsgKeep" style="margin-top:8px"></button>
            <button class="access-later" id="bigMsgCancel"></button>
          </div>`;
        document.body.appendChild(ov);
      }
      document.getElementById('bigMsgTitle').textContent = T('chat.bigMsg.title');
      document.getElementById('bigMsgBody').innerHTML = isHaiku ? T('chat.bigMsg.bodyHaiku') : T('chat.bigMsg.body');
      const haikuBtn = document.getElementById('bigMsgHaiku');
      const keepBtn = document.getElementById('bigMsgKeep');
      haikuBtn.textContent = T('chat.bigMsg.haiku');
      haikuBtn.style.display = isHaiku ? 'none' : '';
      keepBtn.className = isHaiku ? 'access-btn' : 'access-btn confirm-cancel';   // Haiku'daysa tek ana buton
      keepBtn.style.marginTop = isHaiku ? '0' : '8px';
      keepBtn.textContent = isHaiku ? T('chat.bigMsg.send') : T('chat.bigMsg.keep').replace('{model}', MODEL_LABELS[currentModel] || currentModel);
      document.getElementById('bigMsgCancel').textContent = T('chat.cancel');
      const done = (val) => { ov.classList.remove('show'); resolve(val); };
      ov.onclick = () => done('cancel');
      haikuBtn.onclick = () => done('haiku');
      keepBtn.onclick = () => done('send');
      document.getElementById('bigMsgCancel').onclick = () => done('cancel');
      ov.classList.add('show');
    });
  }

  // Confirm pop-up shown whenever the user selects an expensive model (Opus / Fable)
  function confirmExpensiveModel(m) {
    const k = RESTRICTED_MODELS[m] ? 'expensive' : 'opus';
    const mn = MODEL_LABELS[m] || m;
    const sub = (s) => s.replace(/\{model\}/g, mn);
    const info = { title: sub(T('chat.' + k + '.title')), body: sub(T('chat.' + k + '.body')), ok: T('chat.' + k + '.ok') };
    return new Promise((resolve) => {
      let ov = document.getElementById('confirmModal');
      if (!ov) {
        ov = document.createElement('div');
        ov.id = 'confirmModal';
        ov.className = 'access-overlay';
        ov.innerHTML = `
          <div class="access-modal" onclick="event.stopPropagation()">
            <div class="access-icon">⚠️</div>
            <h3 id="cExpTitle"></h3>
            <p id="cExpBody"></p>
            <div class="confirm-btns">
              <button class="access-btn confirm-cancel" id="cExpCancel">Vazgeç</button>
              <button class="access-btn" id="cExpOk"></button>
            </div>
          </div>`;
        document.body.appendChild(ov);
      }
      // Modal is reused — refresh the text every time (also keeps language current)
      document.getElementById('cExpTitle').textContent = info.title;
      document.getElementById('cExpBody').innerHTML = info.body;
      document.getElementById('cExpOk').textContent = info.ok;
      document.getElementById('cExpCancel').textContent = T('chat.cancel');
      const done = (val) => { ov.classList.remove('show'); resolve(val); };
      ov.onclick = () => done(false);
      document.getElementById('cExpCancel').onclick = () => done(false);
      document.getElementById('cExpOk').onclick = () => done(true);
      ov.classList.add('show');
    });
  }

  // ── Prompt packets ────────────────────────────
  window.usePrompt = function (key) {
    const input = document.getElementById('msgInput');
    input.value = PROMPTS[key] || '';
    autoResize(input);
    input.focus();
    const pos = input.value.indexOf('[');
    if (pos !== -1) input.setSelectionRange(pos, input.value.indexOf(']') + 1);
  };

  // ── File handling (multiple types, multiple files) ───
  window.handleFiles = async function (e) {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    for (const file of files) await uploadOne(file);
  };

  // Paste an image directly from clipboard (Ctrl+V) — no need to save first
  async function handlePaste(e) {
    const items = e.clipboardData?.items;
    if (!items) return;
    const images = [];
    for (const it of items) {
      if (it.type && it.type.startsWith('image/')) {
        const f = it.getAsFile();
        if (f) images.push(f);
      }
    }
    if (!images.length) return; // let normal text paste happen
    e.preventDefault();
    for (const img of images) {
      const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const named = new File([img], `ekran-goruntusu-${ts}.png`, { type: img.type || 'image/png' });
      await uploadOne(named);
    }
  }

  // Resize/compress images client-side before upload (avoids Vercel 4.5MB body limit)
  async function processImage(file) {
    if (!file.type.startsWith('image/')) return file;
    try {
      const bitmap = await createImageBitmap(file);
      const MAX = 1600; // longest side in px
      let w = bitmap.width, h = bitmap.height;
      if (Math.max(w, h) > MAX) {
        if (w >= h) { h = Math.round(h * MAX / w); w = MAX; }
        else        { w = Math.round(w * MAX / h); h = MAX; }
      }
      const canvas = document.createElement('canvas');
      canvas.width = w; canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(bitmap, 0, 0, w, h);
      const blob = await new Promise(r => canvas.toBlob(r, 'image/jpeg', 0.85));
      if (!blob) return file; // fallback
      const newName = file.name.replace(/\.[^.]+$/, '') + '.jpg';
      return new File([blob], newName, { type: 'image/jpeg' });
    } catch {
      return file; // fallback to original on error
    }
  }

  // Client-side ZIP extraction — reads text files in the browser so big
  // archives (resource packs etc.) never hit Vercel's 4.5MB upload limit.
  // Sunucudaki extractZip ile aynı mantık: bilinen belge/resim/arşiv/binary
  // türleri atlanır, geri kalan her dosyanın İÇERİĞİNE bakılır. Böylece
  // uzantısız dosyalar (Dockerfile, Makefile), .log, .mcfunction gibi metinler
  // de okunur. (Eskiden sabit bir uzantı listesi vardı, dışındakiler atlanıyordu.)
  const ZIP_SKIP = ['node_modules/','.git/','dist/','build/','.next/','__pycache__/','.cache/','vendor/'];
  const ZIP_CHAR_CAP = 500000;
  const ZIP_FILE_MAX = 500000;   // tek dosya için bayt sınırı (sunucuyla aynı)
  const ZIP_KIND = {
    doc:     ['.pdf','.doc','.docx','.xls','.xlsx','.ppt','.pptx','.odt','.ods','.odp'],
    image:   ['.jpg','.jpeg','.png','.gif','.webp','.bmp','.ico','.svg','.heic','.tif','.tiff','.psd'],
    archive: ['.zip','.rar','.7z','.tar','.gz','.tgz','.bz2','.xz'],
    binary:  ['.exe','.dll','.so','.dylib','.o','.class','.jar','.apk','.bin','.dat','.db','.sqlite',
              '.mp3','.mp4','.mov','.avi','.mkv','.wav','.ogg','.flac','.woff','.woff2','.ttf','.otf','.eot','.nbt']
  };

  function zipKindOf(ext) {
    for (const k in ZIP_KIND) if (ZIP_KIND[k].includes(ext)) return k;
    return null;
  }

  // Baytlara bakarak metin mi binary mi (kodlamadan bağımsız). Metinse çözer:
  // UTF-16 BOM → UTF-16, geçerli UTF-8 → UTF-8, değilse eski Türkçe Windows (1254).
  function zipBytesToText(bytes) {
    if (bytes.length >= 2 && ((bytes[0] === 0xFF && bytes[1] === 0xFE) || (bytes[0] === 0xFE && bytes[1] === 0xFF))) {
      return new TextDecoder(bytes[0] === 0xFF ? 'utf-16le' : 'utf-16be').decode(bytes);
    }
    const n = Math.min(bytes.length, 4096);
    let bad = 0;
    for (let i = 0; i < n; i++) {
      const b = bytes[i];
      if (b < 9 || (b > 13 && b < 32 && b !== 27)) bad++;   // ESC (27): renkli terminal loglarında normal, binary sinyali değil
    }
    if (n && bad / n > 0.05) return null;
    try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch { return new TextDecoder('windows-1254').decode(bytes); }
  }

  // Atlanan dosyalara göre kullanıcıya ne yapması gerektiğini söyler
  function zipSkipAdvice(skip) {
    const tips = [];
    if (skip.doc)     tips.push(`${skip.doc} PDF/Word/Excel/PowerPoint dosyası okunmadı: bunları ZIP'lemeden tek tek yükleyin`);
    if (skip.image)   tips.push(`${skip.image} resim okunmadı: resimleri ZIP'lemeden tek tek yükleyin`);
    if (skip.archive) tips.push(`${skip.archive} iç içe arşiv okunmadı: içteki ZIP'i çıkarıp ayrıca yükleyin (RAR/7z desteklenmez)`);
    if (skip.binary)  tips.push(`${skip.binary} program/ses/video gibi okunamayan dosya atlandı`);
    return tips;
  }

  // JSZip'in teknik (İngilizce) hatalarını anlaşılır Türkçeye çevirir
  function zipErrorText(err) {
    const m = String((err && err.message) || err);
    if (/encrypted/i.test(m)) return 'Şifreli ZIP dosyaları açılamıyor. Şifresiz olarak yeniden sıkıştırıp tekrar deneyin.';
    if (/central directory|is this a zip|end of data|corrupted/i.test(m)) {
      return 'Dosya bozuk görünüyor ya da gerçek bir ZIP değil. RAR/7z arşivleri desteklenmez; dosyaları ZIP olarak sıkıştırıp tekrar deneyin.';
    }
    return m;
  }

  async function extractZipClient(file, tempId) {
    const zip = await JSZip.loadAsync(file);
    const paths = Object.keys(zip.files);
    let combined = '';
    let count = 0, truncated = false;
    const skip = { doc: 0, image: 0, archive: 0, binary: 0, other: 0 };

    for (const path of paths) {
      const entry = zip.files[path];
      if (entry.dir) continue;
      const base = path.split('/').pop();
      if (ZIP_SKIP.some(d => path.includes(d)) || base.startsWith('.')) { skip.other++; continue; }
      const lower = base.toLowerCase();
      const dot = lower.lastIndexOf('.');
      const kind = zipKindOf(dot > 0 ? lower.slice(dot) : '');
      if (kind) { skip[kind]++; continue; }

      let bytes;
      try { bytes = await entry.async('uint8array'); } catch { skip.other++; continue; }
      if (bytes.length > ZIP_FILE_MAX) { skip.other++; continue; }
      const content = zipBytesToText(bytes);
      if (content === null) { skip.binary++; continue; }
      if (!content.trim()) continue;

      const block = `\n\n===== DOSYA: ${path} =====\n${content}`;
      if (combined.length + block.length > ZIP_CHAR_CAP) { truncated = true; break; }
      combined += block;
      count++;
      // live progress on chip
      const chip = document.getElementById(tempId);
      if (chip) chip.querySelector('.chip-status').textContent = `${count} dosya okundu…`;
    }

    const skipped = skip.doc + skip.image + skip.archive + skip.binary + skip.other;
    let header = `[ZIP: ${file.name} — ${count} metin dosyası okundu` +
      (skipped ? `, ${skipped} dosya atlandı (belge/resim/binary)` : '') + ']';
    if (truncated) header += '\n[NOT: İçerik çok büyük, bir kısmı kesildi]';

    return { text: header + combined, count, skip };
  }

  // ── Word / Excel / PowerPoint / PDF → tarayıcıda metne çevrilir ───
  // Dosyanın kendisi sunucuya gitmez, yalnızca çıkarılan metin mesajla gider. Böylece
  // Vercel'in 4,5 MB gövde sınırına takılmaz: görselli sunumlar ve taranmış PDF'ler
  // genelde 4 MB'tan büyüktür (müşteri şikâyeti 09.10.2026: "yüklemeye izin vermiyor").
  const MAX_UPLOAD = 4 * 1024 * 1024;     // sunucuya giden dosyalar için (Vercel 4,5 MB'ın altı)
  const DOC_MAX = 50 * 1024 * 1024;       // tarayıcıda okunan belgeler için
  const DOC_CHAR_CAP = 500000;            // sunucudaki MAX_FILE_CHARS ile aynı
  const SCAN_PAGES = 5;                   // taranmış PDF'te resim olarak eklenecek sayfa sayısı
  const OFFICE_EXTS = ['.docx', '.docm', '.xlsx', '.xlsm', '.pptx', '.pptm'];
  const OLD_OFFICE = { '.doc': 'Word', '.xls': 'Excel', '.ppt': 'PowerPoint', '.odt': 'Word', '.ods': 'Excel', '.odp': 'PowerPoint' };
  const NEW_EXT = { Word: '.docx', Excel: '.xlsx', PowerPoint: '.pptx' };

  const xmlDoc = str => new DOMParser().parseFromString(str, 'application/xml');
  // Öneklerden (w:, a:, x:) bağımsız, yerel ada göre arar
  const els = (node, name) => Array.from(node.getElementsByTagNameNS('*', name));
  const kids = (node, name) => Array.from(node.children).filter(c => c.localName === name);

  async function docxText(zip) {
    const f = zip.file('word/document.xml');
    if (!f) throw new Error('Belgenin içeriği bulunamadı.');
    const body = els(xmlDoc(await f.async('string')), 'body')[0];
    if (!body) throw new Error('Belgenin içeriği bulunamadı.');
    // Paragraf içi: metin, sekme, satır sonu. pPr/rPr biçim tanımıdır (sekme durakları vb.), atlanır.
    const runText = n => {
      let s = '';
      for (const c of n.children) {
        const l = c.localName;
        if (l === 't') s += c.textContent;
        else if (l === 'tab') s += '\t';
        else if (l === 'br' || l === 'cr') s += '\n';
        else if (l !== 'pPr' && l !== 'rPr') s += runText(c);
      }
      return s;
    };
    const out = [];
    const walk = n => {
      for (const c of n.children) {
        if (c.localName === 'p') out.push(runText(c));
        else if (c.localName === 'tbl') {
          for (const tr of kids(c, 'tr')) {
            out.push(kids(tr, 'tc').map(tc => kids(tc, 'p').map(runText).join(' ').trim()).join(' | '));
          }
          out.push('');
        } else walk(c);   // sdt, customXml gibi sarmalayıcılar
      }
    };
    walk(body);
    return { text: out.join('\n').replace(/\n{3,}/g, '\n\n').trim(), count: 0, unit: '' };
  }

  async function pptxText(zip) {
    const num = p => parseInt(p.match(/(\d+)\.xml$/)[1], 10);
    const slides = Object.keys(zip.files).filter(p => /^ppt\/slides\/slide\d+\.xml$/.test(p)).sort((a, b) => num(a) - num(b));
    if (!slides.length) throw new Error('Sunuda slayt bulunamadı.');
    const paras = node => els(node, 'p').map(p => els(p, 't').map(t => t.textContent).join('')).filter(s => s.trim());
    let text = '', truncated = false;
    for (const [i, path] of slides.entries()) {
      let block = `\n\n--- Slayt ${i + 1} ---\n` + paras(xmlDoc(await zip.file(path).async('string'))).join('\n');
      // Konuşmacı notları: slaydın ilişki dosyasından bulunur; yalnızca not metni (body) alınır
      const rels = zip.file(path.replace('slides/', 'slides/_rels/') + '.rels');
      const rel = rels && els(xmlDoc(await rels.async('string')), 'Relationship').find(r => /\/notesSlide$/.test(r.getAttribute('Type')));
      const notesFile = rel && zip.file('ppt/' + rel.getAttribute('Target').replace(/^\.\.\//, ''));
      if (notesFile) {
        const notes = els(xmlDoc(await notesFile.async('string')), 'sp')
          .filter(sp => els(sp, 'ph').some(ph => ph.getAttribute('type') === 'body'))
          .flatMap(paras);
        if (notes.length) block += '\n[Konuşmacı notları] ' + notes.join(' ');
      }
      if (text.length + block.length > DOC_CHAR_CAP) { truncated = true; break; }
      text += block;
    }
    return { text: text.trim(), count: slides.length, unit: 'slayt', truncated };
  }

  // Excel tarih seri numarası → 05.03.2026 (14:30); yalnızca saatse 14:30
  function excelDate(v) {
    const d = new Date(Math.round((v - 25569) * 86400000));
    if (isNaN(d)) return String(v);
    const p = n => String(n).padStart(2, '0');
    const time = `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
    if (v < 1) return time;
    const date = `${p(d.getUTCDate())}.${p(d.getUTCMonth() + 1)}.${d.getUTCFullYear()}`;
    return v % 1 ? `${date} ${time}` : date;
  }

  async function xlsxText(zip) {
    const read = async p => { const f = zip.file(p); return f ? xmlDoc(await f.async('string')) : null; };
    const wb = await read('xl/workbook.xml');
    if (!wb) throw new Error('Çalışma kitabının içeriği bulunamadı.');
    const relMap = {};
    const rels = await read('xl/_rels/workbook.xml.rels');
    if (rels) for (const r of els(rels, 'Relationship')) relMap[r.getAttribute('Id')] = r.getAttribute('Target');
    const ss = await read('xl/sharedStrings.xml');
    const strings = ss ? els(ss, 'si').map(si => els(si, 't').map(t => t.textContent).join('')) : [];
    // Hangi hücre stilleri tarih/saat? (yerleşik 14–22, 45–47 ya da d/m/y/h/s içeren özel biçim)
    const dateStyle = [];
    const st = await read('xl/styles.xml');
    if (st) {
      const custom = {};
      for (const nf of els(st, 'numFmt')) custom[nf.getAttribute('numFmtId')] = nf.getAttribute('formatCode') || '';
      const xfs = els(st, 'cellXfs')[0];
      if (xfs) for (const xf of kids(xfs, 'xf')) {
        const id = +xf.getAttribute('numFmtId') || 0;
        const code = (custom[id] || '').replace(/"[^"]*"|\[[^\]]*\]|\\./g, '');
        dateStyle.push((id >= 14 && id <= 22) || (id >= 45 && id <= 47) || /[dmyhs]/i.test(code));
      }
    }
    const colIndex = ref => { let n = 0; for (const ch of ref.replace(/\d+$/, '')) n = n * 26 + ch.charCodeAt(0) - 64; return n - 1; };
    let text = '', count = 0, truncated = false;
    for (const sh of els(wb, 'sheet')) {
      const rid = sh.getAttribute('r:id') || Array.from(sh.attributes).find(a => a.localName === 'id')?.value;
      const target = relMap[rid];
      if (!target) continue;
      const doc = await read(target.startsWith('/') ? target.slice(1) : 'xl/' + target.replace(/^\.\//, ''));
      if (!doc) continue;
      const rows = [];
      for (const row of els(doc, 'row')) {
        const cells = [];
        for (const c of kids(row, 'c')) {
          const ref = c.getAttribute('r');
          const col = ref ? colIndex(ref) : cells.length;
          const t = c.getAttribute('t');
          const v = kids(c, 'v')[0]?.textContent ?? '';
          let val = v;
          if (t === 's') val = strings[+v] ?? '';
          else if (t === 'inlineStr') val = els(c, 't').map(x => x.textContent).join('');
          else if (t === 'b') val = v === '1' ? 'DOĞRU' : 'YANLIŞ';
          else if (!t && v !== '' && dateStyle[+c.getAttribute('s') || 0]) val = excelDate(+v);
          cells[col] = String(val).replace(/[\t\r\n]+/g, ' ');
        }
        rows.push(Array.from(cells, x => x ?? '').join('\t').replace(/\t+$/, ''));
      }
      while (rows.length && !rows[rows.length - 1]) rows.pop();
      const block = `\n\n===== Sayfa: ${sh.getAttribute('name')} =====\n` + rows.join('\n');
      if (text.length + block.length > DOC_CHAR_CAP) { truncated = true; break; }
      text += block; count++;
    }
    if (!count && !truncated) throw new Error('Çalışma kitabında okunabilir sayfa bulunamadı.');
    return { text: text.trim(), count, unit: 'sayfa', truncated };
  }

  async function extractOfficeClient(file, ext) {
    let zip;
    try { zip = await JSZip.loadAsync(file); }
    catch (e) { throw new Error('Dosya açılamadı. Şifreli ya da bozuk olabilir; şifresini kaldırıp veya yeniden kaydedip tekrar deneyin.'); }
    if (ext.startsWith('.doc')) return docxText(zip);
    if (ext.startsWith('.ppt')) return pptxText(zip);
    return xlsxText(zip);
  }

  // PDF okuyucu (pdf.js) yalnızca ilk PDF'te, CDN'den yüklenir
  const PDFJS_URL = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/4.10.38/';
  let pdfjsReady = null;
  function loadPdfJs() {
    if (!pdfjsReady) {
      // iOS 17.3 ve öncesi gibi eski tarayıcılarda eksik; hem sayfaya hem worker'a eklenir
      const poly = 'if(!Promise.withResolvers)Promise.withResolvers=function(){let a,b;const p=new Promise((x,y)=>{a=x;b=y});return{promise:p,resolve:a,reject:b}};';
      if (!Promise.withResolvers) Promise.withResolvers = function () { let a, b; const p = new Promise((x, y) => { a = x; b = y; }); return { promise: p, resolve: a, reject: b }; };
      pdfjsReady = import(PDFJS_URL + 'pdf.min.mjs').then(lib => {
        const worker = poly + `await import(${JSON.stringify(PDFJS_URL + 'pdf.worker.min.mjs')});`;
        lib.GlobalWorkerOptions.workerSrc = URL.createObjectURL(new Blob([worker], { type: 'text/javascript' }));
        return lib;
      }).catch(err => { pdfjsReady = null; throw err; });
    }
    return pdfjsReady;
  }

  async function extractPdfClient(lib, file, tempId) {
    let pdf;
    try {
      pdf = await lib.getDocument({ data: new Uint8Array(await file.arrayBuffer()), isEvalSupported: false }).promise;
    } catch (e) {
      if (e && e.name === 'PasswordException') throw new Error('Şifreli PDF açılamıyor. Şifresini kaldırıp tekrar yükleyin.');
      throw new Error('PDF açılamadı, dosya bozuk olabilir.');
    }
    try {
      const chip = document.getElementById(tempId);
      let text = '', count = 0, truncated = false;
      for (let i = 1; i <= pdf.numPages; i++) {
        const page = await pdf.getPage(i);
        const tc = await page.getTextContent();
        const pageText = tc.items.map(it => (it.str || '') + (it.hasEOL ? '\n' : '')).join('').replace(/[ \t]+\n/g, '\n').trim();
        page.cleanup();
        const block = `\n\n--- Sayfa ${i} ---\n${pageText}`;
        if (text.length + block.length > DOC_CHAR_CAP) { truncated = true; break; }
        text += block; count++;
        if (chip) chip.querySelector('.chip-status').textContent = `${i}/${pdf.numPages} sayfa…`;
      }
      // Neredeyse hiç metin yoksa taranmış (fotoğraf) PDF'tir: ilk sayfalar resim olarak eklenir
      if (text.replace(/--- Sayfa \d+ ---/g, '').replace(/\s/g, '').length < 30) {
        const images = [];
        for (let i = 1; i <= Math.min(pdf.numPages, SCAN_PAGES); i++) {
          if (chip) chip.querySelector('.chip-status').textContent = `sayfa ${i} resme çevriliyor…`;
          const page = await pdf.getPage(i);
          const base = page.getViewport({ scale: 1 });
          const viewport = page.getViewport({ scale: Math.min(2.5, 1600 / Math.max(base.width, base.height)) });
          const canvas = document.createElement('canvas');
          canvas.width = Math.round(viewport.width); canvas.height = Math.round(viewport.height);
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
          await page.render({ canvasContext: ctx, viewport }).promise;
          page.cleanup();
          const blob = await new Promise(r => canvas.toBlob(r, 'image/jpeg', 0.8));
          if (!blob) continue;
          const data = await new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(String(fr.result).split(',')[1]); fr.onerror = rej; fr.readAsDataURL(blob); });
          images.push({ data, size: blob.size, page: i });
        }
        return { scanned: true, images, pages: pdf.numPages };
      }
      return { text: text.trim(), count, unit: 'sayfa', truncated };
    } finally {
      pdf.destroy();
    }
  }

  // Okunan belgeyi eke dönüştürür (metin ya da taranmış sayfaların resimleri).
  // PDF okuyucu yüklenemezse (çok eski tarayıcı / ağ engeli) 'fallback' döner: küçük PDF'ler
  // eskisi gibi sunucuda okunur.
  async function attachDocument(rawFile, ext) {
    const tempId = 'att-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);
    addAttachmentChip(tempId, rawFile.name, 'uploading');
    let lib = null;
    if (ext === '.pdf') {
      try { lib = await loadPdfJs(); }
      catch (e) { removeAttachmentChip(tempId); return 'fallback'; }
    }
    try {
      const r = ext === '.pdf' ? await extractPdfClient(lib, rawFile, tempId) : await extractOfficeClient(rawFile, ext);
      if (r.scanned) {
        removeAttachmentChip(tempId);
        if (!r.images.length) throw new Error('PDF sayfaları okunamadı.');
        const stem = rawFile.name.replace(/\.pdf$/i, '');
        for (const img of r.images) {
          const id = tempId + '-' + img.page;
          const data = { kind: 'image', mediaType: 'image/jpeg', data: img.data, filename: `${stem} — sayfa ${img.page}.jpg`, size: img.size };
          addAttachmentChip(id, data.filename, 'uploading');
          pendingAttachments.push({ tempId: id, ...data });
          updateAttachmentChip(id, data);
        }
        if (window.toast) {
          toast(`"${rawFile.name}" taranmış (metin içermeyen) bir PDF. ` +
            (r.pages > r.images.length
              ? `İlk ${r.images.length} sayfası resim olarak eklendi; diğer sayfalar için PDF'i bölerek ya da sayfaların fotoğrafını ekleyerek devam edin.`
              : 'Sayfaları resim olarak eklendi; yapay zeka sayfalara bakarak okuyacak.'), 'warning', 10000);
        }
        return;
      }
      if (!r.text.replace(/---.*---|=====.*=====/g, '').trim()) throw new Error('Dosyada okunabilir metin bulunamadı.');
      pendingAttachments.push({ tempId, kind: 'text', text: r.text, filename: rawFile.name });
      const chip = document.getElementById(tempId);
      if (chip) {
        chip.classList.remove('uploading');
        chip.querySelector('.chip-icon').textContent = ext === '.pdf' ? '📄' : ext.startsWith('.xls') ? '📊' : ext.startsWith('.ppt') ? '📽️' : '📝';
        chip.querySelector('.chip-status').textContent = (r.count ? `${r.count} ${r.unit}` : `${r.text.length.toLocaleString('tr-TR')} karakter`) + (r.truncated ? ' (kısaltıldı)' : '');
      }
      if (r.truncated && window.toast) toast(`"${rawFile.name}" çok uzun; ilk ${r.count} ${r.unit} eklendi.`, 'warning', 8000);
    } catch (err) {
      removeAttachmentChip(tempId);
      if (window.toast) toast(`"${rawFile.name}" eklenemedi: ${err.message}`, 'error', 9000);
    }
  }

  async function uploadOne(rawFile) {
    const lowerN = rawFile.name.toLowerCase();

    // RAR/7z/tar: ne tarayıcıda ne sunucuda açılabiliyor — boşuna yüklemeden söyle.
    // Yol gösterici mesajlar uzun olduğu için toast'lar varsayılan 3,5 sn'den uzun kalır.
    if (/\.(rar|7z|tar|gz|tgz|bz2|xz)$/.test(lowerN)) {
      if (window.toast) toast(`"${rawFile.name}" yüklenemedi: RAR/7z arşivleri desteklenmiyor. Dosyaları ZIP olarak sıkıştırıp tekrar deneyin.`, 'error', 9000);
      return;
    }

    // ZIP → extract in the browser, attach as text (no server upload)
    if (lowerN.endsWith('.zip') && typeof JSZip !== 'undefined') {
      const tempId = 'att-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);
      addAttachmentChip(tempId, rawFile.name, 'uploading');
      try {
        const { text, count, skip } = await extractZipClient(rawFile, tempId);
        const tips = zipSkipAdvice(skip);
        if (count === 0) {
          throw new Error('İçinde okunabilir metin dosyası yok.' + (tips.length ? ' ' + tips.join('; ') + '.' : ''));
        }
        pendingAttachments.push({ tempId, kind: 'text', text, filename: rawFile.name });
        const chip = document.getElementById(tempId);
        if (chip) {
          chip.classList.remove('uploading');
          chip.querySelector('.chip-icon').textContent = '🗜️';
          chip.querySelector('.chip-status').textContent = `${count} dosya`;
        }
        // Metinler eklendi ama belgeler atlandıysa sessiz geçme: kullanıcı PDF'lerinin
        // de okunduğunu sanabilir. (Projelerdeki resim/font atlamaları normal, uyarı yok.)
        if (skip.doc && window.toast) {
          toast(`"${rawFile.name}" eklendi, ancak ${zipSkipAdvice({ doc: skip.doc })[0]}.`, 'warning', 10000);
        }
      } catch (err) {
        removeAttachmentChip(tempId);
        if (window.toast) toast(`"${rawFile.name}" açılamadı: ${zipErrorText(err)}`, 'error', 12000);
      }
      return;
    }

    // Word / Excel / PowerPoint / PDF → tarayıcıda okunur (bkz. attachDocument)
    const ext = lowerN.includes('.') ? lowerN.slice(lowerN.lastIndexOf('.')) : '';
    if (OLD_OFFICE[ext]) {
      if (window.toast) toast(`"${rawFile.name}" bu biçimde (${ext}) okunamıyor. Dosyayı açıp "Farklı Kaydet" ile ${NEW_EXT[OLD_OFFICE[ext]]} ya da PDF olarak kaydedin, sonra tekrar yükleyin.`, 'error', 12000);
      return;
    }
    if ((OFFICE_EXTS.includes(ext) && typeof JSZip !== 'undefined') || ext === '.pdf') {
      if (rawFile.size > DOC_MAX) {
        if (window.toast) toast(`"${rawFile.name}" çok büyük (${formatSize(rawFile.size)}). En fazla 50 MB belge eklenebilir.`, 'error');
        return;
      }
      if ((await attachDocument(rawFile, ext)) !== 'fallback') return;
    }

    const file = await processImage(rawFile);

    // Vercel rejects request bodies over 4.5MB before they reach the server,
    // returning a non-JSON error. Catch oversized files here with a clear message.
    if (file.size > MAX_UPLOAD) {
      if (window.toast) {
        toast(`"${rawFile.name}" çok büyük (${formatSize(file.size)}). En fazla 4 MB dosya yükleyebilirsiniz.`, 'error');
      }
      return;
    }

    const tempId = 'att-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);
    addAttachmentChip(tempId, file.name, 'uploading');

    try {
      const fd = new FormData();
      fd.append('file', file);
      const res = await fetch('/api/chat/upload', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}` },
        body: fd
      });
      // Vercel can return a plain-text error (e.g. "Request Entity Too Large")
      // for oversized requests — parsing that as JSON throws "unexpected token".
      const data = await res.json().catch(() => ({
        error: 'Dosya çok büyük veya işlenemedi. Lütfen daha küçük bir dosya deneyin (en fazla 4 MB).'
      }));
      if (!res.ok) throw new Error(data.error || 'Yükleme başarısız');

      pendingAttachments.push({ tempId, ...data });
      updateAttachmentChip(tempId, data);
    } catch (err) {
      removeAttachmentChip(tempId);
      if (window.toast) toast(`"${file.name}" yüklenemedi: ${err.message}`, 'error');
      else alert(`"${file.name}" yüklenemedi: ${err.message}`);
    }
  }

  function addAttachmentChip(id, filename, state) {
    const list = document.getElementById('attachmentsList');
    const chip = document.createElement('div');
    chip.className = 'attach-chip ' + state;
    chip.id = id;
    chip.innerHTML = `
      <span class="chip-icon">📎</span>
      <span class="chip-name">${esc(filename)}</span>
      <span class="chip-status">Yükleniyor…</span>
      <button class="chip-del" onclick="removeAttachment('${id}')">×</button>`;
    list.appendChild(chip);
  }

  function updateAttachmentChip(id, data) {
    const chip = document.getElementById(id);
    if (!chip) return;
    chip.classList.remove('uploading');

    let icon = '📎';
    let detail = '';
    if (data.kind === 'image') {
      icon = '🖼️';
      detail = formatSize(data.size);
      // Inline image preview
      const img = document.createElement('img');
      img.src = `data:${data.mediaType};base64,${data.data}`;
      img.className = 'chip-thumb';
      chip.querySelector('.chip-icon').replaceWith(img);
    } else if (data.kind === 'text') {
      icon = data.pages ? '📄' : '📝';
      detail = data.pages ? `${data.pages} sayfa` : `${data.text.length.toLocaleString('tr-TR')} karakter`;
      chip.querySelector('.chip-icon').textContent = icon;
    }
    chip.querySelector('.chip-status').textContent = detail;
  }

  function removeAttachmentChip(id) {
    document.getElementById(id)?.remove();
  }

  window.removeAttachment = function (id) {
    pendingAttachments = pendingAttachments.filter(a => a.tempId !== id);
    removeAttachmentChip(id);
  };

  function clearAllAttachments() {
    pendingAttachments = [];
    document.getElementById('attachmentsList').innerHTML = '';
  }

  function formatSize(bytes) {
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024*1024) return (bytes/1024).toFixed(0) + ' KB';
    return (bytes/(1024*1024)).toFixed(1) + ' MB';
  }

  // ── Sidebar: projects (folders) + conversations ──
  let allConvs = [];
  let allProjects = [];
  let currentProjectId = null;      // "new chat in this project" context
  const collapsedProjects = new Set();

  // Sohbetler YALNIZ bu cihazda (IndexedDB, js/localdb.js) durur; sunucu sohbet saklamaz.
  // Deneme (vitrin) hesabında vitrin sohbetleri sunucudan salt-okunur gelir, üstüne
  // o cihazda açılan sohbetler eklenir.
  const DB = window.LocalChats;
  let showcaseConvs = [];           // deneme hesabı: salt-okunur vitrin satırları
  const isDemoUser = !isGuest && String(user.email || '').toLowerCase() === 'demo@example.com';

  async function refreshSidebar() {
    const [convs, projects] = await Promise.all([DB.listConvs(), DB.listProjects()]);
    allConvs = convs.concat(showcaseConvs);
    allProjects = projects;
    renderSidebar();
  }

  async function loadConversationList() {
    if (isDemoUser && !showcaseConvs.length) {
      try {
        const res = await fetch('/api/public/showcase');
        if (res.ok) showcaseConvs = ((await res.json()).conversations || []).map(c => ({ ...c, projectId: null, readonly: true }));
      } catch (e) {}
    }
    await refreshSidebar();
    if (allConvs.length > 0 && !currentConvId) await loadConversation(allConvs[0].id);
  }

  function convRow(c) {
    // Misafirde / vitrin satırında eylem butonları hiç çizilmez — sohbet salt-okunur gezilir
    const acts = (isGuest || c.readonly) ? '' : `
      <div class="conv-acts">
        <button onclick="togglePin('${c.id}',event)" title="${esc(T(c.pinned ? 'chat.unpin' : 'chat.pin'))}">📌</button>
        <button onclick="renameConv('${c.id}',event)" title="${esc(T('chat.rename'))}">✏️</button>
        <button onclick="openMove('${c.id}',event)" title="${esc(T('chat.moveToProject'))}">📁</button>
        <button onclick="deleteConv('${c.id}',event)" title="${esc(T('chat.delete'))}">✕</button>
      </div>`;
    return `<div class="conv-item${currentConvId === c.id ? ' active' : ''}" data-id="${c.id}" onclick="loadConversation('${c.id}')">
      <span class="conv-title">${c.pinned ? '📌 ' : ''}${esc(c.title || T('chat.untitled'))}</span>${acts}
    </div>`;
  }

  window.togglePin = async function (id, e) {
    e.stopPropagation();
    const conv = await DB.getConv(id);
    if (!conv) return;
    conv.pinned = !conv.pinned;
    await DB.putConv(conv);
    await refreshSidebar();
    toast(conv.pinned ? T('chat.pinned') : T('chat.unpinned'), 'success');
  };

  function renderSidebar() {
    const list = document.getElementById('convList');
    if (!list) return;
    const byProject = {};
    const ungrouped = [];
    allConvs.forEach(c => {
      if (c.projectId) (byProject[c.projectId] = byProject[c.projectId] || []).push(c);
      else ungrouped.push(c);
    });

    let html = '';
    allProjects.forEach(p => {
      const chats = byProject[p.id] || [];
      const isCol = collapsedProjects.has(p.id);
      html += `<div class="proj-group">
        <div class="proj-head" onclick="toggleProject('${p.id}')">
          <span class="proj-caret">${isCol ? '▸' : '▾'}</span>
          <span class="proj-name">📁 ${esc(p.name)}</span>
          <span class="proj-count">${chats.length}</span>
          <span class="proj-acts">
            <button onclick="newChatInProject('${p.id}',event)" title="${esc(T('chat.newChatInProject'))}">＋</button>
            <button onclick="renameProjectUI('${p.id}',event)" title="${esc(T('chat.rename'))}">✏️</button>
            <button onclick="deleteProjectUI('${p.id}',event)" title="${esc(T('chat.deleteProject'))}">🗑️</button>
          </span>
        </div>
        <div class="proj-chats${isCol ? ' hidden' : ''}">
          ${chats.map(convRow).join('') || `<div class="proj-empty">${esc(T('chat.empty'))}</div>`}
        </div>
      </div>`;
    });

    if (ungrouped.length) {
      if (allProjects.length) html += `<div class="conv-section-label">${esc(T('chat.chats'))}</div>`;
      html += ungrouped.map(convRow).join('');
    }
    list.innerHTML = html;
  }

  window.toggleProject = function (id) {
    if (collapsedProjects.has(id)) collapsedProjects.delete(id); else collapsedProjects.add(id);
    renderSidebar();
  };

  window.newProject = async function () {
    if (isDemoUser) return toast(T('chat.demoReadonly'), 'warning');
    const name = await uiPrompt(T('chat.projectNamePrompt'));
    if (!name || !name.trim()) return;
    await DB.putProject({ id: DB.uuid(), name: name.trim().slice(0, 60), createdAt: new Date().toISOString() });
    await refreshSidebar();
    toast(T('chat.projectCreated'), 'success');
  };

  window.renameProjectUI = async function (id, e) {
    e.stopPropagation();
    const p = allProjects.find(x => x.id === id);
    const name = await uiPrompt(T('chat.newProjectName'), p ? p.name : '');
    if (!name || !name.trim() || !p) return;
    await DB.putProject({ ...p, name: name.trim().slice(0, 60) });
    await refreshSidebar();
  };

  window.deleteProjectUI = async function (id, e) {
    e.stopPropagation();
    if (!(await uiConfirm(T('chat.deleteProjectConfirm')))) return;
    await DB.deleteProject(id);     // içindeki sohbetler silinmez, "projesiz"e döner
    await refreshSidebar();
    toast(T('chat.projectDeleted'), 'success');
  };

  window.newChatInProject = function (id, e) {
    e.stopPropagation();
    newChat();
    currentProjectId = id;  // set AFTER newChat (which clears it)
    toast(T('chat.newChatInProjectHint'), 'success');
  };

  window.renameConv = async function (id, e) {
    e.stopPropagation();
    const conv = await DB.getConv(id);
    if (!conv) return;
    const title = await uiPrompt(T('chat.newTitle'), conv.title || '');
    if (!title || !title.trim()) return;
    conv.title = title.trim().slice(0, 80);
    await DB.putConv(conv);
    await refreshSidebar();
  };

  window.openMove = function (id, e) {
    e.stopPropagation();
    let ov = document.getElementById('moveModal');
    if (!ov) {
      ov = document.createElement('div'); ov.id = 'moveModal'; ov.className = 'access-overlay';
      ov.onclick = () => ov.classList.remove('show');
      document.body.appendChild(ov);
    }
    const c = allConvs.find(x => x.id === id);
    const opts = allProjects.map(p =>
      `<button class="move-opt${c && c.projectId === p.id ? ' cur' : ''}" onclick="moveConv('${id}','${p.id}')">📁 ${esc(p.name)}</button>`
    ).join('');
    ov.innerHTML = `<div class="move-modal" onclick="event.stopPropagation()">
      <h3>${esc(T('chat.moveToProject'))}</h3>
      ${allProjects.length ? opts : `<p class="move-empty">${esc(T('chat.noProjectsYet'))}</p>`}
      ${c && c.projectId ? `<button class="move-opt remove" onclick="moveConv('${id}','')">✕ ${esc(T('chat.removeFromProject'))}</button>` : ''}
      <button class="persona-close" onclick="document.getElementById('moveModal').classList.remove('show')">${esc(T('chat.close'))}</button>
    </div>`;
    ov.classList.add('show');
  };

  window.moveConv = async function (id, projectId) {
    const conv = await DB.getConv(id);
    if (!conv) return;
    conv.projectId = (projectId && allProjects.some(p => p.id === projectId)) ? projectId : null;
    await DB.putConv(conv);
    await refreshSidebar();
    document.getElementById('moveModal').classList.remove('show');
    toast(T('chat.moved'), 'success');
  };

  // Styled input dialog (replaces the plain browser prompt) → Promise<string|null>
  function uiPrompt(title, value = '') {
    return new Promise((resolve) => {
      let ov = document.getElementById('promptModal');
      if (!ov) {
        ov = document.createElement('div'); ov.id = 'promptModal'; ov.className = 'access-overlay';
        document.body.appendChild(ov);
      }
      ov.innerHTML = `<div class="prompt-modal" onclick="event.stopPropagation()">
        <h3 id="pmTitle"></h3>
        <input id="pmInput" class="pm-input" maxlength="60" autocomplete="off">
        <div class="prompt-modal-btns">
          <button class="access-btn confirm-cancel" id="pmCancel"></button>
          <button class="access-btn" id="pmOk"></button>
        </div>
      </div>`;
      ov.querySelector('#pmTitle').textContent = title;
      const input = ov.querySelector('#pmInput');
      input.value = value;
      ov.querySelector('#pmCancel').textContent = T('ui.cancel');
      ov.querySelector('#pmOk').textContent = T('ui.ok');
      const done = (val) => { ov.classList.remove('show'); resolve(val); };
      ov.onclick = () => done(null);
      ov.querySelector('#pmCancel').onclick = () => done(null);
      ov.querySelector('#pmOk').onclick = () => done(input.value.trim() || null);
      input.onkeydown = (e) => {
        if (e.key === 'Enter') { e.preventDefault(); done(input.value.trim() || null); }
        else if (e.key === 'Escape') done(null);
      };
      ov.classList.add('show');
      setTimeout(() => { input.focus(); input.select(); }, 50);
    });
  }

  // Styled confirm dialog (replaces window.confirm) → Promise<boolean>
  function uiConfirm(message, opts = {}) {
    const danger = opts.danger !== false; // default: danger styling
    return new Promise((resolve) => {
      let ov = document.getElementById('confirmDialog');
      if (!ov) {
        ov = document.createElement('div'); ov.id = 'confirmDialog'; ov.className = 'access-overlay';
        document.body.appendChild(ov);
      }
      ov.innerHTML = `<div class="prompt-modal" onclick="event.stopPropagation()">
        <p class="cd-msg"></p>
        <div class="prompt-modal-btns">
          <button class="access-btn confirm-cancel" id="cdCancel"></button>
          <button class="access-btn${danger ? ' danger' : ''}" id="cdOk"></button>
        </div>
      </div>`;
      ov.querySelector('.cd-msg').textContent = message;
      ov.querySelector('#cdCancel').textContent = T('ui.cancel');
      ov.querySelector('#cdOk').textContent = opts.okText || T('ui.delete');
      const done = (val) => { ov.classList.remove('show'); document.removeEventListener('keydown', onKey); resolve(val); };
      const onKey = (e) => { if (e.key === 'Escape') done(false); };
      ov.onclick = () => done(false);
      ov.querySelector('#cdCancel').onclick = () => done(false);
      ov.querySelector('#cdOk').onclick = () => done(true);
      document.addEventListener('keydown', onKey);
      ov.classList.add('show');
    });
  }

  window.loadConversation = async function (id, force) {
    if (id === currentConvId && !force) return;
    // Misafir / vitrin satırı: salt-okunur public vitrin ucu. Üye: cihazdaki sohbeti.
    const row = allConvs.find(c => c.id === id);
    let conv = null;
    if (isGuest || (row && row.readonly)) {
      const res = await fetch(`/api/public/showcase/${encodeURIComponent(id)}`).catch(() => null);
      if (!res || !res.ok) return;
      conv = await res.json();
    } else {
      conv = await DB.getConv(id);
    }
    if (!conv) return;
    currentConvId = conv.id;
    revokeMediaUrls();

    document.querySelectorAll('.conv-item').forEach(el =>
      el.classList.toggle('active', el.dataset.id === id));

    const wrap = document.getElementById('messagesWrap');
    wrap.innerHTML = '';
    if (!conv.messages?.length) { showWelcome(); return; }

    const inner = document.createElement('div');
    inner.className = 'messages-inner'; inner.id = 'messagesInner';
    wrap.appendChild(inner);
    conv.messages.forEach(m => {
      const content = typeof m.content === 'string' ? m.content : (m.content?.[0]?.text || '');
      const shown = (m.role === 'user' && typeof m.display === 'string') ? m.display : content;
      appendBubble(m.role === 'user' ? 'user' : 'ai', shown, m.model, m);
    });
    wrap.scrollTop = wrap.scrollHeight;

    if (window.innerWidth <= 768 && !force) {
      document.getElementById('sidebar').classList.remove('open');
      document.getElementById('sidebarBackdrop').classList.remove('open');
    }
  };

  window.deleteConv = async function (id, e) {
    e.stopPropagation();
    if (!(await uiConfirm(T('chat.deleteChatConfirm')))) return;
    await DB.deleteConv(id);        // görselleri/videoları da cihazdan silinir
    if (currentConvId === id) { currentConvId = null; revokeMediaUrls(); showWelcome(); }
    await refreshSidebar();
  };

  // ── Cihazdaki depo yardımcıları ────────────────
  // Medya (görsel/video) cihazda Blob olarak durur; ekrana nesne URL'siyle basılır.
  let mediaUrls = [];
  function revokeMediaUrls() {
    mediaUrls.forEach(u => { try { URL.revokeObjectURL(u); } catch (e) {} });
    mediaUrls = [];
  }
  async function mediaUrl(mediaId) {
    const m = await DB.getMedia(mediaId);
    if (!m || !m.blob) return null;
    const u = URL.createObjectURL(m.blob);
    mediaUrls.push(u);
    return u;
  }
  function dataUrlToBlob(dataUrl) {
    const m = /^data:([^;,]+);base64,(.*)$/.exec(dataUrl || '');
    if (!m) return null;
    const bin = atob(m[2]);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: m[1] });
  }

  // Sohbeti bul ya da (henüz yoksa) yeni sohbet nesnesi hazırla — kaydetmez
  async function ensureConv(convId, title, projectId) {
    if (convId) {
      const c = await DB.getConv(convId);
      if (c) return c;
    }
    const now = new Date().toISOString();
    return {
      id: DB.uuid(), title: String(title || T('chat.untitled')).slice(0, 60),
      projectId: (projectId && allProjects.some(p => p.id === projectId)) ? projectId : null,
      pinned: false, models: [], tokensUsed: 0, createdAt: now, updatedAt: now, messages: []
    };
  }

  // Bir tur (kullanıcı + asistan) ekle ve cihaza yaz. İkisi aynı ts'yi paylaşır (galeriden
  // silmede tur birlikte kalkar). Kullanıcı hâlâ o sohbetteyse (ya da yeni sohbet ekranındaysa)
  // aktif sohbet bu olur.
  async function appendTurn(conv, userMsg, assistantMsg, model, credits, wasCurrent) {
    const ts = new Date().toISOString();
    conv.messages.push({ role: 'user', content: userMsg.content, ...(userMsg.display != null && userMsg.display !== userMsg.content ? { display: userMsg.display } : {}), ts });
    conv.messages.push({ role: 'assistant', content: assistantMsg, ts, ...(model ? { model } : {}) });
    if (model && !conv.models.includes(model)) conv.models.push(model);
    conv.tokensUsed = (conv.tokensUsed || 0) + (Number(credits) || 0);
    conv.updatedAt = ts;
    await DB.putConv(conv);
    DB.askPersist();
    if (wasCurrent) { currentConvId = conv.id; currentProjectId = null; }
    await refreshSidebar();
    return ts;
  }

  // Modele gidecek geçmiş: sohbetin son mesajları + toplam mesaj sayısı (sunucu kademeli
  // pencereyi toplam sayıya göre kurar). Vercel istek sınırı (4.5 MB) aşılmasın diye kırpılır.
  const HISTORY_TAIL = 40;
  const HISTORY_BUDGET = 2000000;   // karakter (Türkçe harf 2 bayt → en kötü ~4 MB, sınırın altında)
  async function historyFor(convId, extraChars) {
    if (!convId) return { history: [], historyTotal: 0 };
    const conv = await DB.getConv(convId);
    if (!conv || !conv.messages?.length) return { history: [], historyTotal: 0 };
    let tail = conv.messages.slice(-HISTORY_TAIL).map(m => ({
      role: m.role,
      content: (m.role === 'assistant' && /^(img:|vid:|vid-|data:)/.test(m.content || '')) ? '[medya]' : (m.content || ''),
      ...(m.model ? { model: m.model } : {})
    }));
    const budget = Math.max(0, HISTORY_BUDGET - (extraChars || 0));
    let size = tail.reduce((s, m) => s + m.content.length + 40, 0);
    while (tail.length && size > budget) { size -= tail[0].content.length + 40; tail = tail.slice(1); }
    return { history: tail, historyTotal: conv.messages.length };
  }

  // Görsel düzenleme: sohbetteki SON üretilen görsel (yoksa null) → { mediaType, data }
  async function lastImageOf(convId) {
    if (!convId) return null;
    const conv = await DB.getConv(convId);
    if (!conv) return null;
    for (let i = conv.messages.length - 1; i >= 0; i--) {
      const m = conv.messages[i];
      if (m.role !== 'assistant') continue;
      const mm = /^img:local:(.+)$/.exec(m.content || '');
      if (!mm) continue;
      const media = await DB.getMedia(mm[1]);
      if (!media || !media.blob) return null;
      return { mediaType: media.mime || media.blob.type || 'image/jpeg', data: await DB.blobToBase64(media.blob) };
    }
    return null;
  }

  function showWelcome() {
    const wrap = document.getElementById('messagesWrap');
    wrap.innerHTML = `
      <div class="welcome" id="welcome">
        <div class="welcome-icon">✦</div>
        <h2 data-i18n="chat.welcomeTitle">Bugün sana nasıl yardımcı olabilirim?</h2>
        <p data-i18n="chat.welcomeSub">Bir şablon seç ya da kendin yaz.</p>
        <div class="prompt-grid">
          <button class="prompt-card" onclick="usePrompt('cv')"><span class="pc-icon">📝</span><span class="pc-title" data-i18n="chat.pc.cv">CV Yaz</span><span class="pc-desc" data-i18n="chat.pc.cvd">Profesyonel özgeçmiş</span></button>
          <button class="prompt-card" onclick="usePrompt('debug')"><span class="pc-icon">🐛</span><span class="pc-title" data-i18n="chat.pc.debug">Kod Debug</span><span class="pc-desc" data-i18n="chat.pc.debugd">Hata bul ve düzelt</span></button>
          <button class="prompt-card" onclick="usePrompt('youtube')"><span class="pc-icon">🎬</span><span class="pc-title" data-i18n="chat.pc.youtube">YouTube Script</span><span class="pc-desc" data-i18n="chat.pc.youtubed">Video senaryosu yaz</span></button>
          <button class="prompt-card" onclick="usePrompt('stocks')"><span class="pc-icon">📈</span><span class="pc-title" data-i18n="chat.pc.stocks">Borsa Analizi</span><span class="pc-desc" data-i18n="chat.pc.stocksd">Hisse / kripto analiz</span></button>
          <button class="prompt-card" onclick="usePrompt('summary')"><span class="pc-icon">✂️</span><span class="pc-title" data-i18n="chat.pc.summary">Özet Çıkar</span><span class="pc-desc" data-i18n="chat.pc.summaryd">Metni özetle</span></button>
          <button class="prompt-card" onclick="usePrompt('translate')"><span class="pc-icon">🌐</span><span class="pc-title" data-i18n="chat.pc.translate">Çevir</span><span class="pc-desc" data-i18n="chat.pc.translated">Dil çevirisi yap</span></button>
        </div>
      </div>`;
    if (window.i18n) window.i18n.apply(wrap);
  }

  // ── Send (STREAMING) ──────────────────────────
  window.sendMessage = async function () {
    if (waiting) return;
    const input = document.getElementById('msgInput');
    const msg = input.value.trim();
    if (!msg) return;
    if (currentBalance() <= 0) { showNoBalanceModal(); return; }
    if (currentModel === 'image') return sendImage(msg);

    // Büyük mesaj koruması: eklenen dosyalar + metin çok büyükse, tek mesajda
    // bakiyeyi bitirmeden önce kullanıcıyı uyar ve onay iste (dosya dökümü kazası).
    const estChars = msg.length + pendingAttachments.reduce((s, a) => s + (a.kind === 'text' ? (a.text?.length || 0) : 0), 0);
    const estTokens = Math.ceil(estChars / 4);
    if (estTokens > BIG_MSG_TOKENS) {
      const choice = await confirmBigMessage();
      if (choice === 'cancel') return;
      if (choice === 'haiku') {                 // en ucuz modele geç ve öyle gönder
        currentModel = 'haiku';
        document.querySelectorAll('.model-btn').forEach(b => b.classList.toggle('active', b.dataset.m === 'haiku'));
        updateMtActive();
        refreshBalanceDisplay();
      }
    }

    // Stop voice recognition if active
    if (recognizing && recognition) { try { recognition.stop(); } catch {} }

    input.value = '';
    input.style.height = 'auto';
    waiting = true;
    document.getElementById('sendBtn').classList.add('hidden');
    document.getElementById('stopBtn').classList.remove('hidden');

    // Build display message for the user bubble
    let displayMsg = msg;
    if (pendingAttachments.length) {
      const files = pendingAttachments.map(a => {
        if (a.kind === 'image') return `🖼️ ${a.filename}`;
        return `📄 ${a.filename}`;
      }).join(' · ');
      displayMsg = `${files}\n\n${msg}`;
    }
    appendBubble('user', displayMsg);

    // Create empty AI bubble for streaming
    const aiRow = appendBubble('ai', '');
    const aiBubble = aiRow.querySelector('.bubble');
    aiBubble.innerHTML = '<div class="typing-dot"><span></span><span></span><span></span></div>';

    // Build payload (strip tempId from attachments)
    const attachments = pendingAttachments.map(({ tempId, ...rest }) => rest);
    clearAllAttachments();

    // Cihaza yazılacak kullanıcı mesajı: modele geçmiş olarak giden metin (ek dosyaların
    // metni dahil — sunucudaki biçimle aynı) + balonda görünen kısa hâli.
    const textAtt = attachments.filter(a => a.kind === 'text');
    const imgAtt = attachments.filter(a => a.kind === 'image');
    let userContent = textAtt.length
      ? textAtt.map(a => `[Ek dosya: ${a.filename}]\n---\n${a.text}\n---`).join('\n\n') + `\n\n${msg}`
      : msg;
    if (imgAtt.length) userContent += `\n[${imgAtt.length} resim eklendi: ${imgAtt.map(a => a.filename || 'resim').join(', ')}]`;
    const sendConvId = currentConvId;
    const sendProjectId = currentConvId ? null : currentProjectId;
    const sendModel = currentModel;
    const title = msg || textAtt[0]?.filename || imgAtt[0]?.filename || T('chat.untitled');
    let saved = false;
    const saveTurn = async (text, credits, model) => {
      if (saved || !text) return;
      saved = true;
      try {
        const conv = await ensureConv(sendConvId, title, sendProjectId);
        await appendTurn(conv, { content: userContent, display: displayMsg }, text, model, credits, currentConvId === sendConvId);
      } catch (e) { toast(T('chat.saveFailed'), 'error', 8000); }
    };

    let fullText = '';

    currentAbort = new AbortController();
    try {
      const extra = attachments.reduce((s, a) => s + (a.text ? a.text.length : 0) + (a.data ? a.data.length : 0), msg.length);
      const { history, historyTotal } = await historyFor(sendConvId, extra);
      const res = await fetch('/api/chat', {
        method: 'POST',
        signal: currentAbort.signal,
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`
        },
        body: JSON.stringify({
          message: msg,
          model: sendModel,
          attachments,
          history,
          historyTotal
        })
      });

      if (res.status === 401) { sessionExpired(); return; }
      if (!res.ok) {
        // Non-streaming error response
        const errData = await res.json().catch(() => ({}));
        if (res.status === 403 && errData.code === 'NO_BALANCE') {
          aiBubble.closest('.msg-row')?.remove();
          showNoBalanceModal();
          user.tokenBalance = 0; refreshBalanceDisplay();
        } else if (res.status === 403 && errData.code === 'NO_FABLE_ACCESS') {
          aiBubble.closest('.msg-row')?.remove();
          showFableAccessModal();
        } else {
          aiBubble.innerHTML = `<em style="color:#f87171">Hata: ${esc(errData.error || 'Bilinmeyen hata')}</em>`;
          if (res.status === 403) { user.tokenBalance = 0; refreshBalanceDisplay(); }
        }
        return;
      }

      // Stream parsing
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let started = false;

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          try {
            const event = JSON.parse(line.slice(6));
            if (event.type === 'chunk') {
              if (!started) {
                aiBubble.innerHTML = '';
                started = true;
              }
              fullText += event.text;
              aiBubble.innerHTML = renderStreamingMarkdown(fullText);
              document.getElementById('messagesWrap').scrollTop = 999999;
            } else if (event.type === 'done') {
              // Final render + copy buttons + download bar
              aiBubble.innerHTML = renderMarkdown(fullText);
              addCopyButtons(aiBubble);
              addMessageActions(aiRow, fullText, event.model || sendModel);
              if (typeof event.tokenBalance === 'number') user.tokenBalance = event.tokenBalance;
              refreshBalanceDisplay();
              await saveTurn(fullText, event.credits, event.model || sendModel);
            } else if (event.type === 'error') {
              aiBubble.innerHTML = `<em style="color:#f87171">Hata: ${esc(event.error)}</em>`;
              // Boş yanıt sağlayıcıda gerçekten işlendiyse ücretlendirilir → bakiyeyi tazele
              if (typeof event.tokenBalance === 'number') {
                user.tokenBalance = event.tokenBalance;
                refreshBalanceDisplay();
              }
            }
          } catch { /* ignore parse errors */ }
        }
      }
    } catch (err) {
      if (err.name === 'AbortError') {
        // User pressed stop — keep whatever was streamed, append note
        if (fullText) {
          aiBubble.innerHTML = renderMarkdown(fullText) +
            `<div class="aborted-note">${esc(T('chat.aborted'))}</div>`;
          addCopyButtons(aiBubble);
          addMessageActions(aiRow, fullText, sendModel);
          await saveTurn(fullText, 0, sendModel);   // yarım cevap da ücretlendi → cihazda kalsın
        } else {
          aiBubble.innerHTML = `<em style="color:#f59e0b">${esc(T('chat.stopped'))}</em>`;
        }
      } else {
        aiBubble.innerHTML = `<em style="color:#f87171">${esc(T('chat.connError'))}</em>`;
        if (fullText) await saveTurn(fullText, 0, sendModel);   // bağlantı koptu ama gelen kısım kalsın
      }
    } finally {
      waiting = false;
      currentAbort = null;
      document.getElementById('stopBtn').classList.add('hidden');
      document.getElementById('sendBtn').classList.remove('hidden');
      if (currentBalance() > 0) {
        document.getElementById('sendBtn').disabled = false;
        document.getElementById('msgInput').focus();
      }
    }
  };

  window.stopMessage = function () {
    if (currentAbort) currentAbort.abort();
  };

  // ── Image generation (Nano Banana) ────────────
  function renderImageBubble(bubble, dataUrl) {
    // Cihazdaki görsel: `img:local:<medyaId>` → Blob'u depodan okuyup nesne URL'siyle bas
    if (typeof dataUrl === 'string' && dataUrl.startsWith('img:local:')) {
      bubble.innerHTML = '<div class="img-loading"><span>🎨</span></div>';
      mediaUrl(dataUrl.slice(10)).then(u => {
        if (u) renderImageBubble(bubble, u);
        else bubble.innerHTML = `<em class="video-expired">${esc(T('chat.mediaMissing'))}</em>`;
      });
      return;
    }
    // Vitrin (sunucu) görselleri `img:<url>` olarak gelir; use the bare URL as src.
    if (typeof dataUrl === 'string' && dataUrl.startsWith('img:')) dataUrl = dataUrl.slice(4);
    bubble.innerHTML = '';
    const img = document.createElement('img');
    img.src = dataUrl; img.className = 'gen-image'; img.loading = 'lazy';
    img.alt = 'AI görsel';
    // Görsel cihazdan sonradan yüklenip yükseklik kazanınca, kullanıcı alttaysa altta kalsın
    img.onload = () => {
      const w = document.getElementById('messagesWrap');
      if (w && bubble.isConnected && w.scrollHeight - w.scrollTop - w.clientHeight < img.clientHeight + 200) w.scrollTop = w.scrollHeight;
    };
    bubble.appendChild(img);
    const bar = document.createElement('div');
    bar.className = 'img-actions';
    // Model badge — same record shown under text answers (which model produced it)
    const badge = document.createElement('span');
    badge.className = 'model-badge image';
    badge.innerHTML = (PROVIDER_LOGO.image || '') + esc(MODEL_LABELS.image);
    bar.appendChild(badge);
    const dl = document.createElement('a');
    // Yeni görseller JPEG (sunucu sıkıştırır); eski/vitrin görselleri PNG olabilir
    dl.href = dataUrl; dl.download = 'gorsel-' + Date.now() + (dataUrl.startsWith('data:image/png') ? '.png' : '.jpg');
    dl.className = 'img-dl'; dl.textContent = '⬇ ' + T('chat.imgDownload');
    // Blob CDN URLs are cross-origin; the download attr is ignored. Fetch → object URL forces a real download.
    if (!dataUrl.startsWith('data:') && !dataUrl.startsWith('blob:')) {
      dl.onclick = async (e) => {
        e.preventDefault();
        try {
          const blob = await (await fetch(dataUrl)).blob();
          const u = URL.createObjectURL(blob);
          const a = document.createElement('a'); a.href = u; a.download = 'gorsel-' + Date.now() + '.png';
          document.body.appendChild(a); a.click(); a.remove();
          setTimeout(() => URL.revokeObjectURL(u), 4000);
        } catch { window.open(dataUrl, '_blank'); }
      };
    }
    bar.appendChild(dl);
    bubble.appendChild(bar);
    document.getElementById('messagesWrap').scrollTop = 999999;
  }

  async function sendImage(msg) {
    if (waiting) return;
    const input = document.getElementById('msgInput');
    // If an image is attached, this is an EDIT; otherwise text→image generation
    const inImg = pendingAttachments.find(a => a.kind === 'image') || null;
    input.value = ''; input.style.height = 'auto';
    waiting = true;
    document.getElementById('sendBtn').classList.add('hidden');
    document.getElementById('stopBtn').classList.add('hidden');

    const display = inImg ? `🖼️ ${inImg.filename}\n\n${msg}` : msg;
    appendBubble('user', display);
    clearAllAttachments();
    const aiRow = appendBubble('ai', '');
    const aiBubble = aiRow.querySelector('.bubble');
    aiBubble.innerHTML = `<div class="img-loading"><span>🎨 ${esc(T('chat.imgLoading'))}</span><div class="typing-dot"><span></span><span></span><span></span></div></div>`;
    const sendConvId = currentConvId;
    const sendProjectId = currentConvId ? null : currentProjectId;

    try {
      // Düzenleme tabanı: eklenen fotoğraf, yoksa bu sohbette son üretilen görsel (cihazdan)
      const base = inImg ? { mediaType: inImg.mediaType, data: inImg.data } : await lastImageOf(sendConvId);
      const res = await fetch('/api/chat/image', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
        body: JSON.stringify({ message: msg, inputImage: base })
      });
      if (res.status === 401) { sessionExpired(); return; }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (res.status === 403 && data.code === 'NO_BALANCE') {
          aiRow.remove(); showNoBalanceModal(); user.tokenBalance = 0; refreshBalanceDisplay();
        } else {
          aiBubble.innerHTML = `<em style="color:#f87171">${esc(data.error || 'Görsel üretilemedi')}</em>`;
        }
        return;
      }
      if (typeof data.tokenBalance === 'number') user.tokenBalance = data.tokenBalance;
      refreshBalanceDisplay();
      // Görsel yalnız cihaza kaydedilir (sunucuda kopyası yok)
      const blob = dataUrlToBlob(data.image);
      if (!blob) { renderImageBubble(aiBubble, data.image); return; }
      try {
        const conv = await ensureConv(sendConvId, msg.slice(0, 60) || T('chat.imageChat'), sendProjectId);
        const mediaId = DB.uuid();
        await DB.putMedia({ id: mediaId, convId: conv.id, kind: 'image', mime: blob.type, blob, ts: new Date().toISOString(), title: msg.slice(0, 120) });
        await appendTurn(conv, { content: msg, display }, 'img:local:' + mediaId, 'image', data.cost, currentConvId === sendConvId);
      } catch (e) { toast(T('chat.saveFailed'), 'error', 8000); }
      renderImageBubble(aiBubble, data.image);
    } catch (err) {
      aiBubble.innerHTML = `<em style="color:#f87171">${esc(T('chat.connError'))}</em>`;
    } finally {
      waiting = false;
      document.getElementById('sendBtn').classList.remove('hidden');
      if (currentBalance() > 0) { document.getElementById('sendBtn').disabled = false; document.getElementById('msgInput').focus(); }
    }
  }


  // ── Video ─────────────────────────────────────
  // Video üretimi 23.10.2026'da kaldırıldı. Eski sohbetlerden cihaza aktarılmış videolar
  // (vid:local:<id>) hâlâ oynatılır ve indirilebilir.
  function renderVideoBubble(bubble, content, meta) {
    bubble.innerHTML = '';
    if (!content || content === 'vid-expired' || content.startsWith('vid-pending:')) {
      const em = document.createElement('em');
      em.className = 'video-expired'; em.textContent = T('chat.videoExpiredMsg');
      bubble.appendChild(em);
      return;
    }
    // Cihazdaki video: `vid:local:<medyaId>` → Blob'tan nesne URL'si; süre sınırı yok
    if (content.startsWith('vid:local:')) {
      mediaUrl(content.slice(10)).then(u => {
        if (u) renderVideoBubble(bubble, u, { local: true });
        else { const em = document.createElement('em'); em.className = 'video-expired'; em.textContent = T('chat.mediaMissing'); bubble.appendChild(em); }
      });
      return;
    }
    const src = content.startsWith('vid:') ? content.slice(4) : content;
    const isLocal = src.startsWith('blob:');
    const v = document.createElement('video');
    v.src = src; v.controls = true; v.playsInline = true; v.preload = 'metadata'; v.className = 'gen-video';
    v.onloadedmetadata = () => { if (v.videoHeight > v.videoWidth) v.classList.add('portrait'); };
    bubble.appendChild(v);
    const bar = document.createElement('div');
    bar.className = 'img-actions';
    const badge = document.createElement('span');
    badge.className = 'model-badge video';
    badge.innerHTML = PROVIDER_LOGO.video + esc(MODEL_LABELS.video);
    bar.appendChild(badge);
    const dl = document.createElement('a');
    dl.href = src; dl.className = 'img-dl'; dl.textContent = '⬇ ' + T('chat.videoDownload');
    if (isLocal) {
      dl.download = 'video-' + Date.now() + '.mp4';   // aynı kökten nesne URL'si → doğrudan iner
    } else {
      // Blob CDN adresi başka kökten → download özniteliği yok sayılır; fetch → nesne URL'si
      dl.onclick = async (e) => {
        e.preventDefault();
        try {
          const blob = await (await fetch(src)).blob();
          const u = URL.createObjectURL(blob);
          const a = document.createElement('a'); a.href = u; a.download = 'video-' + Date.now() + '.mp4';
          document.body.appendChild(a); a.click(); a.remove();
          setTimeout(() => URL.revokeObjectURL(u), 4000);
        } catch { window.open(src, '_blank'); }
      };
    }
    bar.appendChild(dl);
    bubble.appendChild(bar);
    document.getElementById('messagesWrap').scrollTop = 999999;
  }

  // Eski sohbet aktarımında görsel/video dosyasını indir (birkaç deneme)
  async function fetchBlobRetry(url, tries = 3) {
    for (let i = 0; i < tries; i++) {
      try { const r = await fetch(url); if (r.ok) return await r.blob(); } catch (e) {}
      await new Promise(r => setTimeout(r, 2000));
    }
    return null;
  }

  // ── New chat ──────────────────────────────────
  window.newChat = function () {
    currentConvId = null;
    currentProjectId = null;
    revokeMediaUrls();
    clearAllAttachments();
    showWelcome();
    document.querySelectorAll('.conv-item').forEach(el => el.classList.remove('active'));
    document.getElementById('msgInput').focus();
  };

  // ── Yedekle / Yükle ───────────────────────────
  // Sohbetler yalnız bu cihazda durduğu için başka cihaza taşımanın tek yolu yedek dosyası.
  window.openBackup = function () {
    let ov = document.getElementById('backupModal');
    if (!ov) {
      ov = document.createElement('div'); ov.id = 'backupModal'; ov.className = 'access-overlay';
      ov.onclick = () => ov.classList.remove('show');
      document.body.appendChild(ov);
    }
    ov.innerHTML = `<div class="move-modal backup-modal" onclick="event.stopPropagation()">
      <h3>💾 ${esc(T('bk.title'))}</h3>
      <p class="bk-text">${esc(T('bk.info'))}</p>
      <p class="bk-text bk-warn">${esc(T('bk.warn'))}</p>
      <button class="move-opt" id="bkExport">⬇ ${esc(T('bk.export'))}</button>
      <button class="move-opt" id="bkImport">⬆ ${esc(T('bk.import'))}</button>
      <button class="move-opt remove" id="bkClear">🗑 ${esc(T('bk.clear'))}</button>
      <input type="file" id="bkFile" accept=".json,application/json" hidden>
      <button class="persona-close" id="bkClose">${esc(T('chat.close'))}</button>
    </div>`;
    const close = () => ov.classList.remove('show');
    ov.querySelector('#bkClose').onclick = close;
    const busy = (btn, on) => { btn.disabled = on; if (on) { btn.dataset.t = btn.textContent; btn.textContent = T('bk.working'); } else if (btn.dataset.t) btn.textContent = btn.dataset.t; };

    const exp = ov.querySelector('#bkExport');
    exp.onclick = async () => {
      busy(exp, true);
      try {
        const r = await DB.exportAll();
        if (!r.convs) { toast(T('bk.empty'), 'warning'); return; }
        const u = URL.createObjectURL(r.blob);
        const a = document.createElement('a');
        a.href = u; a.download = 'chatbot-sohbet-yedegi-' + new Date().toISOString().slice(0, 10) + '.json';
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(u), 10000);
        toast(T('bk.exported').replace('{n}', r.convs), 'success');
      } catch (e) { toast(T('chat.saveFailed'), 'error'); }
      finally { busy(exp, false); }
    };

    const file = ov.querySelector('#bkFile');
    const imp = ov.querySelector('#bkImport');
    imp.onclick = () => file.click();
    file.onchange = async () => {
      const f = file.files && file.files[0];
      file.value = '';
      if (!f) return;
      busy(imp, true);
      try {
        const r = await DB.importAll(f);
        await refreshSidebar();
        toast(r.convs ? T('bk.imported').replace('{n}', r.convs) : T('bk.importedNone'), r.convs ? 'success' : 'info');
        if (r.convs) close();
      } catch (e) {
        toast(e && e.message === 'bad-file' ? T('bk.badFile') : T('chat.saveFailed'), 'error');
      } finally { busy(imp, false); }
    };

    ov.querySelector('#bkClear').onclick = async () => {
      close();
      if (!(await uiConfirm(T('bk.clearConfirm')))) return;
      await DB.clearAll();
      newChat();
      await refreshSidebar();
      toast(T('bk.cleared'), 'success');
    };
    ov.classList.add('show');
  };

  window.toggleSidebar = () => {
    document.getElementById('sidebar').classList.toggle('open');
    document.getElementById('sidebarBackdrop').classList.toggle('open');
  };

  window.logout = () => { localStorage.clear(); window.location.href = '/chat'; };
  window.handleKey = e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMessage(); } };
  window.autoResize = el => { el.style.height = 'auto'; el.style.height = Math.min(el.scrollHeight, 180) + 'px'; };

  // ── DOM helpers ───────────────────────────────
  function getOrCreateInner() {
    let inner = document.getElementById('messagesInner');
    if (!inner) {
      const wrap = document.getElementById('messagesWrap');
      document.getElementById('welcome')?.remove();
      inner = document.createElement('div');
      inner.className = 'messages-inner'; inner.id = 'messagesInner';
      wrap.appendChild(inner);
    }
    return inner;
  }

  function appendBubble(role, content, model, meta) {
    const inner = getOrCreateInner();
    const row = document.createElement('div');
    row.className = `msg-row ${role}`;
    const bubble = document.createElement('div');
    bubble.className = 'bubble';
    const isImage = role === 'ai' && typeof content === 'string' && (content.startsWith('data:image') || content.startsWith('img:'));
    const isVideo = role === 'ai' && typeof content === 'string' && (content.startsWith('vid:') || content.startsWith('vid-'));
    if (role === 'ai') {
      if (isVideo) {
        renderVideoBubble(bubble, content, meta || {});
      } else if (isImage) {
        renderImageBubble(bubble, content);
      } else {
        bubble.innerHTML = renderMarkdown(content);
        addCopyButtons(bubble);
      }
    } else {
      bubble.textContent = content;
    }
    row.appendChild(bubble);
    if (role === 'ai' && content && !isImage && !isVideo) addMessageActions(row, content, model);
    inner.appendChild(row);
    document.getElementById('messagesWrap').scrollTop = 999999;
    return row;
  }

  // Download / preview bar under each completed AI answer
  function addMessageActions(row, rawText, model) {
    if (!rawText || row.querySelector('.msg-actions')) return;
    const bar = document.createElement('div');
    bar.className = 'msg-actions';

    // Model badge — record of which model produced this answer
    if (model && MODEL_LABELS[model]) {
      const prov = MODEL_PROVIDER[model] || 'claude';
      const badge = document.createElement('span');
      badge.className = `model-badge ${prov}`;
      badge.innerHTML = (PROVIDER_LOGO[prov] || '') + esc(MODEL_LABELS[model]);
      bar.appendChild(badge);
    }

    // Save dropdown — one button, choose the format (PDF / Word / Excel / PowerPoint / Text)
    const saveWrap = document.createElement('div');
    saveWrap.className = 'save-wrap';
    const saveBtn = document.createElement('button');
    saveBtn.className = 'msg-action-btn';
    saveBtn.innerHTML = '💾 ' + esc(T('chat.save')) + ' ▾';
    const menu = document.createElement('div');
    menu.className = 'save-menu hidden';
    menu.innerHTML =
      '<button data-f="pdf">📄 PDF</button>' +
      '<button data-f="word">📝 Word</button>' +
      '<button data-f="excel">📊 Excel</button>' +
      '<button data-f="ppt">📽️ PowerPoint</button>' +
      `<button data-f="text">📃 ${esc(T('chat.saveText'))}</button>`;
    saveBtn.onclick = (e) => {
      e.stopPropagation();
      document.querySelectorAll('.save-menu').forEach(m => { if (m !== menu) m.classList.add('hidden'); });
      menu.classList.toggle('hidden');
    };
    menu.querySelectorAll('button').forEach(b => {
      b.onclick = (e) => {
        e.stopPropagation();
        menu.classList.add('hidden');
        const f = b.dataset.f;
        if (f === 'pdf') exportPDF(rawText);
        else if (f === 'word') exportWord(rawText);
        else if (f === 'excel') exportExcel(rawText);
        else if (f === 'ppt') exportPPT(rawText);
        else { const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19); downloadBlob(rawText, `chatbot-${ts}.md`); }
      };
    });
    saveWrap.appendChild(saveBtn);
    saveWrap.appendChild(menu);
    bar.appendChild(saveWrap);

    // Read-aloud (TTS) — browser speech, no token cost
    if ('speechSynthesis' in window) {
      const ttsBtn = document.createElement('button');
      ttsBtn.className = 'msg-action-btn';
      ttsBtn.innerHTML = '🔊';
      ttsBtn.title = T('chat.speak');
      ttsBtn.onclick = () => speakText(rawText, ttsBtn);
      bar.appendChild(ttsBtn);
    }

    // Show "Önizle" only if the answer contains an HTML code block
    if (/```html/i.test(rawText)) {
      const htmlBtn = document.createElement('button');
      htmlBtn.className = 'msg-action-btn';
      htmlBtn.innerHTML = T('chat.actPreview');
      htmlBtn.title = 'HTML';
      htmlBtn.onclick = () => previewHTML(rawText);
      bar.appendChild(htmlBtn);
    }

    row.appendChild(bar);
  }

  // ── Read aloud (TTS) ──────────────────────────
  let ttsBtnRef = null;
  function resetTts() {
    if (ttsBtnRef) { ttsBtnRef.innerHTML = '🔊'; ttsBtnRef.title = T('chat.speak'); }
    ttsBtnRef = null;
  }
  function stripMd(t) {
    return t
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\[(.*?)\]\(.*?\)/g, '$1')
      .replace(/[*_#>]/g, '');
  }
  function speakText(rawText, btn) {
    const synth = window.speechSynthesis;
    if (!synth) return;
    if (ttsBtnRef === btn) { synth.cancel(); resetTts(); return; } // toggle off
    synth.cancel();
    resetTts();
    const u = new SpeechSynthesisUtterance(stripMd(rawText).slice(0, 5000));
    u.lang = (window.i18n && window.i18n.lang === 'en') ? 'en-US' : 'tr-TR';
    u.onend = () => { if (ttsBtnRef === btn) resetTts(); };
    u.onerror = () => { if (ttsBtnRef === btn) resetTts(); };
    ttsBtnRef = btn;
    btn.innerHTML = '⏹️';
    btn.title = T('chat.stopSpeak');
    synth.speak(u);
  }

  // Open a print-ready window → user saves as PDF (native, Turkish-safe)
  function exportPDF(rawText) {
    const html = renderMarkdown(rawText);
    const w = window.open('', '_blank');
    if (!w) { toast('Açılır pencere engellendi. İzin verin.', 'warning'); return; }
    w.document.write(`<!DOCTYPE html><html lang="tr"><head><meta charset="utf-8">
      <title>Chatbot</title>
      <link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/KaTeX/0.16.11/katex.min.css">
      <style>
        body{font-family:-apple-system,Segoe UI,Roboto,sans-serif;max-width:760px;margin:40px auto;padding:0 24px;line-height:1.7;color:#1a1a1a}
        pre{background:#f5f5f5;border:1px solid #e0e0e0;padding:14px;border-radius:8px;overflow-x:auto;font-size:13px}
        code{background:#eee;padding:2px 5px;border-radius:4px;font-family:'Fira Code',Consolas,monospace;font-size:13px}
        pre code{background:none;padding:0}
        h1,h2,h3{margin-top:1.3em;line-height:1.3}
        strong{font-weight:600}
        @media print{body{margin:0;max-width:100%}}
      </style></head><body>${html}
      <script>window.onload=function(){setTimeout(function(){window.print();},300);};<\/script>
      </body></html>`);
    w.document.close();
  }

  // Render the first HTML code block in a new tab. Yapay zekanın yazdığı HTML, kökeni olmayan
  // (sandbox, allow-same-origin YOK) bir çerçevede çalışır: içindeki script oturum anahtarına
  // ya da sitenin verisine erişemez (12.10.2026; önceden sitemizle aynı kökende açılıyordu).
  function previewHTML(rawText) {
    const m = rawText.match(/```html\n?([\s\S]*?)```/i);
    if (!m) { toast('Bu cevapta HTML kodu bulunamadı.', 'warning'); return; }
    const w = window.open('', '_blank');
    if (!w) { toast('Açılır pencere engellendi. İzin verin.', 'warning'); return; }
    const d = w.document;
    d.open();
    d.write('<!DOCTYPE html><html><head><meta charset="utf-8"><title>HTML önizleme</title><style>html,body{margin:0;height:100%;background:#fff}iframe{border:0;width:100%;height:100%;display:block}</style></head><body></body></html>');
    d.close();
    const f = d.createElement('iframe');
    f.setAttribute('sandbox', 'allow-scripts allow-forms allow-modals allow-popups');
    f.srcdoc = m[1];
    d.body.appendChild(f);
  }

  // ── Word / Excel export (client-side, no API/cost) ──
  function escHtml(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  function inlineMd(s) {
    return escHtml(s)
      .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
      .replace(/`([^`]+)`/g, '<code style="background:#eee;padding:1px 4px">$1</code>');
  }
  // Markdown → Word-friendly HTML (headings, bold, lists, code, tables)
  function mdToHtml(raw) {
    const blocks = raw.split(/(```[\w]*\n?[\s\S]*?```)/g);
    let out = '';
    blocks.forEach((blk, i) => {
      if (i % 2 === 1) {
        const m = blk.match(/^```(\w*)\n?([\s\S]*?)```$/);
        out += `<pre style="background:#f5f5f5;border:1px solid #ddd;padding:10px;font-family:Consolas,monospace;font-size:10pt;white-space:pre-wrap">${escHtml((m ? m[2] : blk).replace(/\n$/, ''))}</pre>`;
        return;
      }
      let listOpen = false, tableRows = null;
      const closeList = () => { if (listOpen) { out += '</ul>'; listOpen = false; } };
      const closeTable = () => { if (tableRows) { out += '<table border="1" cellpadding="5" style="border-collapse:collapse">' + tableRows.join('') + '</table>'; tableRows = null; } };
      blk.split('\n').forEach(r => {
        const line = r.trim();
        const isRow = /^\|.*\|$/.test(line), isSep = /^\|[\s:|-]+\|$/.test(line);
        if (isRow) {
          if (isSep) return;
          closeList();
          if (!tableRows) tableRows = [];
          tableRows.push('<tr>' + line.slice(1, -1).split('|').map(c => `<td>${inlineMd(c.trim())}</td>`).join('') + '</tr>');
          return;
        }
        closeTable();
        if (!line) { closeList(); return; }
        const h = line.match(/^(#{1,4})\s+(.*)$/);
        if (h) { closeList(); out += `<h${h[1].length}>${inlineMd(h[2])}</h${h[1].length}>`; return; }
        const li = line.match(/^[-*]\s+(.*)$/) || line.match(/^\d+\.\s+(.*)$/);
        if (li) { if (!listOpen) { out += '<ul>'; listOpen = true; } out += `<li>${inlineMd(li[1])}</li>`; return; }
        closeList();
        out += `<p>${inlineMd(line)}</p>`;
      });
      closeList(); closeTable();
    });
    return out;
  }
  // Extract markdown tables → HTML tables (for Excel); '' if none
  function mdTablesToHtml(raw) {
    let html = '', rows = [];
    const flush = () => { if (rows.length) { html += '<table>' + rows.join('') + '</table>'; rows = []; } };
    raw.split('\n').forEach(r => {
      const line = r.trim();
      const isRow = /^\|.*\|$/.test(line), isSep = /^\|[\s:|-]+\|$/.test(line);
      if (isRow && !isSep) rows.push('<tr>' + line.slice(1, -1).split('|').map(c => `<td>${escHtml(c.trim())}</td>`).join('') + '</tr>');
      else flush();
    });
    flush();
    return html;
  }
  function saveBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a'); a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  function stamp() { return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19); }
  function exportWord(rawText) {
    const html = `<!DOCTYPE html><html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word" xmlns="http://www.w3.org/TR/REC-html40"><head><meta charset="utf-8"><title>Chatbot</title></head><body style="font-family:Calibri,Arial,sans-serif;font-size:11pt;line-height:1.5">${mdToHtml(rawText)}</body></html>`;
    saveBlob(new Blob(['﻿' + html], { type: 'application/msword' }), `chatbot-${stamp()}.doc`);
  }
  function exportExcel(rawText) {
    const tbl = mdTablesToHtml(rawText) ||
      ('<table>' + rawText.split('\n').map(l => `<tr><td>${escHtml(l)}</td></tr>`).join('') + '</table>');
    const html = `<html xmlns:x="urn:schemas-microsoft-com:office:excel"><head><meta charset="utf-8"></head><body>${tbl}</body></html>`;
    saveBlob(new Blob(['﻿' + html], { type: 'application/vnd.ms-excel' }), `chatbot-${stamp()}.xls`);
  }

  // ── PowerPoint export (pptxgenjs; ilk kullanımda yüklenir, JSZip sayfada zaten var) ──
  // Başlıklar slayta, maddeler/paragraflar slayt metnine, tablolar gerçek PowerPoint
  // tablosuna, kod blokları ayrı slayta dönüşür. Uzun içerik "(devam)" slaytlarına bölünür.
  const PPTX_SRC = 'https://cdn.jsdelivr.net/npm/pptxgenjs@3.12.0/dist/pptxgen.min.js';
  const PPTX_SRI = 'sha384-MKtHyQQnXtUFOKSavqQmtt5Qvk6cGeMJekOw28rk1RHMaEeFU5t0sG2KxvlG4Zue';
  let pptxReady = null;
  function loadPptx() {
    if (window.PptxGenJS) return Promise.resolve(window.PptxGenJS);
    if (!pptxReady) pptxReady = new Promise((res, rej) => {
      const s = document.createElement('script');
      s.src = PPTX_SRC; s.integrity = PPTX_SRI; s.crossOrigin = 'anonymous';
      s.onload = () => window.PptxGenJS ? res(window.PptxGenJS) : rej(new Error('kütüphane yüklenemedi'));
      s.onerror = () => { pptxReady = null; s.remove(); rej(new Error('kütüphane yüklenemedi')); };
      document.head.appendChild(s);
    });
    return pptxReady;
  }

  const pptPlain = s => String(s)
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/\*\*(.+?)\*\*|__(.+?)__/g, '$1$2')
    .replace(/`([^`]+)`/g, '$1').replace(/(^|\s)[*_]([^*_\n]+)[*_](?=\s|$|[.,;:!?)])/g, '$1$2').trim();

  // Markdown → bloklar: h (başlık), p, li, table, code
  function pptBlocks(raw) {
    const out = [];
    raw.replace(/\r/g, '').split(/(```[\w-]*\n?[\s\S]*?```)/g).forEach((blk, i) => {
      if (i % 2 === 1) {
        const m = blk.match(/^```[\w-]*\n?([\s\S]*?)```$/);
        out.push({ t: 'code', text: (m ? m[1] : blk).replace(/\n+$/, '') });
        return;
      }
      let table = null;
      const flush = () => { if (table) { out.push({ t: 'table', rows: table }); table = null; } };
      for (const r of blk.split('\n')) {
        const line = r.trim();
        if (/^\|.*\|$/.test(line)) {
          if (!/^\|[\s:|-]+\|$/.test(line)) (table = table || []).push(line.slice(1, -1).split('|').map(c => pptPlain(c)));
          continue;
        }
        flush();
        if (!line || /^([-*_])\1{2,}$/.test(line)) continue;
        const h = line.match(/^(#{1,6})\s+(.*?)\s*#*$/);
        if (h) { out.push({ t: 'h', level: h[1].length, text: pptPlain(h[2]) }); continue; }
        const li = r.match(/^(\s*)([-*+•]|\d+[.)])\s+(.*)$/);
        if (li) {
          const indent = Math.min(2, Math.ceil(li[1].replace(/\t/g, '    ').length / 4));
          out.push({ t: 'li', text: li[3], num: /\d/.test(li[2]) ? li[2].replace(/[.)]/, '') : null, indent });
          continue;
        }
        const text = line.replace(/^>\s?/, '');
        // Çok uzun paragraf slayta sığmaz: cümle sınırından ~400 karakterlik parçalara bölünür
        if (text.length > 500) {
          let cur = '';
          for (const sen of text.match(/[^.!?…]+[.!?…]*\s*/g) || [text]) {
            if (cur && cur.length + sen.length > 400) { out.push({ t: 'p', text: cur.trim() }); cur = ''; }
            cur += sen;
          }
          if (cur.trim()) out.push({ t: 'p', text: cur.trim() });
        } else out.push({ t: 'p', text });
      }
      flush();
    });
    return out;
  }

  // Satır içi biçim → pptxgenjs metin parçaları (kalın, kod). Paragraf özellikleri (madde
  // işareti, girinti, boşluk) yalnız ilk parçaya konur: pptxgenjs madde işaretli her parçayı
  // yeni paragraf sayar, "**Ayasofya** ve **Sultanahmet**" üç ayrı maddeye bölünürdü.
  function pptRuns(text, base, para) {
    const s = text.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
    const runs = [], re = /\*\*(.+?)\*\*|__(.+?)__|`([^`]+)`/g;
    const push = (t, o) => {
      t = t.replace(/(^|\s)[*_]([^*_\n]+)[*_](?=\s|$|[.,;:!?)])/g, '$1$2');
      if (t) runs.push({ text: t, options: Object.assign({}, runs.length ? {} : para, base, o) });
    };
    let last = 0, m;
    while ((m = re.exec(s))) {
      push(s.slice(last, m.index), {});
      if (m[3] != null) push(m[3], { fontFace: 'Consolas' }); else push(m[1] ?? m[2], { bold: true });
      last = re.lastIndex;
    }
    push(s.slice(last), {});
    if (!runs.length) runs.push({ text: ' ', options: Object.assign({}, para, base) });
    runs[runs.length - 1].options.breakLine = true;
    return runs;
  }

  async function exportPPT(rawText) {
    const EN = !!(window.i18n && window.i18n.lang === 'en');
    const CONT = EN ? ' (cont.)' : ' (devam)';
    let Pptx;
    try { Pptx = await loadPptx(); }
    catch (e) { toast((EN ? 'Could not create PowerPoint: ' : 'PowerPoint oluşturulamadı: ') + e.message, 'error'); return; }

    const ACCENT = '7C3AED', DARK = '15121F', INK = '1F1B2E', BODY = '33313D', MUTED = '8A8599';
    const pptx = new Pptx();
    pptx.layout = 'LAYOUT_WIDE';   // 13,33 × 7,5 inç (16:9)
    pptx.title = 'Chatbot';
    const W = 12.13, X = 0.6;

    const blocks = pptBlocks(rawText);
    const heads = blocks.filter(b => b.t === 'h');
    // Sunum başlığı: cevap bir ana başlıkla açılıyorsa o, yoksa sohbetin adı
    let title = '', start = 0;
    if (blocks[0] && blocks[0].t === 'h' && (blocks[0].level === 1 || heads.filter(h => h.level <= blocks[0].level).length === 1)) {
      title = blocks[0].text; start = 1;
    }
    if (!title) {
      const conv = (document.querySelector('.conv-item.active .conv-title')?.textContent || '').replace(/^📌\s*/, '').trim();
      title = conv && conv !== T('chat.untitled') ? conv : (EN ? 'Presentation' : 'Sunum');
    }
    const rest = blocks.slice(start);
    const level = Math.min(...rest.filter(b => b.t === 'h').map(b => b.level), 99);
    const firstSec = rest.findIndex(b => b.t === 'h' && b.level === level);
    let intro = firstSec === -1 ? rest : rest.slice(0, firstSec);
    // Kısa giriş cümlesi kapağın alt başlığı olur
    let subtitle = '';
    if (firstSec > 0 && intro.length === 1 && intro[0].t === 'p' && pptPlain(intro[0].text).length <= 220) {
      subtitle = pptPlain(intro[0].text); intro = [];
    }

    // Kapak
    const cover = pptx.addSlide();
    cover.background = { color: DARK };
    const tSize = title.length > 90 ? 28 : title.length > 50 ? 34 : 40;
    cover.addText(title, { x: X + 0.2, y: 1.2, w: W - 0.4, h: 2.0, fontSize: tSize, bold: true, color: 'FFFFFF', valign: 'bottom', fontFace: 'Calibri' });
    cover.addShape(pptx.ShapeType.rect, { x: X + 0.2, y: 3.4, w: 1.3, h: 0.08, fill: { color: ACCENT }, line: { color: ACCENT } });
    if (subtitle) cover.addText(subtitle, { x: X + 0.2, y: 3.7, w: W - 0.4, h: 1.6, fontSize: 18, color: 'C9C4D9', valign: 'top', fontFace: 'Calibri' });
    cover.addText(new Date().toLocaleDateString(EN ? 'en-GB' : 'tr-TR', { day: 'numeric', month: 'long', year: 'numeric' }),
      { x: X + 0.2, y: 6.5, w: 6, h: 0.4, fontSize: 12, color: MUTED, fontFace: 'Calibri' });

    const newSlide = (heading) => {
      const s = pptx.addSlide();
      s.background = { color: 'FFFFFF' };
      s.addText(heading, { x: X, y: 0.35, w: W, h: 0.9, fontSize: heading.length > 60 ? 22 : 28, bold: true, color: INK, valign: 'middle', fontFace: 'Calibri' });
      s.addShape(pptx.ShapeType.rect, { x: X, y: 1.28, w: 0.9, h: 0.06, fill: { color: ACCENT }, line: { color: ACCENT } });
      s.slideNumber = { x: 12.35, y: 6.95, w: 0.6, h: 0.35, fontSize: 10, color: MUTED };
      return s;
    };
    const BODY_Y = 1.55, BODY_H = 5.35, MAX_LINES = 14;
    const estLines = b => {
      const cpl = (b.t === 'sub' ? 95 : 108) - (b.indent || 0) * 8;
      return Math.max(1, Math.ceil((pptPlain(b.text).length + (b.num ? 3 : 0)) / cpl)) + (b.t === 'sub' ? 0.6 : 0.25);
    };
    const textOf = items => items.flatMap(b => {
      if (b.t === 'sub') return pptRuns(b.text, { fontSize: 20, bold: true, color: INK }, { paraSpaceBefore: 6, paraSpaceAfter: 2 });
      const base = { fontSize: 18, color: BODY };
      if (b.t === 'li') {
        const para = { paraSpaceAfter: 4, indentLevel: b.indent };
        return b.num ? pptRuns(`${b.num}. ${b.text}`, base, para) : pptRuns(b.text, base, Object.assign(para, { bullet: { indent: 18 } }));
      }
      return pptRuns(b.text, base, { paraSpaceAfter: 8 });
    });

    function renderSection(heading, items) {
      if (!items.length) {   // içeriksiz başlık → bölüm ayırıcı
        const s = pptx.addSlide();
        s.background = { color: DARK };
        s.addText(heading, { x: X + 0.2, y: 2.6, w: W - 0.4, h: 1.6, fontSize: 34, bold: true, color: 'FFFFFF', valign: 'middle', fontFace: 'Calibri' });
        return;
      }
      let count = 0, buf = [];
      const name = () => (count++ ? heading + CONT : heading);
      const flushText = () => {
        if (!buf.length) return;
        const total = buf.reduce((a, b) => a + estLines(b), 0);
        const target = total / Math.ceil(total / MAX_LINES);
        let group = [], lines = 0;
        const put = () => { newSlide(name()).addText(textOf(group), { x: X, y: BODY_Y, w: W, h: BODY_H, valign: 'top', fontFace: 'Calibri', margin: 4 }); group = []; lines = 0; };
        for (const b of buf) {
          const n = estLines(b);
          if (group.length && (lines + n > MAX_LINES || lines + n / 2 > target)) put();
          group.push(b); lines += n;
        }
        if (group.length) put();
        buf = [];
      };
      for (const b of items) {
        if (b.t === 'table') {
          flushText();
          const cols = Math.max(...b.rows.map(r => r.length));
          const rows = b.rows.map(r => Array.from({ length: cols }, (_, i) => r[i] ?? ''));
          const fs = cols > 5 || rows.length > 10 ? 12 : 14;
          // Sütun genişliği içeriğe göre (6–40 karakter arası sınırlanır)
          const want = Array.from({ length: cols }, (_, i) => Math.min(40, Math.max(6, ...rows.map(r => r[i].length))));
          const sum = want.reduce((a, c) => a + c, 0);
          const colW = want.map(c => W * c / sum);
          const rowH = r => Math.max(...r.map((c, i) => Math.ceil(Math.max(1, c.length) / Math.max(4, colW[i] * 72 / (fs * 0.55))))) * fs * 1.3 / 72 + 0.14;
          const header = rows[0], body = rows.slice(1);
          const cell = (txt, hdr, alt) => ({ text: txt, options: hdr ? { bold: true, color: 'FFFFFF', fill: { color: ACCENT } } : (alt ? { fill: { color: 'F5F3FA' } } : {}) });
          let page = [], h = rowH(header);
          const flushTable = () => {
            newSlide(name()).addTable([header.map(c => cell(c, true)), ...page.map((r, j) => r.map(c => cell(c, false, j % 2 === 1)))], {
              x: X, y: BODY_Y, w: W, colW, fontSize: fs, color: BODY, fontFace: 'Calibri', valign: 'middle',
              border: { type: 'solid', pt: 0.75, color: 'D9D5E5' }, margin: 0.06
            });
            page = []; h = rowH(header);
          };
          for (const r of body) {
            if (page.length && h + rowH(r) > BODY_H) flushTable();
            page.push(r); h += rowH(r);
          }
          flushTable();
          continue;
        }
        if (b.t === 'code') {
          flushText();
          const all = b.text.split('\n');
          for (let i = 0; i < all.length; ) {
            let used = 0, j = i;
            while (j < all.length && (used += Math.max(1, Math.ceil(all[j].length / 105))) <= 24) j++;
            if (j === i) j++;
            newSlide(name()).addText(all.slice(i, j).join('\n') || ' ', { x: X, y: BODY_Y, w: W, h: Math.min(BODY_H, used * 12 * 1.25 / 72 + 0.35), valign: 'top',
              fontFace: 'Consolas', fontSize: 12, color: '24212E', fill: { color: 'F4F3F7' }, margin: 10 });
            i = j;
          }
          continue;
        }
        buf.push(b);
      }
      flushText();
    }

    const flow = list => list.map(b => (b.t === 'h' ? { t: 'sub', text: b.text } : b));
    if (intro.length) renderSection(firstSec === -1 ? title : (EN ? 'Overview' : 'Giriş'), flow(intro));
    if (firstSec !== -1) {
      let cur = null;
      for (const b of rest.slice(firstSec)) {
        if (b.t === 'h' && b.level === level) { if (cur) renderSection(cur.h, flow(cur.items)); cur = { h: b.text, items: [] }; }
        else cur.items.push(b);
      }
      if (cur) renderSection(cur.h, flow(cur.items));
    }

    try { await pptx.writeFile({ fileName: `chatbot-${stamp()}.pptx` }); }
    catch (e) { toast((EN ? 'Could not create PowerPoint: ' : 'PowerPoint oluşturulamadı: ') + (e && e.message || e), 'error'); }
  }

  // Render with awareness of unclosed code blocks (for streaming)
  function renderStreamingMarkdown(raw) {
    const ticks = (raw.match(/```/g) || []).length;
    const safe = (ticks % 2 === 1) ? raw + '\n```' : raw;
    return renderMarkdown(safe);
  }

  // Tek satırlık metin: kaçış + inline kod + kalın (satır sonu YOK — blok katmanı hallediyor)
  function fmtInline(text) {
    return esc(text)
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
  }
  // Satır içi matematik ($…$, \(…\)) + fmtInline
  function fmtInlineMath(text) {
    if (typeof katex === 'undefined' || !/[$\\]/.test(text)) return fmtInline(text);
    const re = /\\\(([\s\S]+?)\\\)|\$([^$\n]+?)\$/g;
    let out = '', last = 0, m;
    while ((m = re.exec(text)) !== null) {
      out += fmtInline(text.slice(last, m.index));
      const tex = (m[1] ?? m[2] ?? '').trim();
      try { out += katex.renderToString(tex, { displayMode: false, throwOnError: false }); }
      catch { out += fmtInline(m[0]); }
      last = re.lastIndex;
    }
    out += fmtInline(text.slice(last));
    return out;
  }
  // Bir metin bloğunu (kod bloğu dışı) markdown olarak işler:
  // başlık (#), liste (- / 1.), tablo (|…|), yatay çizgi (---), blok matematik ($$…$$, \[…\]).
  function renderTextBlock(text) {
    // 1) Blok matematiği önce placeholder'a al ki satır ayrıştırma bozmasın
    const blocks = [];
    text = text.replace(/\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]/g, (full, a, b) => {
      const tex = (a ?? b ?? '').trim();
      let html;
      try { html = (typeof katex !== 'undefined') ? katex.renderToString(tex, { displayMode: true, throwOnError: false }) : esc(full); }
      catch { html = esc(full); }
      return '@@MB' + (blocks.push(html) - 1) + '@@';
    });
    // 2) Satır bazlı markdown
    const lines = text.split('\n');
    let out = '', list = null, table = null, para = [];
    const flushPara  = () => { if (para.length) { out += '<p>' + para.join('<br>') + '</p>'; para = []; } };
    const flushList  = () => { if (list)  { out += '</' + list + '>'; list = null; } };
    const flushTable = () => { if (table) { out += '<table class="md-table">' + table.join('') + '</table>'; table = null; } };
    for (const raw of lines) {
      const t = raw.trim();
      // tablo satırı
      if (/^\|.*\|$/.test(t)) {
        flushPara(); flushList();
        if (/^\|[\s:|-]+\|$/.test(t)) continue;                 // ---|--- ayraç satırı
        const tag = table ? 'td' : 'th';                        // ilk satır başlık
        (table = table || []).push('<tr>' + t.slice(1, -1).split('|').map(c => `<${tag}>${fmtInlineMath(c.trim())}</${tag}>`).join('') + '</tr>');
        continue;
      }
      flushTable();
      if (!t) { flushPara(); flushList(); continue; }
      // tek başına blok-matematik satırı → paragrafa sokma
      if (/^@@MB\d+@@$/.test(t)) { flushPara(); flushList(); out += t; continue; }
      const h = t.match(/^(#{1,6})\s+(.*)$/);
      if (h) { flushPara(); flushList(); out += `<h${h[1].length}>${fmtInlineMath(h[2])}</h${h[1].length}>`; continue; }
      if (/^(-{3,}|\*{3,}|_{3,})$/.test(t)) { flushPara(); flushList(); out += '<hr>'; continue; }
      let li = t.match(/^[-*]\s+(.*)$/);
      if (li) { flushPara(); if (list !== 'ul') { flushList(); out += '<ul>'; list = 'ul'; } out += `<li>${fmtInlineMath(li[1])}</li>`; continue; }
      li = t.match(/^\d+\.\s+(.*)$/);
      if (li) { flushPara(); if (list !== 'ol') { flushList(); out += '<ol>'; list = 'ol'; } out += `<li>${fmtInlineMath(li[1])}</li>`; continue; }
      flushList();
      para.push(fmtInlineMath(t));
    }
    flushPara(); flushList(); flushTable();
    // 3) Blok matematiği geri koy
    return out.replace(/@@MB(\d+)@@/g, (_, i) => blocks[+i]);
  }

  function renderMarkdown(raw) {
    if (!raw) return '';
    const parts = raw.split(/(```[\w]*\n?[\s\S]*?```)/g);
    return parts.map((p, i) => {
      if (i % 2 === 1) {
        const m = p.match(/^```(\w*)\n?([\s\S]*?)```$/);
        const lang = m ? m[1] : '';
        const code = m ? m[2] : p;
        return `<pre data-lang="${esc(lang)}"><code>${esc(code.replace(/\n$/, ''))}</code></pre>`;
      }
      return renderTextBlock(p);
    }).join('');
  }

  // Language hint → file extension
  const LANG_EXT = {
    python: 'py', py: 'py',
    javascript: 'js', js: 'js',
    typescript: 'ts', ts: 'ts',
    jsx: 'jsx', tsx: 'tsx',
    java: 'java', kotlin: 'kt', kt: 'kt', swift: 'swift',
    c: 'c', cpp: 'cpp', 'c++': 'cpp', cs: 'cs', csharp: 'cs',
    go: 'go', rust: 'rs', rs: 'rs',
    ruby: 'rb', rb: 'rb', php: 'php',
    html: 'html', css: 'css', scss: 'scss', sass: 'sass',
    vue: 'vue', svelte: 'svelte',
    sql: 'sql', json: 'json', xml: 'xml', yaml: 'yml', yml: 'yml',
    markdown: 'md', md: 'md', toml: 'toml',
    bash: 'sh', sh: 'sh', shell: 'sh', zsh: 'sh',
    powershell: 'ps1', ps1: 'ps1',
    dockerfile: 'Dockerfile', docker: 'Dockerfile',
    dart: 'dart', r: 'r', lua: 'lua',
    elixir: 'ex', haskell: 'hs', clojure: 'clj', scala: 'scala',
    perl: 'pl', objc: 'm',
    env: 'env'
  };

  function getExt(lang) {
    return LANG_EXT[(lang || '').toLowerCase()] || 'txt';
  }

  function downloadBlob(text, filename) {
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function addCopyButtons(container) {
    container.querySelectorAll('pre').forEach((pre, idx) => {
      if (pre.querySelector('.code-actions')) return;

      const lang = pre.dataset.lang || '';
      const actions = document.createElement('div');
      actions.className = 'code-actions';

      // Language label (if known)
      if (lang) {
        const label = document.createElement('span');
        label.className = 'code-lang';
        label.textContent = lang;
        actions.appendChild(label);
      }

      // Download button
      const dlBtn = document.createElement('button');
      dlBtn.className = 'code-btn dl-btn';
      dlBtn.type = 'button';
      dlBtn.textContent = '↓ İndir';
      dlBtn.title = 'Dosya olarak indir';
      dlBtn.onclick = (e) => {
        e.stopPropagation();
        const text = pre.querySelector('code')?.textContent || '';
        const ext = getExt(lang);
        const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        // Dockerfile is a filename, not extension
        const filename = ext === 'Dockerfile' ? 'Dockerfile' : `kod-${ts}.${ext}`;
        downloadBlob(text, filename);
        dlBtn.textContent = '✓ İndirildi';
        setTimeout(() => { dlBtn.textContent = '↓ İndir'; }, 1800);
      };

      // Copy button
      const cpBtn = document.createElement('button');
      cpBtn.className = 'code-btn cp-btn';
      cpBtn.type = 'button';
      cpBtn.textContent = '⧉ Kopyala';
      cpBtn.title = 'Panoya kopyala';
      cpBtn.onclick = (e) => {
        e.stopPropagation();
        const text = pre.querySelector('code')?.textContent || '';
        navigator.clipboard.writeText(text).then(() => {
          cpBtn.textContent = '✓ Kopyalandı';
          setTimeout(() => { cpBtn.textContent = '⧉ Kopyala'; }, 1800);
        }).catch(() => {
          cpBtn.textContent = '✕ Hata';
          setTimeout(() => { cpBtn.textContent = '⧉ Kopyala'; }, 1800);
        });
      };

      actions.appendChild(dlBtn);
      actions.appendChild(cpBtn);
      pre.appendChild(actions);
    });
  }

  function esc(s) {
    return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
  }

  // Oturum geçersiz (şifre değişti / hesap silindi / süre doldu). Başka sekmede şifre
  // değiştiyse localStorage'da yeni anahtar vardır: çıkış yerine onunla yenile.
  function sessionExpired() {
    const cur = localStorage.getItem('token');
    if (cur && cur !== token) { location.reload(); return; }
    localStorage.clear(); location.href = '/login';
  }
  async function authFetch(url, opts = {}) {
    const res = await fetch(url, { ...opts, headers: { 'Content-Type':'application/json', 'Authorization':`Bearer ${token}`, ...(opts.headers||{}) } }).catch(() => null);
    if (res && res.status === 401 && token) sessionExpired();
    return res;
  }

  init();
  const _msgInput = document.getElementById('msgInput');
  _msgInput.focus();
  _msgInput.addEventListener('paste', handlePaste);
})();
