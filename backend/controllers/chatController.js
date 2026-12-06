const Anthropic = require('@anthropic-ai/sdk');
const { GoogleGenerativeAI } = require('@google/generative-ai');
const OpenAI = require('openai');
const multer = require('multer');
const iconv = require('iconv-lite');
const AdmZip = require('adm-zip');
const db = require('../models/userModel');
const convModel = require('../models/conversationModel');
const projectModel = require('../models/projectModel');
const settings = require('../models/settingsModel');
const imageStore = require('../models/imageStore');
const usageModel = require('../models/usageModel');

const MAX_MSG_LENGTH = 4000;
const VIDEO_RETENTION_MS = 24 * 3600 * 1000;   // eski sohbetlerdeki videolar 1 gün saklanıyordu (video üretimi 23.10.2026'da kaldırıldı)

// Deneme (vitrin) hesabı: sohbetleri ziyaretçilere örnek olarak gösterilir, silinemez.
const DEMO_EMAIL = (process.env.DEMO_EMAIL || 'demo@example.com').toLowerCase();
const isDemoReq = (req) => ((req.user && req.user.email) || '').toLowerCase() === DEMO_EMAIL;

// ── MODELS & PROVIDERS ────────────────────────
const MODELS = {
  haiku:         'claude-haiku-5-5',  // Haiku 5.5 (07.10.2026) — dusunme kapali + effort low, bkz. THINKING_OFF
  sonnet:        'claude-sonnet-5-5', // Sonnet 5.5 (28.09.2026) — 'disabled' yok, bkz. THINKING_OFF
  opus:          'claude-opus-5-5',   // Opus 5.5 (22.09.2026) — düşünmesi kapatılamaz, bkz. CLAUDE_EFFORT
  fable:         'claude-fable-5-2',   // Fable 5.2 (09.11.2026) — 5.1'den %20 ucuz ($8/$40), bkz. CLAUDE_EFFORT
  // 15.11.2026: Google 3.8 Flash'ı "önceki nesil" saydı. Flash yuvası → Gemini 4 Hydrogen (günlük işler,
  // hız), Pro yuvası → Gemini 4 Carbon ("en güçlü akıl yürütme", Argon ile aynı fiyat).
  'gemini-flash':'gemini-4-hydrogen',  // Gemini 4 Hydrogen (GA 12.11.2026) — düşünme kapanmıyor, bkz. GEMINI_THINKING
  'gemini-pro':  'gemini-4-carbon',     // Gemini 4 Carbon (GA 10.11.2026) — Argon'dan hızlı, 'low'da düşünme 0
  // Internal keys kept stable (gpt-5 / gpt-5-mini) so existing usage history
  // survives; the API id + display name track OpenAI's current versions.
  // GPT-6 Sol / Luna (22.09.2026) GPT-5.6 Sol / Luna'nin yerine: kalite ayni seviye,
  // fiyat yarisi. GPT-6 Terra yok; Terra 5.6'da kaliyor.
  // 04.10.2026: Sol → GPT-6.1 Sol (29.09; ayni $2/$10, Astra'ya yakin, daha ayrintili cevap →
  // olcumde mesaj basina ~%31 fazla token). Carpan 5 BILEREK kaldi (kullanici karari).
  'gpt-5':       'gpt-6.1-sol',    // GPT-6.1 Sol
  // 15.11.2026: Terra → GPT-6.1 Terra (26.10; $1/$5, 5.6 Terra'nin yarisindan ucuz).
  'gpt-5.4':     'gpt-6.1-terra',  // GPT-6.1 Terra (professional)
  'gpt-5-mini':  'gpt-6-luna',     // GPT-6 Luna (economical)
  // GPT-6 Astra (03.09.2026): $10/$50 — Fable bandinda, yetki kapisi arkasinda.
  'gpt-6':       'gpt-6-astra'
};

const PROVIDERS = {
  haiku: 'claude', sonnet: 'claude', opus: 'claude', fable: 'claude',
  'gemini-flash': 'gemini', 'gemini-pro': 'gemini',
  'gpt-5': 'openai', 'gpt-5.4': 'openai', 'gpt-5-mini': 'openai', 'gpt-6': 'openai'
};

// Düşünme (thinking) ÜRÜN KARARI OLARAK KAPALI: düşünme token'ları çıktı sayılıp
// kullanıcının bakiyesinden düşülüyor ve kullanıcıya böyle bir seçenek sunmuyoruz.
// Sonnet 5.5'te parametre GÖNDERİLMEZSE adaptive thinking AÇIK gelir — o yüzden açıkça
// kapatmak gerekiyor. Kapatma parametresi modele göre değişiyor, bu yüzden model →
// thinking değeri eşlemesi:
//   Sonnet 5.5 → { type: 'between_tools' }. 'disabled' 400 döner (Sonnet 5'teki eski
//   yol). between_tools en düşük ayar: araç yokken cevap SADECE metin, düşünme bloğu
//   gelmiyor (ölçüldü). low/medium/high effort ile geçerli; xhigh/max ile 400.
//   Haiku 5.5 → { type: 'disabled' }. Parametresizken adaptive AÇIK gelir (Haiku 4.5
//   düşünmezdi); 'disabled' kabul ediliyor (Models API + ölçüldü), 'between_tools' 400.
// Diğerlerinde düşünme parametresi gönderilmez: Fable 5.2 ve Opus 5.5'te düşünme
// kapatılamaz ('disabled' 400 döner; bkz. CLAUDE_EFFORT).
const THINKING_OFF = { sonnet: { type: 'between_tools' }, haiku: { type: 'disabled' } };

// Düşünmesi kapatılamayan modellerde tek kontrol effort. Opus 5.5'in varsayılanı
// 'medium'; kapatmaya en yakın hal olan 'low' ile gönderiyoruz.
// Ölçüldü (3 soru, üretimdeki sistem mesajı): Opus 5 düşünmesiz 1586 çıktı token'ı,
// Opus 5.5 'low' 2040, 'medium' 2150 → mesaj başına ~%30 fazla token; dolar maliyeti
// ise token fiyatı %20 düştüğü için neredeyse aynı ($0.0424 → $0.0430).
// Fable 5.1 de parametresizken varsayılan 'high' ile çalışıyordu. Sohbet boyutundaki
// sorularda fark ölçülemeyecek kadar küçük çıktı (düşünmeyi zaten az kullanıyor);
// 'low' asıl olarak nadiren görülen aşırı uzun düşünmeleri sınırlıyor.
// Fable 5.2 (15.11.2026, aynı 'low', 3 soru): 5.1 1229 çıktı / 6,4 sn / $0.0668 → 5.2 1316 /
// 5,2 sn / $0.0570. Müşteriye mesaj başı ~%6 fazla token, bize %15 ucuz → çarpan 30 kaldı.
// Sonnet 5.5 (between_tools ile düşünmesiz): effort artık cevabın kapsamını ayarlıyor.
// Ölçüldü (aynı 3 soru): Sonnet 5 disabled 2352 token / ort 8,0 sn; 5.5 high 2550 /
// 6,9 sn, medium 2193 / 5,4 sn, low 2386 / 6,1 sn. Anthropic sohbet için medium/low
// öneriyor; medium en hızlısı ve token olarak Sonnet 5 ile aynı bantta. between_tools
// açıkken effort sohbet ortasında DEĞİŞTİRİLEMEZ (400) — sabit değer gönderiyoruz.
// Haiku 5.5: yeni tokenizer aynı metni ~%30 fazla sayıyor. Ölçüldü (aynı 3 soru):
// Haiku 4.5 1620 token / $0.0063 / 4,3 sn; 5.5 disabled 1999 / $0.0008 / 2,9 sn;
// 5.5 disabled + low 1721 / $0.0006 / 2,5 sn → 'low' ile müşterinin mesaj başı harcaması
// Haiku 4.5 ile aynı bantta (+%6) kalıyor, çarpan 1 değişmedi.
const CLAUDE_EFFORT = { opus: 'low', fable: 'low', sonnet: 'medium', haiku: 'low' };

