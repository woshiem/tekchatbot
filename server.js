require('dotenv').config({ override: true });
const express = require('express');
require('./backend/middleware/asyncErrors');   // async hatalar isteği askıda bırakmasın (route'lardan önce)
const rateLimit = require('express-rate-limit');
const path = require('path');
const mongo = require('./backend/db/mongo');

const authRoutes  = require('./backend/routes/auth');
const chatRoutes  = require('./backend/routes/chat');
const userRoutes  = require('./backend/routes/user');
const publicRoutes = require('./backend/routes/public');

const app = express();
app.disable('x-powered-by');
// Vercel önünde tek vekil var ve X-Forwarded-For'u kendisi yazıyor: istemci IP'si req.ip'ye
// gelsin. Kapalıyken hız sınırları herkesi aynı IP sayıyordu (12.10.2026 kayıtlarında görüldü):
// saldırganın hatalı denemeleri gerçek kullanıcıların girişini de kilitleyebilirdi.
app.set('trust proxy', 1);
// Sorgu dizesi iç içe nesneye çevrilmesin (?a[$ne]=x → { $ne: 'x' } olmasın); değerler metin kalır
app.set('query parser', 'simple');

// Güvenlik başlıkları: başka sitede çerçeveye alınıp tıklatılamaz (clickjacking), eklenti/base/form
// yönlendirmesi kapalı. Script kısıtı yok (sayfalar satır içi script kullanıyor).
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), geolocation=(), payment=(), usb=()');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self'");
  res.setHeader('X-Frame-Options', 'DENY');
  next();
});
const PORT = process.env.PORT || 3000;

// ── PASİF (DEMO) MOD ──
// Proje salt okunur demo olarak yayında. Kayıt, giriş, mesaj, görsel, bakiye ve hesap uçları
// kapalı; hesap sayfaları vitrine (/chat, örnek sohbetler) yönlenir. Açık kalanlar: sayfalar,
// vitrin (/api/public) ve model bilgisi (GET /api/chat/models). Uygulamayı tam çalıştırmak için
// PASSIVE = false (frontend/js/chat.js'te de) ve .env'e API anahtarlarını koy (bkz. README).
const PASSIVE = true;
const PASSIVE_MSG = 'Bu proje artık aktif değil. Arayüz yalnızca demo olarak açık.';
const PASSIVE_PAGES = new Set(['/login', '/dashboard', '/profile', '/balance', '/redeem', '/gallery']);
app.use((req, res, next) => {
  if (!PASSIVE) return next();
  const p = req.path.replace(/\.html$/, '');
  if (PASSIVE_PAGES.has(p)) return res.redirect(302, '/chat');
  if (p.startsWith('/api/auth') || p.startsWith('/api/user') ||
      (p.startsWith('/api/chat') && !(req.method === 'GET' && p === '/api/chat/models'))) {
    return res.status(503).json({ error: PASSIVE_MSG, code: 'PASSIVE' });
  }
  next();
});

// Larger JSON limit just for chat (image attachments are base64 in body)
app.use('/api/chat', express.json({ limit: '5mb' }));
// Profile avatar is a small base64 image — needs more than the default 64kb
app.use('/api/user', express.json({ limit: '1mb' }));
// Smaller limit for everything else (auth) — security
app.use(express.json({ limit: '64kb' }));

// NoSQL enjeksiyonu koruması: gövdede ya da sorguda '$' ile başlayan anahtar (Mongo operatörü)
// varsa istek hiçbir işleyiciye ulaşmadan 400 alır. Meşru isteklerde böyle anahtar yok.
function hasMongoOperator(v, depth = 0) {
  if (!v || typeof v !== 'object' || depth > 20) return false;
  for (const k of Object.keys(v)) {
    if (k.startsWith('$')) return true;
    if (hasMongoOperator(v[k], depth + 1)) return true;
  }
  return false;
}
app.use((req, res, next) => (hasMongoOperator(req.body) || hasMongoOperator(req.query))
  ? res.status(400).json({ error: 'Geçersiz istek' })
  : next());

