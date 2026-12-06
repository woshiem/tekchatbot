(function () {
  const token = localStorage.getItem('token');
  if (!token) { window.location.href = '/login'; return; }
  const user = JSON.parse(localStorage.getItem('user') || '{}');

  window.logout = () => { localStorage.clear(); window.location.href = '/chat'; };

  const T = (k) => (window.i18n ? window.i18n.t(k) : k);
  const LOC = () => ((window.i18n && window.i18n.lang === 'en') ? 'en-US' : 'tr-TR');

  const MODEL_INFO = {
    haiku:          { name: 'Haiku 5.5',        prov: 'claude' },
    sonnet:         { name: 'Sonnet 5.5',       prov: 'claude' },
    opus:           { name: 'Opus 5.5',         prov: 'claude' },
    fable:          { name: 'Fable 5.2',          prov: 'claude' },
    'gemini-flash': { name: 'Gemini 4 Hydrogen', prov: 'gemini' },
    'gemini-pro':   { name: 'Gemini 4 Carbon',  prov: 'gemini' },
    'gpt-5':        { name: 'GPT-6.1 Sol',      prov: 'openai' },
    'gpt-5.4':      { name: 'GPT-6.1 Terra',    prov: 'openai' },
    'gpt-5-mini':   { name: 'GPT-6 Luna',       prov: 'openai' },
    'gpt-6':        { name: 'GPT-6 Astra',      prov: 'openai' },
    image:          { name: 'Nano Banana 2.1 (Görsel)', prov: 'gemini' },
    video:          { name: 'Veo 3.1 Lite (Video)', prov: 'gemini' }
  };

  function renderModelUsage(cbm) {
    const el = document.getElementById('modelUsage');
    if (!el) return;
    const entries = Object.entries(cbm || {})
      .filter(([k, v]) => v > 0 && MODEL_INFO[k])
      .sort((a, b) => b[1] - a[1]);
    if (!entries.length) {
      el.innerHTML = `<p class="mu-empty">${T('dash.noUsage')}</p>`;
      return;
    }
    const max = entries[0][1];
    el.innerHTML = entries.map(([k, v]) => {
      const info = MODEL_INFO[k];
      const pct = Math.max(4, (v / max) * 100);
      return `<div class="mu-row">
        <div class="mu-name"><span class="mu-dot ${info.prov}"></span>${info.name}</div>
        <div class="mu-bar-wrap"><div class="mu-bar ${info.prov}" style="width:${pct}%"></div></div>
        <div class="mu-val">${fmtTokens(v)}</div>
      </div>`;
    }).join('');
  }

  function fmtTokens(n) {
    if (!n) return '0';
    if (n >= 1000000) return (n / 1000000).toFixed(2) + 'M';
    if (n >= 1000)    return (n / 1000).toFixed(1) + 'K';
    return n.toLocaleString();
  }

  async function load() {
    document.getElementById('dashUser').textContent = user.name || '';

    const res = await fetch('/api/user/stats', {
      headers: { 'Authorization': `Bearer ${token}` }
    });
    if (!res.ok) {
      // 401: oturum geçersiz — anahtar silinmezse giriş sayfası tekrar sohbete yönlendirirdi
      if (res.status === 401) {
        const cur = localStorage.getItem('token');
        if (cur && cur !== token) { location.reload(); return; }   // başka sekmede şifre değişti
        localStorage.clear();
      }
      window.location.href = '/login'; return;
    }
    const d = await res.json();

    // ── Stats cards (single shared balance) ───────
    const balance = (typeof d.tokenBalance === 'number') ? d.tokenBalance : 0;
    const planExpiry = (typeof d.planExpiry === 'string') ? d.planExpiry : null;

    document.getElementById('dBalance').textContent = fmtTokens(balance) + ' ' + T('chat.tokens');

    const statusText = (exp, bal) => {
      if (exp) {
        const days = Math.ceil((new Date(exp) - Date.now()) / 86400000);
        if (days > 0) {
          const dateStr = new Date(exp).toLocaleDateString(LOC(), { day: 'numeric', month: 'long' });
          return T('dash.planActive').replace('{d}', days).replace('{date}', dateStr);
        }
        return T('dash.planExpired');
      }
      if (bal > 0) return T('dash.pkgActive');
      return T('dash.noPkg');
    };
    document.getElementById('dPlan').textContent = statusText(planExpiry, balance);

    // Sohbetler sunucuda değil bu cihazda (js/localdb.js) — sayı ve son sohbetler oradan
    let localConvs = [];
    try {
      await window.LocalChats.open(user.id);
      localConvs = (await window.LocalChats.listConvs()).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    } catch (e) {}
    d.totalConversations = localConvs.length;
    d.recentConversations = localConvs.slice(0, 10);
    document.getElementById('dConvs').textContent = d.totalConversations;
    document.getElementById('dTotal').textContent = fmtTokens(d.totalTokensUsed) + ' ' + T('chat.tokens');

    renderModelUsage(d.creditsByModel);

    // ── Daily chart ───────────────────────────────
    const days = d.dailyUsage;
    const max  = Math.max(...days.map(d => d.tokens), 1);
    const recent = days.slice(-14); // show last 14 days

    const barsEl   = document.getElementById('chartBars');
    const labelsEl = document.getElementById('chartLabels');

    barsEl.innerHTML = recent.map(day => {
      const h = Math.max(2, (day.tokens / max) * 100);
      const cls = day.tokens === 0 ? 'bar-empty' : '';
      return `<div class="bar-col">
        <div class="bar-tooltip">${fmtTokens(day.tokens)}</div>
        <div class="bar ${cls}" style="height:${h}%"></div>
      </div>`;
    }).join('');

    labelsEl.innerHTML = recent.map(day => {
      const d = new Date(day.date + 'T12:00:00');
      const label = d.toLocaleDateString(LOC(), { month: 'short', day: 'numeric' });
      return `<span>${label}</span>`;
    }).join('');

    // ── Conversations table ───────────────────────
    const tbody = document.getElementById('convTableBody');
    if (!d.recentConversations.length) {
      tbody.innerHTML = `<tr><td colspan="5" style="text-align:center;color:var(--text-muted);padding:24px">${esc(T('dash.noChats'))}</td></tr>`;
      return;
    }
    tbody.innerHTML = d.recentConversations.map(c => {
      const date = new Date(c.updatedAt).toLocaleDateString(LOC(), { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
      const models = (c.models || []).filter(k => MODEL_INFO[k]);
      const modelCell = models.length
        ? models.map(k => `<span class="conv-model"><span class="mu-dot ${MODEL_INFO[k].prov}"></span>${esc(MODEL_INFO[k].name)}</span>`).join('')
        : '<span class="conv-model-empty">—</span>';
      const titleCell = esc(c.title || T('dash.untitled')) +
        (c.deleted ? ` <span class="deleted-badge">${esc(T('dash.deleted'))}</span>` : '');
      const action = c.deleted
        ? '<span class="conv-model-empty">—</span>'
        : `<a href="/chat" class="open-link">${esc(T('dash.open'))}</a>`;
      return `<tr${c.deleted ? ' class="conv-deleted"' : ''}>
        <td class="conv-title-cell">${titleCell}</td>
        <td class="conv-model-cell">${modelCell}</td>
        <td class="tokens-cell">${fmtTokens(c.tokensUsed)}</td>
        <td class="date-cell">${date}</td>
        <td>${action}</td>
      </tr>`;
    }).join('');
  }

  function esc(s) {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  load();
})();