// Gemini'de de düşünme ÜRÜN KARARI OLARAK KAPALI (Claude ile aynı gerekçe).
// Ölçüldü (aynı soru, üretim kod yolu): ayar gönderilmezse Flash 213, Pro 388
// düşünme token'ı yakıyor ve Google bunları ÇIKTI olarak faturalıyor.
//   Flash → thinkingBudget: 0 ile tamamen kapanıyor (fatura 260 → 55 token).
//   Pro   → kapatılamıyor ("Budget 0 is invalid. This model only works in
//           thinking mode"); en düşük seviye 'low' ile 388 → 164'e iniyor.
//           'minimal' iki modelde de 400 döner.
// 15.11.2026 Gemini 4 geçişi (3 soru, üretimdeki sistem mesajı):
//   Hydrogen → thinkingBudget: 0 düşünmeyi KAPATMIYOR (yine 375 düşünme token'ı),
//              'minimal' 400 ("not supported"); en düşük seviye 'low': 886 çıktı (285'i
//              düşünme), 3,6 sn/soru. 3.8 Flash budget 0 ile 716 / 4,7 sn idi → müşteriye
//              mesaj başı ~%22 fazla token. Token fiyatı koddaki 3.8 Flash liste fiyatıyla
//              aynı ($1.50/$7.50), çarpan 3 kaldı.
//   Carbon   → 'low'da düşünme 0: 673 çıktı, 6,8 sn/soru (Argon 729 / 9,9 sn), aynı fiyat.
const GEMINI_THINKING = {
  'gemini-flash': { thinkingLevel: 'low' },
  'gemini-pro':   { thinkingLevel: 'low' }
};

// Asiri pahali modeller ($10/$50 bandi) yalnizca yetki verilen hesaplarda acik —
// "kullandim, tokenim bitti" magduriyetini onlemek icin (kullanici belgesinde fableAccess / gpt6Access).
const RESTRICTED_MODELS = { fable: 'fableAccess', 'gpt-6': 'gpt6Access' };

const MODEL_NAMES = {
  haiku:         'Claude Haiku 5.5',
  sonnet:        'Claude Sonnet 5.5',
  opus:          'Claude Opus 5.5',
  fable:         'Claude Fable 5.2',
  'gemini-flash':'Gemini 4 Hydrogen',
  'gemini-pro':  'Gemini 4 Carbon',
  'gpt-5':       'GPT-6.1 Sol',
  'gpt-5.4':     'GPT-6.1 Terra',
  'gpt-5-mini':  'GPT-6 Luna',
  'gpt-6':       'GPT-6 Astra'
};

// Real provider pricing per token (USD) — for usage cost statistics.
const MODEL_PRICES = {
  // Haiku 5.5: 100k token'a kadar promptta $0.10/$0.50, üstünde $0.50/$2.50 (Haiku 4.5: $1/$5).
  haiku:          { input: 0.10 / 1e6, output: 0.50 / 1e6, longInput: 0.50 / 1e6, longOutput: 2.50 / 1e6, longAfter: 100000 },
  // Sonnet 5.5 — $2/$10; cache okuma 07.10.2026'dan beri girdinin 0.05'i ($0.10/M).
  sonnet:         { input: 2 / 1e6,    output: 10 / 1e6, cacheReadMult: 0.05 },
  // Opus 5.5: $4/$20 (Opus 5'te $5/$25); cache OKUMA girdi fiyatının 0.10'u değil 0.05'i ($0.20/M).
  opus:           { input: 4 / 1e6,    output: 20 / 1e6, cacheReadMult: 0.05 },
  // Fable 5.2 (resmi fiyat sayfası, 15.11.2026): $8/$40 (5.1'de $10/$50); cache OKUMA
  // girdi fiyatının 0.025'i ($0.20/M), 1 saatlik yazma 2 katı ($16/M).
  fable:          { input: 8 / 1e6,    output: 40 / 1e6, cacheReadMult: 0.025 },
  // Gemini 4 Hydrogen: düz $1.50/$7.50 (tanıtım dönemi yok; düşünme çıktıya dahil). Önceki
  // 3.8 Flash'ın 31.12'ye dek tanıtım fiyatı $0.75/$3.75 idi ama kod zaten liste fiyatı olan
  // bu değerle hesaplıyordu.
  'gemini-flash': { input: 1.50 / 1e6, output: 7.50 / 1e6 },
  // Gemini 4 Carbon (Argon ile birebir aynı tarife): 30.11.2026'ya dek $2/$10, 1 Aralık'tan
  // itibaren $4/$20 (düşünme çıktıya dahil, bağlam kademesi yok). Tam fiyat yazılı — gerçek
  // maliyet Kasım sonuna dek yarısı.
  // Ölçüldü (14.10, 3 soru, thinkingLevel low): Argon 907 çıktı + 0 düşünme tok, 14.7 sn; 3.1 Pro 642+514, 20.6 sn.
  'gemini-pro':   { input: 4 / 1e6,    output: 20 / 1e6 },
  // GPT-5.6 fiyatları OpenAI'ın resmi fiyat sayfasından teyit edildi (04.09.2026).
  // Üçünde de fiyat DÜŞMÜŞ — Luna'da %80: eskiden $1/$6 yazıyorduk, gerçeği $0.20/$1.20.
  // longAfter 272k = OpenAI'ın uzun bağlam kademesi; sadece devasa promptlarda devreye girer.
  // GPT-6 Sol / Luna (22.09.2026, resmi fiyat sayfasi): GPT-5.6 Sol / Luna'nin yarisi.
  // GPT-6.1 Sol (gpt-5 slotu) de ayni: $2/$10, uzun baglam $4/$15 (onbellekli girdi $0.10).
  'gpt-5':        { input: 2 / 1e6,    output: 10 / 1e6,   longInput: 4 / 1e6,     longOutput: 15 / 1e6, longAfter: 272000 },
  // GPT-6.1 Terra (gpt-5.4 slotu, 15.11.2026): $1/$5, uzun baglam $2/$7.50 (onbellekli girdi $0.05).
  // Olculdu (3 soru): 5.6 Terra 419 cikti / $0.0057 → 6.1 Terra 388 (103'u akil yurutme) / $0.0023.
  'gpt-5.4':      { input: 1 / 1e6,    output: 5 / 1e6,    longInput: 2 / 1e6,     longOutput: 7.50 / 1e6, longAfter: 272000 },
  'gpt-5-mini':   { input: 0.10 / 1e6, output: 0.50 / 1e6, longInput: 0.20 / 1e6,  longOutput: 0.75 / 1e6, longAfter: 272000 },
  // GPT-6 Astra — resmi fiyat: kisa baglam $10/$50, uzun baglam $20/$75.
  'gpt-6':        { input: 10 / 1e6,   output: 50 / 1e6,   longInput: 20 / 1e6,    longOutput: 75 / 1e6, longAfter: 272000 }
};

// Kredi = token × model çarpanı. Haiku 1 baz alınır; diğerleri o modelin Haiku'ya göre
// token başı tüketimidir (arayüzdeki 💰 rozeti ve "Haiku baz alınır" ipucu bunu gösterir).
// Ayarlar koleksiyonundaki 'model_multipliers' ile ezilebilir.
const DEFAULT_MULTIPLIERS = {
  haiku: 1.0, sonnet: 4.0, opus: 12.0, fable: 30.0,
  'gemini-flash': 5.3, 'gemini-pro': 7.0,
  'gpt-5': 4.4, 'gpt-5.4': 3.5, 'gpt-5-mini': 1.3, 'gpt-6': 35.0
};