// Lazy MongoDB connection — required for serverless (Vercel)
// On warm starts the promise is cached; on cold starts it reconnects.
// Yalnız API yolları veritabanı ister: sayfa ve statik dosya Mongo'yu beklemez,
// Mongo hatası CDN'de önbelleğe alınan bir sayfaya karışmaz.
let mongoReady = null;
app.use('/api', async (req, res, next) => {
  try {
    if (!mongoReady) mongoReady = mongo.connect();
    await mongoReady;
    next();
  } catch (err) {
    mongoReady = null;
    console.error('Mongo connect failed:', err.message);
    res.status(500).json({ error: 'Database unavailable' });
  }
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 10, standardHeaders: true, legacyHeaders: false,
  message: { error: 'Too many attempts. Try again in 15 minutes.' }
});
const chatLimiter = rateLimit({
  windowMs: 60 * 1000, max: 30, standardHeaders: true, legacyHeaders: false,
  message: { error: 'Sending too fast. Please slow down.' }
});

// Public showcase (logged-out visitors browsing /chat) — read-only, so a
// roomier limit than chat, but still capped against scraping.
const publicLimiter = rateLimit({
  windowMs: 60 * 1000, max: 60, standardHeaders: true, legacyHeaders: false,
  message: { error: 'Too many requests. Please slow down.' }
});

// Sayfalar ve statik dosyalar Vercel CDN'inde önbelleğe alınır; fonksiyon her CSS/JS/ikon
// isteğinde değil, dağıtım başına bir kez çalışır. Her yeni dağıtım CDN önbelleğini sıfırlar, eski
// sürüm kalmaz. Vercel-CDN-Cache-Control tarayıcıya gitmez: tarayıcı yine her seferinde doğrular.
const CDN_CACHE = 'max-age=31536000';
const CDN_PAGES = new Set(['/', '/login', '/chat', '/dashboard', '/profile', '/balance', '/gallery', '/redeem', '/kvkk', '/sss', '/blog']);
app.use((req, res, next) => {
  if (req.method === 'GET' && (CDN_PAGES.has(req.path) || req.path.startsWith('/blog/'))) {
    res.setHeader('Vercel-CDN-Cache-Control', CDN_CACHE);
  }
  next();
});

// redirect:false → "/blog" gibi dizin yolları "/blog/"a 301 atmaz; kendi
// route'umuza düşer (canonical URL'ler eğik çizgisiz kalsın).
app.use(express.static(path.join(__dirname, 'frontend'), {
  redirect: false,
  setHeaders: (res) => res.setHeader('Vercel-CDN-Cache-Control', CDN_CACHE)
}));

app.use('/api/auth',   authLimiter, authRoutes);
app.use('/api/chat',   chatLimiter, chatRoutes);
app.use('/api/user',   userRoutes);
app.use('/api/public', publicLimiter, publicRoutes);
// Daily image-retention cleanup, triggered by Vercel Cron (see vercel.json).
// If CRON_SECRET is set, require it (Vercel sends it as a Bearer token); otherwise
// allow — the action only removes already-expired (15+ day) images, so it's safe.
app.get('/api/cron/cleanup-images', async (req, res) => {
  const secret = process.env.CRON_SECRET;
  if (secret && req.headers.authorization !== `Bearer ${secret}`) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  try {
    const { runCleanup } = require('./backend/jobs/imageCleanup');
    const result = await runCleanup();
    console.log('image cleanup:', JSON.stringify(result));
    // Sohbetler cihazda tutuluyor (23.10.2026): sunucuda kalmış eski sohbetleri sil
    let chats = null;
    try { chats = await require('./backend/jobs/chatPurge').runPurge(); console.log('chat purge:', JSON.stringify(chats)); }
    catch (e) { console.error('chat purge failed:', e.message); chats = { error: e.message }; }
    // Kalp atışı: cron'un en son ne zaman ÇALIŞTIĞI kalıcı kalsın (Vercel logları ~1 saat tutuyor).
    // Rutin kontrolde "gece temizliği çalıştı mı" sorusu buradan cevaplanır.
    const blob = await require('./backend/models/imageStore').selfTest();
    if (blob !== 'ok') console.error('blob self-test:', blob);
    try { await require('./backend/models/settingsModel').set('last_cron_run', { at: new Date().toISOString(), images: result.blobsDeleted, chats, blob }); } catch (e) {}
    res.json({ ok: true, ...result, chats });
  } catch (e) {
    console.error('image cleanup failed:', e.message);
    res.status(500).json({ error: 'cleanup failed' });
  }
});

