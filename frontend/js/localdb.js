// Cihazdaki sohbet deposu (IndexedDB).
//
// Sohbetler, projeler, üretilen görseller ve videolar YALNIZ kullanıcının tarayıcısında
// durur; sunucu sohbet içeriği saklamaz. Her hesabın kendi
// veritabanı vardır (chatbot-<kullanıcı id>), aynı tarayıcıda başka hesaba girilince
// öbürünün sohbetleri görünmez.
//
// Mesaj biçimi: { role: 'user'|'assistant', content, display?, ts, model? }
//   content  → modele geçmiş olarak giden metin (ek dosya metni dahil) ya da medya referansı:
//              'img:local:<medyaId>', 'vid:local:<medyaId>', 'vid-pending:<işId>', 'vid-expired'
//   display  → kullanıcı balonunda görünen kısa metin (yoksa content gösterilir)
//
// IndexedDB açılamazsa (bazı gizli pencereler) bellekte çalışır: LocalChats.volatile = true.
(function () {
  const DB_PREFIX = 'chatbot-'; 
  const BACKUP_APP = 'chatbot-yedek';
  const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
  const MEDIA_MIME = /^(image\/(jpeg|png|webp)|video\/mp4)$/;

  let db = null;            // IDBDatabase
  let mem = null;           // bellek yedeği { convs: Map, projects: Map, media: Map }
  let dbName = null;

  function uuid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'x' + Date.now().toString(36) + Math.random().toString(36).slice(2, 12);
  }

  function req(r) {
    return new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
  }
  function tx(store, mode = 'readonly') {
    return db.transaction(store, mode).objectStore(store);
  }
  function done(t) {
    return new Promise((resolve, reject) => { t.oncomplete = () => resolve(); t.onerror = () => reject(t.error); t.onabort = () => reject(t.error); });
  }

  async function open(userId) {
    const uid = String(userId || '');
    if (!ID_RE.test(uid)) throw new Error('geçersiz kullanıcı');
    if (dbName === DB_PREFIX + uid && (db || mem)) return;
    dbName = DB_PREFIX + uid;
    try {
      if (!window.indexedDB) throw new Error('indexedDB yok');
      db = await new Promise((resolve, reject) => {
        const r = indexedDB.open(dbName, 1);
        r.onupgradeneeded = () => {
          const d = r.result;
          if (!d.objectStoreNames.contains('convs')) d.createObjectStore('convs', { keyPath: 'id' });
          if (!d.objectStoreNames.contains('projects')) d.createObjectStore('projects', { keyPath: 'id' });
          if (!d.objectStoreNames.contains('media')) {
            const m = d.createObjectStore('media', { keyPath: 'id' });
            m.createIndex('convId', 'convId');
          }
        };
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
        r.onblocked = () => reject(new Error('blocked'));
      });
      mem = null;
      api.volatile = false;
    } catch (e) {
      db = null;
      mem = { convs: new Map(), projects: new Map(), media: new Map() };
      api.volatile = true;
    }
  }

  // Tarayıcıdan kalıcı depolama iste (sık kullanılmayan sitelerin verisi silinmesin).
  // Firefox bunun için izin penceresi açıyor; orada sormuyoruz.
  function askPersist() {
    try {
      if (/firefox/i.test(navigator.userAgent)) return;
      if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    } catch (e) {}
  }

  const meta = (c) => ({
    id: c.id, title: c.title, projectId: c.projectId || null, pinned: !!c.pinned,
    models: c.models || [], tokensUsed: c.tokensUsed || 0, createdAt: c.createdAt, updatedAt: c.updatedAt
  });
  const sortConvs = (a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || String(b.updatedAt).localeCompare(String(a.updatedAt));

  async function allConvsFull() {
    return mem ? [...mem.convs.values()] : req(tx('convs').getAll());
  }

  async function listConvs() {
    return (await allConvsFull()).map(meta).sort(sortConvs);
  }
  async function getConv(id) {
    if (mem) return mem.convs.get(id) || null;
    return (await req(tx('convs').get(id))) || null;
  }
  async function putConv(c) {
    if (mem) { mem.convs.set(c.id, c); return; }
    await req(tx('convs', 'readwrite').put(c));
  }
  async function deleteConv(id) {
    if (mem) {
      mem.convs.delete(id);
      for (const [k, m] of mem.media) if (m.convId === id) mem.media.delete(k);
      return;
    }
    const t = db.transaction(['convs', 'media'], 'readwrite');
    t.objectStore('convs').delete(id);
    const idx = t.objectStore('media').index('convId');
    const keys = await req(idx.getAllKeys(id));
    keys.forEach(k => t.objectStore('media').delete(k));
    await done(t);
  }

  async function listProjects() {
    const rows = mem ? [...mem.projects.values()] : await req(tx('projects').getAll());
    return rows.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  }
  async function putProject(p) {
    if (mem) { mem.projects.set(p.id, p); return; }
    await req(tx('projects', 'readwrite').put(p));
  }
  async function deleteProject(id) {
    // Projedeki sohbetler silinmez, "projesiz"e döner
    const convs = await allConvsFull();
    for (const c of convs) if (c.projectId === id) { c.projectId = null; await putConv(c); }
    if (mem) { mem.projects.delete(id); return; }
    await req(tx('projects', 'readwrite').delete(id));
  }

  // Medya: { id, convId, kind: 'image'|'video', mime, blob, ts, title }
  async function putMedia(m) {
    if (mem) { mem.media.set(m.id, m); return; }
    await req(tx('media', 'readwrite').put(m));
  }
  async function getMedia(id) {
    if (mem) return mem.media.get(id) || null;
    return (await req(tx('media').get(id))) || null;
  }
  async function deleteMedia(id) {
    if (mem) { mem.media.delete(id); return; }
    await req(tx('media', 'readwrite').delete(id));
  }
  async function listMedia(kind) {
    const rows = mem ? [...mem.media.values()] : await req(tx('media').getAll());
    return rows.filter(m => !kind || m.kind === kind).sort((a, b) => String(b.ts).localeCompare(String(a.ts)));
  }

  // Hazırlanması süren videolar (sohbette 'vid-pending:<işId>' yer tutucusu) → [{ convId, jobId }]
  async function pendingVideos() {
    const out = [];
    for (const c of await allConvsFull()) {
      for (const m of c.messages || []) {
        if (m.role === 'assistant' && typeof m.content === 'string' && m.content.startsWith('vid-pending:')) {
          out.push({ convId: c.id, jobId: m.content.slice(12) });
        }
      }
    }
    return out;
  }

  async function clearAll() {
    if (mem) { mem.convs.clear(); mem.projects.clear(); mem.media.clear(); return; }
    const t = db.transaction(['convs', 'projects', 'media'], 'readwrite');
    ['convs', 'projects', 'media'].forEach(s => t.objectStore(s).clear());
    await done(t);
  }

  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result).split(',')[1] || '');
      r.onerror = () => reject(r.error);
      r.readAsDataURL(blob);
    });
  }
  function base64ToBlob(b64, mime) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: mime });
  }

  // Yedek dosyası: tek JSON (medya base64). Büyük dizeyi tek seferde birleştirmemek için parça parça Blob.
  async function exportAll() {
    const [convs, projects, media] = await Promise.all([allConvsFull(), listProjects(), listMedia()]);
    const parts = ['{"app":"' + BACKUP_APP + '","v":1,"exportedAt":' + JSON.stringify(new Date().toISOString()) +
      ',"projects":' + JSON.stringify(projects) + ',"convs":' + JSON.stringify(convs) + ',"media":['];
    for (let i = 0; i < media.length; i++) {
      const m = media[i];
      const data = await blobToBase64(m.blob);
      parts.push((i ? ',' : '') + JSON.stringify({ id: m.id, convId: m.convId, kind: m.kind, mime: m.mime, ts: m.ts, title: m.title || '', data }));
    }
    parts.push(']}');
    return { blob: new Blob(parts, { type: 'application/json' }), convs: convs.length, media: media.length };
  }

  const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
  const isoOr = (v) => (typeof v === 'string' && !isNaN(Date.parse(v)) ? v : new Date().toISOString());

  // Yedeği yükle. Dosya kullanıcının kendi seçtiği dosya olsa da içeriğe güvenilmez: kimlikler
  // onclick'lere girdiği için katı biçim zorunlu, medya türleri beyaz liste, metinler sınırlı.
  async function importAll(file) {
    let data;
    try { data = JSON.parse(await file.text()); } catch (e) { throw new Error('bad-file'); }
    if (!data || data.app !== BACKUP_APP || !Array.isArray(data.convs)) throw new Error('bad-file');

    const idMap = new Map();
    const fixId = (old) => {
      if (idMap.has(old)) return idMap.get(old);
      const n = (typeof old === 'string' && ID_RE.test(old)) ? old : uuid();
      idMap.set(old, n);
      return n;
    };
    const projIds = new Set();
    const skippedIds = new Set();   // cihazdaki daha yeni sürüm korunan sohbetler: medyaları da atlanır
    let projects = 0, convs = 0, media = 0, skipped = 0;

    for (const p of (Array.isArray(data.projects) ? data.projects : [])) {
      if (!p || typeof p !== 'object') continue;
      const id = fixId(p.id);
      projIds.add(id);
      const name = str(p.name, 60).trim();
      if (!name) continue;
      await putProject({ id, name, createdAt: isoOr(p.createdAt) });
      projects++;
    }

    const mediaRef = (c) => {
      const m = /^(img|vid):local:(.+)$/.exec(c);
      return m ? `${m[1]}:local:${fixId(m[2])}` : null;
    };
    for (const c of data.convs) {
      if (!c || typeof c !== 'object' || !Array.isArray(c.messages)) continue;
      const id = fixId(c.id);
      const messages = [];
      for (const m of c.messages.slice(0, 5000)) {
        if (!m || (m.role !== 'user' && m.role !== 'assistant') || typeof m.content !== 'string') continue;
        let content = m.content.slice(0, 2000000);
        if (m.role === 'assistant' && /^(img|vid):local:/.test(content)) content = mediaRef(content);
        else if (m.role === 'assistant' && /^(img:|vid:|data:|vid-pending:)/.test(content)) content = /^vid/.test(content) ? 'vid-expired' : '[görsel]';
        if (content == null) continue;
        const msg = { role: m.role, content, ts: isoOr(m.ts) };
        if (typeof m.display === 'string') msg.display = m.display.slice(0, 20000);
        if (typeof m.model === 'string' && /^[\w.-]{1,40}$/.test(m.model)) msg.model = m.model;
        messages.push(msg);
      }
      const existing = await getConv(id);
      const updatedAt = isoOr(c.updatedAt);
      if (existing && String(existing.updatedAt) >= updatedAt) { skipped++; skippedIds.add(id); continue; }
      const pid = c.projectId != null ? fixId(c.projectId) : null;
      await putConv({
        id, title: str(c.title, 120) || 'Sohbet',
        projectId: pid && projIds.has(pid) ? pid : null,
        pinned: !!c.pinned,
        models: (Array.isArray(c.models) ? c.models : []).filter(x => typeof x === 'string' && /^[\w.-]{1,40}$/.test(x)).slice(0, 30),
        tokensUsed: Math.max(0, Math.min(1e12, Number(c.tokensUsed) || 0)),
        createdAt: isoOr(c.createdAt), updatedAt, messages
      });
      convs++;
    }

    for (const m of (Array.isArray(data.media) ? data.media : [])) {
      if (!m || typeof m.data !== 'string' || !MEDIA_MIME.test(String(m.mime))) continue;
      if (m.kind !== 'image' && m.kind !== 'video') continue;
      if (skippedIds.has(fixId(m.convId))) continue;
      let blob;
      try { blob = base64ToBlob(m.data, m.mime); } catch (e) { continue; }
      await putMedia({ id: fixId(m.id), convId: fixId(m.convId), kind: m.kind, mime: m.mime, blob, ts: isoOr(m.ts), title: str(m.title, 120) });
      media++;
    }
    return { projects, convs, media, skipped };
  }

  const api = {
    volatile: false,
    uuid, open, askPersist,
    listConvs, getConv, putConv, deleteConv,
    listProjects, putProject, deleteProject,
    putMedia, getMedia, deleteMedia, listMedia, pendingVideos,
    clearAll, exportAll, importAll, blobToBase64
  };
  window.LocalChats = api;
})();