// ── IMAGE GENERATION (Nano Banana 2.1) ──
// Pro'dan (gemini-3-pro-image-preview, ~$0.134/görsel) buraya geçildi: aynı işi
// ~yarı fiyata yapıyor, 4K destekliyor ve GA (Pro hâlâ preview'daydı).
// 11.10.2026: Nano Banana 2 (gemini-3.1-flash-image) → 2.1. Google 06.10'da 2.1'i GA yaptı ve
// 3.1-flash-image'ı kullanımdan kaldırma listesine aldı (kapanış tarihi yok). 2.1 daha gerçekçi,
// düzenlemede (fotoğraf + talimat) yalnızca isteneni değiştiriyor; görsel başına yarı maliyet.
const IMAGE_MODEL_ID   = 'gemini-nano-banana-2.1'; // Nano Banana 2.1 (override via settings 'image_model')
const IMAGE_MODEL_NAME = 'Nano Banana 2.1';
const DEFAULT_IMAGE_COST = 40000;   // flat credits per generated image — ayarlardaki 'image_credit_cost' ile ezilebilir
// Nano Banana 2.1 fiyatı ÇÖZÜNÜRLÜĞE GÖRE: görsel çıktısı $30/1M token (1K = 1120 token ≈ $0.0336,
// 2K = 1680 ≈ $0.0504) + düşünme/metin $7.50/1M + girdi $1.50/1M. Ölçüldü (11.10.2026, 1K):
// üretim 1518 çıktı + ~1126 düşünme ≈ $0.045; düzenleme 1149 girdi + 1443 çıktı + 478 düşünme
// ≈ $0.042. Eski Nano Banana 2 1K'da $0.087-0.097 idi. Üste yuvarlandı;
// imageSize değiştirilirse bu sabit de güncellenmeli.
const IMAGE_REAL_COST    = 0.05;    // ~$0.05 real cost per 1K image (for cost tracking)

async function getImageCost() {
  const v = parseInt(await settings.get('image_credit_cost'));
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_IMAGE_COST;
}

function providerOf(modelKey) { return PROVIDERS[modelKey] || 'claude'; }

function computeRealCost(modelKey, usage) {
  let p = MODEL_PRICES[modelKey] || MODEL_PRICES.sonnet;
  // Kademeli fiyatlı modeller (Gemini Pro): eşiği aşan promptlar yüksek tarifeden.
  const promptLen = (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0) + (usage.cache_read_input_tokens || 0);
  if (p.longAfter && promptLen > p.longAfter) {
    p = { ...p, input: p.longInput, output: p.longOutput };
  }
  const input      = usage.input_tokens || 0;
  const output     = usage.output_tokens || 0;
  const cacheWrite = usage.cache_creation_input_tokens || 0;
  const cacheRead  = usage.cache_read_input_tokens || 0;
  // Cache okuma normalde girdi fiyatının %10'u; Fable gibi indirimli
  // modellerde MODEL_PRICES içinde cacheReadMult ile ezilir.
  const cacheReadMult = p.cacheReadMult != null ? p.cacheReadMult : 0.10;
  return input * p.input
       + cacheWrite * p.input * 2.0     // 1 saatlik cache yazımı temel fiyatın 2 katı
       + cacheRead * p.input * cacheReadMult
       + output * p.output;
}

async function getMultipliers() {
  const stored = await settings.get('model_multipliers');
  const base = { ...DEFAULT_MULTIPLIERS };
  if (!stored) return base;
  try {
    const p = typeof stored === 'string' ? JSON.parse(stored) : stored;
    for (const k of Object.keys(base)) {
      if (Number(p[k]) >= 0.1) base[k] = Number(p[k]);
    }
    return base;
  } catch { return base; }
}

const DEFAULT_USER_RATE_LIMIT = 200;
const RATE_WINDOW_MS = 60 * 60 * 1000;

async function getUserRateLimit() {
  const stored = await settings.get('user_rate_limit');
  if (stored === null) return DEFAULT_USER_RATE_LIMIT;
  const parsed = parseInt(stored);
  return Number.isFinite(parsed) && parsed >= 10 ? parsed : DEFAULT_USER_RATE_LIMIT;
}

async function checkUserRateLimit(user) {
  const limit = await getUserRateLimit();
  const now = Date.now();
  const windowStart = user.rateLimitStart || 0;
  const windowAge = now - windowStart;
  let count, newStart;
  if (windowAge > RATE_WINDOW_MS) { count = 1; newStart = now; }
  else { count = (user.rateLimitCount || 0) + 1; newStart = windowStart; }
  if (count > limit) {
    const retryMinutes = Math.ceil((RATE_WINDOW_MS - windowAge) / 60000);
    return { allowed: false, count: count - 1, limit, retryMinutes };
  }
  await db.update(user.id, { rateLimitCount: count, rateLimitStart: newStart });
  return { allowed: true, count, limit };
}

// ── SINGLE SHARED TOKEN BALANCE (with legacy migration) ──
// Tokens are now ONE shared pool used by every model (Claude + Gemini together).
// Old accounts had per-provider balances { claude, gemini }; merge them into one.
// `balanceMerged` marks an account that's already on the new single-pool fields.
function getBalance(user) {
  if (user.balanceMerged) return user.tokenBalance || 0;
  if (user.balances && typeof user.balances === 'object') {
    return (user.balances.claude || 0) + (user.balances.gemini || 0);
  }
  return user.tokenBalance || 0;
}
function getPlanExpiry(user) {
  if (user.balanceMerged) return user.planExpiry || null;
  if (user.planExpiry && typeof user.planExpiry === 'object') {
    const c = user.planExpiry.claude ? Date.parse(user.planExpiry.claude) : 0;
    const g = user.planExpiry.gemini ? Date.parse(user.planExpiry.gemini) : 0;
    const m = Math.max(c, g);
    return m ? new Date(m).toISOString() : null;
  }
  return (typeof user.planExpiry === 'string' ? user.planExpiry : null) || user.monthlyPlanExpiresAt || null;
}

async function getAnthropic() {
  const dbKey = await settings.get('anthropic_api_key');
  const apiKey = dbKey || process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY ayarlanmamış');
  return new Anthropic({ apiKey });
}
async function getGemini() {
  const dbKey = await settings.get('gemini_api_key');
  const apiKey = dbKey || process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('GEMINI_API_KEY ayarlanmamış');
  return new GoogleGenerativeAI(apiKey);
}
async function getOpenAI() {
  const dbKey = await settings.get('openai_api_key');
  const apiKey = dbKey || process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error('OPENAI_API_KEY ayarlanmamış');
  return new OpenAI({ apiKey });
}

// ── File handling helpers (unchanged) ─────────
const MAX_FILE_CHARS = 500000;
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];

function capText(raw) {
  if (raw.length <= MAX_FILE_CHARS) return raw;
  return raw.slice(0, MAX_FILE_CHARS) +
    `\n\n[... DOSYA ÇOK UZUN — ilk ${MAX_FILE_CHARS.toLocaleString('tr-TR')} karakter alındı, geri kalanı kesildi ...]`;
}
function fixFilename(name) {
  try { return Buffer.from(name, 'latin1').toString('utf8'); } catch { return name; }
}
function smartDecode(buf) {
  if (buf.length === 0) return '';
  if (buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) return buf.subarray(3).toString('utf8');
  if (buf[0] === 0xFF && buf[1] === 0xFE) return iconv.decode(buf.subarray(2), 'utf16-le');
  if (buf[0] === 0xFE && buf[1] === 0xFF) return iconv.decode(buf.subarray(2), 'utf16-be');
  const sample = buf.subarray(0, 2000);
  let evenNulls = 0, oddNulls = 0;
  for (let i = 0; i < sample.length; i++) if (sample[i] === 0) (i % 2 === 0 ? evenNulls++ : oddNulls++);
  const half = sample.length / 2;
  if (oddNulls > half * 0.6) return iconv.decode(buf, 'utf16-le');
  if (evenNulls > half * 0.6) return iconv.decode(buf, 'utf16-be');
  const asUtf8 = buf.toString('utf8');
  if (!asUtf8.includes('�')) return asUtf8;
  return iconv.decode(buf, 'win1254');
}
const TEXT_EXTS = ['.txt', '.md', '.csv', '.json', '.html', '.css', '.js', '.ts', '.jsx', '.tsx', '.py', '.go', '.rs', '.rb', '.java', '.c', '.cpp', '.h', '.sh', '.yml', '.yaml', '.xml', '.log', '.ini', '.toml', '.sql'];

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => cb(null, true)
});