app.get('/',             (req, res) => res.sendFile(path.join(__dirname, 'frontend', 'index.html')));
app.get('/login',        (req, res) => res.sendFile(path.join(__dirname, 'frontend', 'login.html')));
app.get('/chat',         (req, res) => res.sendFile(path.join(__dirname, 'frontend', 'chat.html')));
app.get('/dashboard',    (req, res) => res.sendFile(path.join(__dirname, 'frontend', 'dashboard.html')));
app.get('/profile',      (req, res) => res.sendFile(path.join(__dirname, 'frontend', 'profile.html')));
app.get('/balance',      (req, res) => res.sendFile(path.join(__dirname, 'frontend', 'redeem.html')));
app.get('/gallery',      (req, res) => res.sendFile(path.join(__dirname, 'frontend', 'gallery.html')));
app.get('/redeem',       (req, res) => res.sendFile(path.join(__dirname, 'frontend', 'redeem.html'))); // legacy alias
app.get('/kvkk',         (req, res) => res.sendFile(path.join(__dirname, 'frontend', 'kvkk.html')));
app.get('/sss',          (req, res) => res.sendFile(path.join(__dirname, 'frontend', 'sss.html')));
app.get('/blog',         (req, res) => res.sendFile(path.join(__dirname, 'frontend', 'blog', 'index.html')));
// Blog makaleleri. Slug beyaz listeyle sınırlı (yol geçişi/dosya sızıntısı imkânsız).
const BLOG_POSTS = new Set([
  'yapay-zeka-abonelik-mi-token-mi',
  'hangi-yapay-zekayi-secmeliyim',
  'token-nedir-nasil-tasarruf-edilir',
  'yapay-zeka-ile-gorsel-olusturma',
  'iyi-prompt-yazma-rehberi',
  'yapay-zeka-ile-kod-yazma',
  'turkiyeden-chatgpt-plus-claude-pro-nasil-alinir',
  'claude-chatgpt-gemini-karsilastirma',
  'yapay-zeka-ile-excel-ve-tablo',
  'yapay-zeka-ile-ceviri',
  'ogrenciler-icin-yapay-zeka',
  'yapay-zeka-ile-cv-hazirlama',
  'yapay-zeka-verilerimi-sakliyor-mu',
  'yapay-zeka-neden-uyduruyor',
  'yapay-zeka-dusunme-modu-nedir',
  'kucuk-isletmeler-icin-yapay-zeka',
  'yapay-zekaya-dosya-yukleme',
  'yapay-zeka-ile-ingilizce-ogrenme',
  'gpt-6-astra-nedir',
  'yapay-zeka-modelleri-neden-farkli-token-harcar',
  'kod-projesini-yapay-zekaya-yukleme',
  'ekran-goruntusu-ile-yapay-zeka',
  'claude-opus-5-5-nedir',
  'gpt-6-sol-ve-luna-nedir',
  'yapay-zeka-ile-dilekce-ve-e-posta-yazma',
  'claude-sonnet-5-5-nedir',
  'yapay-zeka-ile-urun-aciklamasi-yazma',
  'claude-haiku-5-5-nedir'
  // Video yazıları (yapay-zeka-ile-video-olusturma, yapay-zeka-video-prompt-ornekleri) video
  // üretimi kaldırılınca silindi (23.10.2026); eski adresler /blog'a 301 ile döner.
]);
app.get('/blog/:slug', (req, res) => {
  const slug = String(req.params.slug || '').replace(/\.html$/, '');
  if (!BLOG_POSTS.has(slug)) return res.redirect(301, '/blog');
  res.sendFile(path.join(__dirname, 'frontend', 'blog', slug + '.html'));
});

// Son hata işleyicisi: bozuk JSON 400, büyük dosya 413, geri kalanı 500 — istek askıda kalmaz,
// iç hata ayrıntısı istemciye gitmez.
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err && (err.type === 'entity.parse.failed' || err.type === 'entity.too.large')) {
    return res.status(err.type === 'entity.too.large' ? 413 : 400).json({ error: 'Geçersiz istek' });
  }
  if (err && err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'Dosya çok büyük' });
  console.error('unhandled:', req.method, req.path, err && err.message);
  res.status(500).json({ error: 'Sunucu hatası, lütfen tekrar deneyin' });
});

// Local dev — run as a normal Express server.
// On Vercel, server.js is imported as a module; `.listen()` isn't called.
if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`\nChatbot running at http://localhost:${PORT}\n`);
  });
}

module.exports = app;