function extractZip(buf) {
  const SKIP_DIRS = ['node_modules/', '.git/', 'dist/', 'build/', '.next/', '__pycache__/', '.cache/', 'vendor/'];
  const zip = new AdmZip(buf);
  const entries = zip.getEntries();
  let combined = '', fileCount = 0, skipped = 0, truncated = false;
  if (entries.length > 5000) throw new Error('Arşivde çok fazla dosya var');
  for (const entry of entries) {
    if (entry.isDirectory) continue;
    // Bildirilen boyut büyükse hiç açma (sıkıştırma bombası belleği şişirmesin)
    if (!(entry.header && entry.header.size > 0 && entry.header.size <= 500000)) { skipped++; continue; }
    const name = entry.entryName;
    if (SKIP_DIRS.some(d => name.includes(d)) || name.split('/').pop().startsWith('.')) { skipped++; continue; }
    const lower = name.toLowerCase();
    const ext = lower.slice(lower.lastIndexOf('.'));
    const isImage = ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.ico', '.svg'].includes(ext);
    const isBinary = ['.exe', '.dll', '.zip', '.tar', '.gz', '.rar', '.7z', '.mp3', '.mp4', '.mov', '.avi', '.pdf', '.woff', '.woff2', '.ttf', '.eot', '.class', '.o', '.so', '.dylib', '.bin', '.dat', '.db', '.sqlite'].includes(ext);
    if (isImage || isBinary) { skipped++; continue; }
    const data = entry.getData();
    if (data.length > 500000) { skipped++; continue; }
    const text = smartDecode(data);
    const sample = text.slice(0, 2000);
    let bad = 0;
    for (let i = 0; i < sample.length; i++) {
      const c = sample.charCodeAt(i);
      if (c === 0xFFFD || c === 0 || (c < 9) || (c > 13 && c < 32)) bad++;
    }
    if (sample.length && bad / sample.length > 0.05) { skipped++; continue; }
    if (!text.trim()) continue;
    const block = `\n\n===== DOSYA: ${name} =====\n${text}`;
    if (combined.length + block.length > MAX_FILE_CHARS) { truncated = true; break; }
    combined += block; fileCount++;
  }
  let header = `[ZIP arşivi: ${fileCount} metin dosyası okundu` +
    (skipped ? `, ${skipped} dosya atlandı (resim/binary/büyük)` : '') + ']';
  if (truncated) header += '\n[NOT: Arşiv çok büyük, bir kısmı kesildi]';
  return { text: header + combined, fileCount };
}

async function uploadFile(req, res) {
  if (!req.file) return res.status(400).json({ error: 'Dosya yüklenmedi' });
  const f = req.file;
  const filename = fixFilename(f.originalname);
  const lowerName = filename.toLowerCase();
  const ext = lowerName.slice(lowerName.lastIndexOf('.'));
  try {
    if (IMAGE_TYPES.includes(f.mimetype)) {
      return res.json({ kind: 'image', mediaType: f.mimetype, data: f.buffer.toString('base64'), filename, size: f.size });
    }
    if (f.mimetype === 'application/pdf' || ext === '.pdf') {
      const pdfParse = require('pdf-parse');
      const data = await pdfParse(f.buffer);
      return res.json({ kind: 'text', text: capText(data.text.trim()), filename, pages: data.numpages });
    }
    if (TEXT_EXTS.includes(ext) || f.mimetype.startsWith('text/')) {
      return res.json({ kind: 'text', text: capText(smartDecode(f.buffer)), filename });
    }
    if (ext === '.zip' || f.mimetype === 'application/zip' || f.mimetype === 'application/x-zip-compressed') {
      try {
        const { text, fileCount } = extractZip(f.buffer);
        if (fileCount === 0) return res.status(400).json({ error: 'ZIP içinde okunabilir metin dosyası bulunamadı.' });
        return res.json({ kind: 'text', text: capText(text), filename, pages: fileCount });
      } catch (err) { return res.status(400).json({ error: 'ZIP açılamadı: ' + err.message }); }
    }
    // Word/Excel/PowerPoint tarayıcıda (chat.js attachDocument) metne çevrilir; buraya ancak
    // sayfa eski sürümdeyse ya da JSZip yüklenemediyse düşer.
    const OFFICE_EXTS = ['.docx', '.docm', '.xlsx', '.xlsm', '.pptx', '.pptm'];
    const OLD_OFFICE_EXTS = ['.doc', '.xls', '.ppt', '.odt', '.ods', '.odp'];
    if (OFFICE_EXTS.includes(ext)) {
      return res.status(400).json({ error: 'Sayfayı yenileyip (Ctrl+F5) tekrar deneyin. Olmazsa dosyayı PDF olarak kaydedip yükleyin.' });
    }
    if (OLD_OFFICE_EXTS.includes(ext)) {
      return res.status(400).json({ error: 'Bu eski biçim okunamıyor. Dosyayı açıp "Farklı Kaydet" ile .docx / .xlsx / .pptx ya da PDF olarak kaydedin.' });
    }
    const decoded = smartDecode(f.buffer);
    const sample = decoded.slice(0, 8000);
    let suspicious = 0;
    for (let i = 0; i < sample.length; i++) {
      const c = sample.charCodeAt(i);
      if (c === 0xFFFD || c === 0 || (c < 9) || (c > 13 && c < 32)) suspicious++;
    }
    if ((sample.length ? suspicious / sample.length : 1) < 0.05 && decoded.trim().length > 0) {
      return res.json({ kind: 'text', text: capText(decoded), filename });
    }
    return res.status(400).json({ error: `Bu dosya türü okunamadı. Desteklenenler: resim, PDF, Word, Excel, PowerPoint, metin ve kod dosyaları.` });
  } catch (err) {
    res.status(400).json({ error: 'Dosya okunamadı: ' + err.message });
  }
}

// Sohbet geçmişi SUNUCUDA TUTULMAZ (23.10.2026): sohbetler müşterinin tarayıcısında
// (IndexedDB) durur, istemci her mesajda sohbetin SON mesajlarını (HISTORY_TAIL) ve
// sohbetteki toplam mesaj sayısını gönderir. Kademeli pencere toplam sayıya göre
// hesaplandığı için önbellek dostu davranış eskisiyle aynı kalır.
const HISTORY_TAIL = 40;   // en geniş pencere (Claude 32) + pay
function windowHistory(rawHistory, rawTotal, provider) {
  // Cache-dostu KADEMELİ pencere: pencere başlangıcı her mesajda kaymaz, STEP'lik
  // adımlarla ilerler. Böylece prompt'un başı turlar boyunca bayt-bayt aynı kalır ve
  // sağlayıcı önbellekleri (Anthropic/Gemini/OpenAI prefix cache) tutmaya devam eder.
  // Eski slice(-N) kayan penceresi 22 mesajı aşan sohbetlerde her turda tüm geçmişi
  // cache-write fiyatından yeniden yazdırıyordu (kullanıcı görmez, maliyeti biz öderiz).
  const WINDOWS = {
    claude: { max: 32, step: 16 },   // geçmiş cache'ten ~0.1x geldiği için geniş
    gemini: { max: 21, step: 10 },
    openai: { max: 24, step: 12 }
  };
  const { max: winMax, step: winStep } = WINDOWS[provider] || WINDOWS.claude;
  const tail = Array.isArray(rawHistory) ? rawHistory.slice(-HISTORY_TAIL) : [];
  const total = Math.max(tail.length, Math.min(1000000, parseInt(rawTotal) || 0));
  const winStart = total <= winMax ? 0 : Math.ceil((total - winMax) / winStep) * winStep;
  const offset = total - tail.length;               // kuyruğun sohbetteki başlangıç sırası
  const out = [];
  for (const m of tail.slice(Math.max(0, winStart - offset))) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
    let c = typeof m.content === 'string' ? m.content : '';
    if (m.role === 'assistant') {
      if (c.startsWith('data:image') || c.startsWith('img:')) c = '[oluşturulan görsel]'; // görsel verisi metin modeline gitmesin
      else if (c.startsWith('vid:') || c.startsWith('vid-')) c = '[oluşturulan video]';
    }
    if (!c.trim()) continue;
    const model = (m.role === 'assistant' && typeof m.model === 'string' && MODEL_NAMES[m.model]) ? m.model : null;
    const prev = out[out.length - 1];
    // Sağlayıcılar art arda aynı rolü sevmez (Gemini hata verir) → birleştir
    if (prev && prev.role === m.role) { prev.content += '\n\n' + c; if (model) prev.model = model; continue; }
    out.push({ role: m.role, content: c, model });
  }
  while (out.length && out[0].role !== 'user') out.shift();                     // geçmiş kullanıcıyla başlamalı
  while (out.length && out[out.length - 1].role !== 'assistant') out.pop();      // yeni mesaj kullanıcıdan geliyor
  return out;
}

// ── /api/chat — STREAMING (Claude + Gemini) ───
async function chat(req, res) {
  const { message, model: modelKey = 'haiku', attachments = [], history = [], historyTotal = 0 } = req.body;

  if (!message?.trim()) return res.status(400).json({ error: 'Mesaj boş olamaz' });
  if (message.length > MAX_MSG_LENGTH) {
    return res.status(400).json({ error: `Mesaj çok uzun (en fazla ${MAX_MSG_LENGTH} karakter)` });
  }
  if (!MODELS[modelKey]) return res.status(400).json({ error: 'Geçersiz model' });

  const provider = providerOf(modelKey);
  const modelId = MODELS[modelKey];
  const modelName = MODEL_NAMES[modelKey] || 'AI';

  let user = await db.findById(req.user.id);
  if (!user) return res.status(404).json({ error: 'Kullanıcı bulunamadı' });
  if (user.banned) return res.status(403).json({ error: 'Hesabınız askıya alındı.' });

  // Kisitli modeller (Fable, GPT-6 Astra) — yetkisiz hesapta reddet
  const accessField = RESTRICTED_MODELS[modelKey];
  if (accessField && !user[accessField]) {
    return res.status(403).json({
      error: (MODEL_NAMES[modelKey] || modelKey) + ' kullanmak için yetki gerekiyor. Lütfen bizimle iletişime geçip yetki talep edin.',
      code: 'NO_MODEL_ACCESS'
    });
  }

  // Monthly plan expiry → reset the shared balance when the plan ends
  let planExpiry = getPlanExpiry(user);
  let balance = getBalance(user);
  if (planExpiry && new Date(planExpiry) < new Date()) {
    balance = 0;
    planExpiry = null;
    user = await db.update(user.id, { tokenBalance: 0, planExpiry: null, balanceMerged: true });
  }

  // Access check — does the user have any token balance?
  if (balance <= 0) {
    return res.status(403).json({
      error: 'Tokeniniz yok. Devam etmek için Bakiye Yükle sayfasından bakiye yükleyin.',
      code: 'NO_BALANCE'
    });
  }

  const rate = await checkUserRateLimit(user);
  if (!rate.allowed) {
    return res.status(429).json({ error: `Saatlik mesaj limitiniz doldu (${rate.limit}/saat). ${rate.retryMinutes} dakika sonra tekrar deneyin.` });
  }

  // Build user message (text + images)
  const textAttachments = attachments.filter(a => a.kind === 'text');
  const imageAttachments = attachments.filter(a => a.kind === 'image');
  let userText = message.trim();
  if (textAttachments.length) {
    userText = textAttachments.map(a => `[Ek dosya: ${a.filename}]\n---\n${a.text}\n---`).join('\n\n') + `\n\n${userText}`;
  }

  const windowed = windowHistory(history, historyTotal, provider);
  const historyRaw = windowed.map(m => ({ role: m.role, content: m.content }));

  // ── SSE setup ──
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('X-Accel-Buffering', 'no');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
  const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);

  let fullReply = '';
  let usage = { input_tokens: 0, output_tokens: 0 };
  let aborted = false;
  let anthropicStream = null;
  let openaiAbort = null;
  req.on('close', () => {
    if (!aborted) {
      aborted = true;
      try { anthropicStream?.controller?.abort?.(); } catch {}
      try { openaiAbort?.abort?.(); } catch {}
    }
  });

  const bugun = new Date().toLocaleDateString('tr-TR', {
    timeZone: 'Europe/Istanbul', weekday: 'long', year: 'numeric', month: 'long', day: 'numeric'
  });
  const LENGTH_INSTRUCTION = {
    short:  'Cevapları kısa, net ve öz tut; gereksiz açıklama ve tekrar yapma.',
    medium: 'Cevapları dengeli uzunlukta tut — ne gereksiz kısa ne aşırı uzun.',
    long:   'Konuyu detaylı, kapsamlı ve gerektiğinde örneklerle açıkla.'
  };
  const lenInstruction = LENGTH_INSTRUCTION[user.responseLength] || LENGTH_INSTRUCTION.short;

  let sysPrompt = `Bugünün gerçek tarihi: ${bugun}. Tarih, yıl veya "şu an hangi yıldayız" gibi sorularda KESİNLİKLE bu bilgiyi kullan; eğitim verindeki tarihi değil. Sen ${modelName} modelisin. Hangi yapay zeka modeli olduğun sorulduğunda açıkça "${modelName}" olduğunu belirt. ${lenInstruction} Uygun olduğunda kodları code block içinde formatla. Türkçe konuşan kullanıcılara Türkçe yanıt ver.`;

  // Düşünme kapalıyken model bazen iç etiketleri görünür cevaba sızdırabiliyor.
  // Kural bilinçli olarak GENEL: etiketi adıyla anmak ya da "düşünme" demek
  // sızıntıyı azaltmıyor, artırıyor.
  if (THINKING_OFF[modelKey]) {
    sysPrompt += ' Cevabında dahili veya sistem XML etiketleri kullanma.';
  }

  // Sohbet ortasında model değiştirildiyse yeni model önceki cevapları kendi cevabı sanıp
  // "önceki yanıtımda yanlış söyledim, özür dilerim" diyordu (ölçüldü: GPT-6.1 Sol 4/4).
  // Pencerede başka metin modelinin cevabı varsa bunu açıkça söyle.
  const otherModels = [...new Set(windowed
    .filter(m => m.role === 'assistant' && m.model && m.model !== modelKey && MODEL_NAMES[m.model])
    .map(m => MODEL_NAMES[m.model]))];
  if (otherModels.length) {
    sysPrompt += ` Bu sohbetteki önceki asistan mesajlarının bir kısmını başka yapay zeka modelleri (${otherModels.join(', ')}) yazdı; o mesajları sen yazmadın. Onlardaki kimlik bilgilerini kendi hatan sayma, bunun için özür dileme.`;
  }

  // Active persona (saved custom system prompt) — applied if the user selected one
  if (user.activePersona) {
    const persona = (user.personas || []).find(p => p.id === user.activePersona);
    if (persona && persona.prompt) {
      sysPrompt += `\n\nKullanıcının kişiselleştirilmiş talimatı ("${persona.name}"): ${persona.prompt}`;
    }
  }

  try {
    if (provider === 'claude') {
      // ---- CLAUDE ----
      const anthropic = await getAnthropic();
      const history = historyRaw.map(m => ({ role: m.role, content: m.content }));
      if (history.length > 0) {
        const last = history[history.length - 1];
        if (typeof last.content === 'string' && last.content) {
          last.content = [{ type: 'text', text: last.content, cache_control: { type: 'ephemeral', ttl: '1h' } }];
        }
      }
      const userContent = [
        ...imageAttachments.map(a => ({ type: 'image', source: { type: 'base64', media_type: a.mediaType, data: a.data } })),
        { type: 'text', text: userText }
      ];
      const messages = [...history, { role: 'user', content: userContent.length === 1 ? userText : userContent }];

      const claudeReq = { model: modelId, max_tokens: 8192, system: sysPrompt, messages };
      if (THINKING_OFF[modelKey]) claudeReq.thinking = THINKING_OFF[modelKey];
      if (CLAUDE_EFFORT[modelKey]) claudeReq.output_config = { effort: CLAUDE_EFFORT[modelKey] };
      anthropicStream = anthropic.messages.stream(claudeReq);
      try {
        for await (const event of anthropicStream) {
          if (aborted) break;
          if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
            fullReply += event.delta.text;
            send({ type: 'chunk', text: event.delta.text });
          }
        }
      } catch (err) { if (!aborted) throw err; }
      if (!aborted) {
        try { const fm = await anthropicStream.finalMessage(); usage = fm.usage || usage; } catch {}
      }
    } else if (provider === 'gemini') {
      // ---- GEMINI ----
      const genAI = await getGemini();
      const gThinking = GEMINI_THINKING[modelKey];
      const gModel = genAI.getGenerativeModel({
        model: modelId,
        systemInstruction: sysPrompt,
        ...(gThinking ? { generationConfig: { thinkingConfig: gThinking } } : {})
      });
      const geminiHistory = historyRaw.map(m => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.content || '' }]
      }));
      const userParts = [
        ...imageAttachments.map(a => ({ inlineData: { mimeType: a.mediaType, data: a.data } })),
        { text: userText }
      ];
      const chatSession = gModel.startChat({ history: geminiHistory });
      const result = await chatSession.sendMessageStream(userParts);
      try {
        for await (const chunk of result.stream) {
          if (aborted) break;
          const t = chunk.text();
          if (t) { fullReply += t; send({ type: 'chunk', text: t }); }
        }
      } catch (err) { if (!aborted) throw err; }
      try {
        const resp = await result.response;
        const um = resp.usageMetadata || {};
        // Gemini auto-caches the repeated prefix (system + history). Don't charge the
        // user for cached tokens — mirrors Claude, where cached input is excluded from
        // the credit calc. If caching didn't kick in, cached = 0 → behaviour unchanged.
        const prompt = um.promptTokenCount || 0;
        const cached = um.cachedContentTokenCount || 0;
        usage = {
          input_tokens: Math.max(0, prompt - cached),
          // Düşünme token'ları Google tarafından ÇIKTI olarak faturalanır ama
          // candidatesTokenCount'a DAHİL DEĞİLDİR. Sayılmazsa aradaki farkı biz
          // öderiz (ölçüm: Pro'da 9 yerine 397 token faturalanıyordu).
          output_tokens: (um.candidatesTokenCount || 0) + (um.thoughtsTokenCount || 0),
          cache_read_input_tokens: cached
        };
      } catch {}
    } else {
      // ---- OPENAI (GPT) ----
      const openai = await getOpenAI();
      openaiAbort = new AbortController();
      const oaMessages = [
        { role: 'system', content: sysPrompt },
        ...historyRaw.map(m => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content || '' }))
      ];
      if (imageAttachments.length) {
        oaMessages.push({ role: 'user', content: [
          { type: 'text', text: userText },
          ...imageAttachments.map(a => ({ type: 'image_url', image_url: { url: `data:${a.mediaType};base64,${a.data}` } }))
        ] });
      } else {
        oaMessages.push({ role: 'user', content: userText });
      }
      try {
        const stream = await openai.chat.completions.create(
          { model: modelId, messages: oaMessages, stream: true, stream_options: { include_usage: true } },
          { signal: openaiAbort.signal }
        );
        for await (const chunk of stream) {
          if (aborted) break;
          const delta = chunk.choices?.[0]?.delta?.content;
          if (delta) { fullReply += delta; send({ type: 'chunk', text: delta }); }
          if (chunk.usage) {
            const prompt = chunk.usage.prompt_tokens || 0;
            // OpenAI otomatik prompt cache: cache'lenen kısım indirimli faturalanıyor.
            // Aynı indirimi kullanıcının kredisine de yansıt (cache'li token yarım sayılır);
            // uzun sohbette GPT kullanıcısının tokeni daha uzun gider.
            const cached = chunk.usage.prompt_tokens_details?.cached_tokens || 0;
            usage = {
              input_tokens: Math.max(0, prompt - cached) + Math.ceil(cached / 2),
              output_tokens: chunk.usage.completion_tokens || 0
            };
          }
        }
      } catch (err) { if (!aborted) throw err; }
    }

    // Boş yanıt: model metin üretmedi (içerik politikası reddi, güvenlik filtresi vb.).
    // Girdi sağlayıcıda İŞLENDİĞİ için API yine de faturalar → sağlayıcıdan GERÇEK usage
    // geldiyse normal şekilde ücretlendir.
    // Gerçek usage yoksa (iptal, modele hiç ulaşmadan kopma) ASLA tahminle ücret kesme —
    // 500k karakterlik bir dosyanın tahmini, hiç faturalanmamış bir istekte bakiyeyi boşaltır.
    const emptyReply = fullReply.length === 0;
    if (emptyReply && (aborted || !(usage.input_tokens > 0))) {
      if (!aborted) {
        send({ type: 'error', error: 'Yanıt alınamadı. Bu mesaj için bakiyenizden düşülmedi, lütfen tekrar deneyin.' });
      }
      try { res.end(); } catch {}
      return;
    }

    // Estimate tokens only when the request COMPLETED but the provider returned no
    // usage. Never estimate on an aborted request — the text-length guess can be huge
    // (e.g. a big file) and would wrongly drain the balance for an answer that never
    // fully arrived. Aborted + no real usage → totalTokens stays 0 → no charge.
    if (usage.input_tokens === 0 && !aborted) {
      usage.input_tokens = Math.ceil((userText.length + historyRaw.reduce((s, m) => s + (m.content?.length || 0), 0)) / 4);
      usage.output_tokens = Math.ceil(fullReply.length / 4);
    }

    const inputTokens  = usage.input_tokens  || 0;
    const outputTokens = usage.output_tokens || 0;
    const totalTokens  = inputTokens + outputTokens;
    const multipliers  = await getMultipliers();
    const multiplier   = multipliers[modelKey] || 1.0;
    const creditCost   = Math.ceil(totalTokens * multiplier);
    const realCost     = computeRealCost(modelKey, usage);

    const today  = new Date().toISOString().split('T')[0];
    const cutoff = new Date(Date.now() - 30 * 86400000).toISOString().split('T')[0];
    const provKey = 'realCost' + provider.charAt(0).toUpperCase() + provider.slice(1);

    let updated;
    if (user.balanceMerged && user.totalRealCost != null) {
      // Atomik düşüm ($inc): aynı anda gelen iki mesaj birbirinin bakiye/sayaç
      // yazımını ezemez. Eski oku→yaz yolu yarışta bir mesajı bedavaya getiriyordu.
      const oldDays = Object.keys(user.dailyUsage || {}).filter(k => k < cutoff);
      updated = await db.chargeUsage(user.id, creditCost, {
        totalInputTokens:  inputTokens,
        totalOutputTokens: outputTokens,
        totalTokensUsed:   totalTokens,
        totalCreditsUsed:  creditCost,
        totalRealCost:     realCost,
        [provKey]:         realCost,
        ['creditsByModel.' + modelKey]: creditCost,
        ['dailyUsage.' + today]:        creditCost
      }, { planExpiry }, oldDays.map(k => 'dailyUsage.' + k));
    } else {
      // Legacy hesap (eski balances{} şekli / totalRealCost yok): tek seferlik eski
      // yolla birleştir; sonraki mesajlardan itibaren üstteki atomik yol çalışır.
      const dailyUsage = { ...(user.dailyUsage || {}) };
      dailyUsage[today] = (dailyUsage[today] || 0) + creditCost;
      Object.keys(dailyUsage).forEach(k => { if (k < cutoff) delete dailyUsage[k]; });
      const prevReal = (user.totalRealCost != null) ? user.totalRealCost
        : ((user.totalInputTokens || 0) * MODEL_PRICES.sonnet.input + (user.totalOutputTokens || 0) * MODEL_PRICES.sonnet.output);
      const creditsByModel = { ...(user.creditsByModel || {}) };
      creditsByModel[modelKey] = (creditsByModel[modelKey] || 0) + creditCost;
      updated = await db.update(user.id, {
        tokenBalance:      Math.max(0, getBalance(user) - creditCost),
        balanceMerged:     true,
        planExpiry,
        creditsByModel,
        totalInputTokens:  (user.totalInputTokens  || 0) + inputTokens,
        totalOutputTokens: (user.totalOutputTokens || 0) + outputTokens,
        totalTokensUsed:   (user.totalTokensUsed   || 0) + totalTokens,
        totalCreditsUsed:  (user.totalCreditsUsed  || 0) + creditCost,
        totalRealCost:     prevReal + realCost,
        [provKey]:         (user[provKey] || 0) + realCost,
        dailyUsage
      });
    }

    // Kalıcı harcama logu (usage koleksiyonu) — bakiye erimesi kimden, hangi modelden?
    if (creditCost > 0) {
      usageModel.record({
        userId: user.id, email: user.email, name: user.name,
        model: modelKey, provider, credits: creditCost, realCost,
        // Boş yanıt = ücretlendi ama kullanıcı cevap almadı; tekrar tekrar reddedilen
        // istekler ayırt edilebilsin.
        ...(emptyReply ? { empty: true } : {})
      }).catch(() => {});
    }

    // Sohbet KAYDEDİLMEZ: mesaj + cevap yalnız istemcinin cihazındaki depoya yazılır.
    if (aborted) { try { res.end(); } catch {} return; }
    if (emptyReply) {
      // Ücret kesildi ama gösterilecek cevap yok → 'done' yerine açıklayıcı uyarı.
      // Aynı isteği körü körüne tekrarlamasın diye ifadeyi değiştirmesi söyleniyor.
      send({
        type: 'error',
        error: 'Yapay zeka bu isteğe yanıt üretmedi — genellikle içerik politikası gereği reddedilen isteklerde olur. İsteğiniz yapay zekaya iletilip işlendiği için bu mesaj ücretlendirildi. Aynı isteği tekrar göndermek yerine ifadenizi değiştirerek deneyin.',
        tokenBalance: updated.tokenBalance
      });
      res.end();
      return;
    }
    send({ type: 'done', tokenBalance: updated.tokenBalance, credits: creditCost, model: modelKey, provider });
    res.end();
  } catch (err) {
    if (aborted) { try { res.end(); } catch {} return; }
    console.error(`${provider} stream error:`, err.status || '', err.message);
    // Map known errors to clean Turkish messages (never expose raw API/org details)
    let msg = 'Yapay zeka servisi şu an kullanılamıyor. Lütfen birazdan tekrar deneyin.';
    const status = err.status || err.statusCode;
    if (status === 429) {
      msg = 'Şu an yoğunluk var, lütfen birkaç saniye sonra tekrar deneyin.';
    } else if (status === 529 || status === 503) {
      msg = 'Yapay zeka servisi şu an aşırı yoğun. Birkaç saniye sonra tekrar deneyin.';
    } else if (status === 400 && /too long|context|maximum|prompt is too/i.test(err.message || '')) {
      msg = 'Mesaj veya dosya çok uzun. Lütfen kısaltıp tekrar deneyin.';
    }
    try { send({ type: 'error', error: msg }); res.end(); } catch {}
  }
}

// Misafire/kullaniciya acik model bilgisi: carpanlar (Haiku = 1) + gorsel kredisi.
async function getModels(req, res) {
  res.json({ multipliers: await getMultipliers(), imageCost: await getImageCost(), imageModel: IMAGE_MODEL_NAME });
}

// ── IMAGE GENERATION endpoint (flat per-image credit cost) ──
async function generateImage(req, res) {
  const { message, inputImage = null } = req.body;
  if (!message?.trim()) return res.status(400).json({ error: 'Görsel açıklaması boş olamaz' });
  if (message.length > MAX_MSG_LENGTH) {
    return res.status(400).json({ error: `Açıklama çok uzun (en fazla ${MAX_MSG_LENGTH} karakter)` });
  }

  let user = await db.findById(req.user.id);
  if (!user) return res.status(404).json({ error: 'Kullanıcı bulunamadı' });
  if (user.banned) return res.status(403).json({ error: 'Hesabınız askıya alındı.' });

  let planExpiry = getPlanExpiry(user);
  let balance = getBalance(user);
  if (planExpiry && new Date(planExpiry) < new Date()) {
    balance = 0; planExpiry = null;
    user = await db.update(user.id, { tokenBalance: 0, planExpiry: null, balanceMerged: true });
  }

  const cost = await getImageCost();
  if (balance < cost) {
    return res.status(403).json({
      error: balance <= 0
        ? 'Token bakiyeniz yok. Bakiye yüklemek için Bakiye Yükle sayfasına gidin.'
        : `Görsel oluşturmak için en az ${cost.toLocaleString('tr-TR')} token gerekir (bakiyeniz: ${balance.toLocaleString('tr-TR')}).`,
      code: balance <= 0 ? 'NO_BALANCE' : 'LOW_BALANCE'
    });
  }

  const rate = await checkUserRateLimit(user);
  if (!rate.allowed) {
    return res.status(429).json({ error: `Saatlik mesaj limitiniz doldu (${rate.limit}/saat). ${rate.retryMinutes} dakika sonra tekrar deneyin.` });
  }

  const prompt = message.trim();

  // Iterative editing: base image = an image the user just attached, or the LAST
  // generated image of this chat. Sohbetler cihazda durduğu için ikisini de istemci
  // gönderir (inputImage). So "köpek ekle" edits the same cat instead of creating a
  // random new image. We do NOT inject previous TEXT into the prompt (that leaked
  // stray text into images).
  let baseImage = null;
  if (inputImage && typeof inputImage.data === 'string' && inputImage.data) {
    const mt = String(inputImage.mediaType || '');
    if (!/^image\/(png|jpeg|webp|gif)$/.test(mt)) return res.status(400).json({ error: 'Görsel PNG, JPG veya WEBP olmalı' });
    baseImage = { mimeType: mt, data: inputImage.data };
  }

  // Görsel SAKLANMAZ: JPEG'e sıkıştırılıp doğrudan istemciye döner, cihazında saklanır.
  let displaySrc = null;
  try {
    const genAI = await getGemini();
    const imageModelId = (await settings.get('image_model')) || IMAGE_MODEL_ID;
    const gModel = genAI.getGenerativeModel({
      model: imageModelId,
      // Görsel parçasını zorla + 1K çözünürlük. Nano Banana 2.1'de fiyat çözünürlüğe
      // göre değişiyor: 1K ≈ $0.045, 2K ≈ $0.06 (düşünme dahil).
      // Sohbette görseller zaten 520px'e sığdırıldığı için 1K yeterli.
      generationConfig: { responseModalities: ['Text', 'Image'], imageConfig: { imageSize: '1K' } }
    });
    const promptParts = baseImage
      ? [{ inlineData: { mimeType: baseImage.mimeType, data: baseImage.data } }, { text: prompt }]
      : prompt;
    const result = await gModel.generateContent(promptParts);
    const parts = result?.response?.candidates?.[0]?.content?.parts || [];
    const imgPart = parts.find(p => p.inlineData && p.inlineData.data);
    if (!imgPart) {
      const textPart = parts.find(p => p.text)?.text;
      return res.status(422).json({
        error: textPart ? `Görsel üretilemedi: ${textPart.slice(0, 200)}` : 'Görsel üretilemedi. Farklı bir açıklama deneyin.'
      });
    }
    const mime = imgPart.inlineData.mimeType || 'image/png';
    const b64 = imgPart.inlineData.data;
    // JPEG'e çevir (cihazda az yer tutsun, yanıt Vercel'in 4.5 MB sınırına sığsın);
    // çeviri başarısızsa orijinal gider — üretim depolama yüzünden asla bozulmaz.
    displaySrc = `data:${mime};base64,${b64}`;
    const raw = Buffer.from(b64, 'base64');
    const jpeg = await imageStore.toJpeg(raw);          // başarısızsa aynı tamponu döndürür
    if (jpeg && jpeg !== raw && jpeg.length) displaySrc = `data:image/jpeg;base64,${jpeg.toString('base64')}`;
  } catch (err) {
    console.error('image gen error:', err.status || '', err.message);
    let msg = 'Görsel servisi şu an kullanılamıyor. Lütfen birazdan tekrar deneyin.';
    const status = err.status || err.statusCode;
    if (status === 429) msg = 'Şu an yoğunluk var, birkaç saniye sonra tekrar deneyin.';
    return res.status(502).json({ error: msg });
  }

  // Flat deduction from the single shared balance
  const creditCost = cost;
  const today  = new Date().toISOString().split('T')[0];
  const cutoff = new Date(Date.now() - 30 * 86400000).toISOString().split('T')[0];

  let updated;
  if (user.balanceMerged && user.totalRealCost != null) {
    // Atomik düşüm (chat ile aynı gerekçe — yarışta bedava görsel olmasın)
    const oldDays = Object.keys(user.dailyUsage || {}).filter(k => k < cutoff);
    updated = await db.chargeUsage(user.id, creditCost, {
      totalCreditsUsed:       creditCost,
      totalRealCost:          IMAGE_REAL_COST,
      realCostGemini:         IMAGE_REAL_COST,
      'creditsByModel.image': creditCost,
      ['dailyUsage.' + today]: creditCost
    }, { planExpiry }, oldDays.map(k => 'dailyUsage.' + k));
  } else {
    const dailyUsage = { ...(user.dailyUsage || {}) };
    dailyUsage[today] = (dailyUsage[today] || 0) + creditCost;
    Object.keys(dailyUsage).forEach(k => { if (k < cutoff) delete dailyUsage[k]; });
    const creditsByModel = { ...(user.creditsByModel || {}) };
    creditsByModel.image = (creditsByModel.image || 0) + creditCost;
    const prevReal = (user.totalRealCost != null) ? user.totalRealCost
      : ((user.totalInputTokens || 0) * MODEL_PRICES.sonnet.input + (user.totalOutputTokens || 0) * MODEL_PRICES.sonnet.output);
    updated = await db.update(user.id, {
      tokenBalance:     Math.max(0, getBalance(user) - creditCost),
      balanceMerged:    true,
      planExpiry,
      creditsByModel,
      totalCreditsUsed: (user.totalCreditsUsed || 0) + creditCost,
      totalRealCost:    prevReal + IMAGE_REAL_COST,
      realCostGemini:   (user.realCostGemini || 0) + IMAGE_REAL_COST,
      dailyUsage
    });
  }

  // Kalıcı harcama logu (usage koleksiyonu) — Nano Banana genelde Gemini
  // bütçesini eritir; kim/kaç görsel ürettiğini buradan görebilmek için.
  if (creditCost > 0) {
    usageModel.record({
      userId: user.id, email: user.email, name: user.name,
      model: 'image', provider: 'gemini', credits: creditCost, realCost: IMAGE_REAL_COST
    }).catch(() => {});
  }

  res.json({ success: true, image: displaySrc, tokenBalance: updated.tokenBalance, cost: creditCost });
}

// ── Eski (sunucuda kalmış) sohbetler ─────────
// 23.10.2026'dan beri sohbetler yalnız müşterinin cihazında durur. Bu uçlar SADECE
// geçiş içindir: istemci, sunucuda kalmış eski sohbetlerini bir kez okuyup cihazına
// aktarır, ardından /conversations/clear ile sunucudakileri sildirir. Hiç giriş
// yapmayanlarınki gece temizliğinde (jobs/chatPurge.js) silinir. Yazma ucu yok.
async function listConversations(req, res) {
  res.json(await convModel.findByUser(req.user.id));
}
async function getConversation(req, res) {
  const conv = await convModel.findById(req.params.id, req.user.id);
  if (!conv) return res.status(404).json({ error: 'Sohbet bulunamadı' });
  // Private blob refs → short-lived presigned URLs so the browser can download the
  // media once into its own storage. DB keeps `img:<blobUrl>`; the client gets `img:<presigned>`.
  if (conv.messages?.length) {
    await Promise.all(conv.messages.map(async (m) => {
      if (m.role !== 'assistant') return;   // medya yalnız asistan mesajlarında
      if (typeof m.content === 'string' && m.content.startsWith('img:')) {
        const signed = await imageStore.presign(m.content.slice(4));
        m.content = signed ? `img:${signed}` : '[görsel]';
      } else if (typeof m.content === 'string' && m.content.startsWith('vid:')) {
        // Videolar 1 gün saklanır; süre dolunca (gece temizliği silmeden önce de) gösterme
        const expired = Date.now() - Date.parse(m.ts) > VIDEO_RETENTION_MS;
        const signed = expired ? null : await imageStore.presign(m.content.slice(4));
        m.content = signed ? `vid:${signed}` : 'vid-expired';
      }
    }));
  }
  res.json(conv);
}
async function listProjects(req, res) {
  res.json(await projectModel.findByUser(req.user.id));
}

// POST /api/chat/conversations/clear → kullanıcının sunucudaki TÜM eski sohbetlerini,
// projelerini ve onlara ait görsel/video dosyalarını siler (cihaza aktarım bitince).
async function clearServerConversations(req, res) {
  if (isDemoReq(req)) return res.status(403).json({ error: 'Bu bir deneme hesabıdır — vitrin sohbetleri silinemez.' });
  const r = await require('../jobs/chatPurge').purgeUser(req.user.id);
  res.json({ success: true, ...r });
}

module.exports = {
  chat, generateImage, uploadFile, upload, getModels,
  listConversations, getConversation, listProjects, clearServerConversations,
  // exported for other controllers
  MODELS, PROVIDERS, MODEL_NAMES, MODEL_PRICES, DEFAULT_MULTIPLIERS, RESTRICTED_MODELS, getBalance, getPlanExpiry
};
