const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { randomUUID: uuidv4 } = require('crypto');
const db = require('../models/userModel');
const registrations = require('../models/registrationLogModel');

// tv = tokenVersion: şifre değişince artar, eski anahtarlar requireAuth'ta reddedilir.
const sign = (user) =>
  jwt.sign({ id: user.id, email: user.email, tv: user.tokenVersion || 0 }, process.env.JWT_SECRET, { expiresIn: '7d', algorithm: 'HS256' });

// Default balance for new users — respects "0" (paywall-only SaaS)
function getDefaultBalance() {
  const parsed = parseInt(process.env.DEFAULT_TOKEN_BALANCE);
  return Number.isFinite(parsed) ? parsed : 0;
}

// Single shared token balance (with legacy per-provider migration)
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

const safe = (user) => ({
  id: user.id,
  email: user.email,
  name: user.name,
  avatar: user.avatar || null,
  tokenBalance: getBalance(user),
  planExpiry: getPlanExpiry(user),
  banned: user.banned || false,
  fableAccess: user.fableAccess || false,
  gpt6Access:  user.gpt6Access  || false
});

const DISPOSABLE_DOMAINS = new Set([
  'mailinator.com', 'mailinator.net', 'mailinator.org', 'yopmail.com', 'yopmail.net',
  'guerrillamail.com', 'guerrillamail.net', 'guerrillamail.org', 'sharklasers.com', 'grr.la',
  '10minutemail.com', '10minutemail.net', 'temp-mail.org', 'tempmail.com', 'tempmail.net',
  'tempmailo.com', 'trashmail.com', 'getnada.com', 'dispostable.com', 'maildrop.cc',
  'mailnesia.com', 'throwawaymail.com', 'fakeinbox.com', 'emailondeck.com', 'mohmal.com',
  'minuteinbox.com', 'mintemail.com', 'spamgourmet.com', 'mytemp.email', 'tempr.email',
  // 08–11.10.2026 otomatik güvenlik testinde kullanılanlar
  'mailnull.com', 'proxymail.net', 'osiolkowo.buzz',
  // 12-13.10.2026 dalgası: xtestmail.com ve protonmail taklidi protomail.com
  'xtestmail.com', 'protomail.com',
  // 11-13.10.2026 dalgaları
  'mailtest.dev', 'testmail.com', 'calirona.com',
  // 14-15.10.2026: ex.com (gerçek posta almayan kısa test alan adı)
  'ex.com',
  // 16-17.10.2026 dalgası (maxxspace.com'la 35 test hesabı)
  'maxxspace.com', 'guerrillamailblock.com', '1secmail.com'
]);

async function register(req, res) {
  const { email, password, name } = req.body;
  if (typeof email !== 'string' || typeof password !== 'string' || typeof name !== 'string' ||
      !email.trim() || !password || !name.trim()) {
    return res.status(400).json({ error: 'Tüm alanlar zorunlu' });
  }
  if (password.length < 6) {
    return res.status(400).json({ error: 'Şifre en az 6 karakter olmalı' });
  }
  const normalized = email.toLowerCase().trim();
  // Gercek e-posta bicimi zorunlu. 25.09.2026'da e-posta alanina
  // JS gomulmus bot kayitlari geldi (x');fetch(...)//@x.co) — tirnak, parantez, bosluk,
  // noktali virgul ve ters bolu iceren adresler artik reddediliyor.
  if (normalized.length > 254 || !/^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/.test(normalized)) {
    return res.status(400).json({ error: 'Geçerli bir e-posta adresi girin' });
  }
  // Tek kullanimlik e-posta servisleri: gelen kutulari herkese acik (mailinator'da
  // adresi bilen herkes okuyabilir), 25.09.2026 saldirisi tamamen bunlarla yapildi.
  const domain = normalized.split('@')[1];
  if (DISPOSABLE_DOMAINS.has(domain)) {
    return res.status(400).json({ error: 'Geçici e-posta adresleri kabul edilmiyor, lütfen kalıcı bir adres kullanın' });
  }
  // Ayrılmış alan adları (RFC 2606/6761) gerçek posta almaz — 08.10.2026'daki pentest
  // kayıtları example.com ile açıldı.
  // test.com da gerçek posta almaz; 08–11.10.2026 testinde 53 hesap bununla açıldı.
  if (/^(example|test)\.(com|net|org)$/.test(domain) || /(^|\.)(test|invalid|localhost|example)$/.test(domain)) {
    return res.status(400).json({ error: 'Geçerli bir e-posta adresi girin' });
  }
  const cleanName = name.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (cleanName.length < 1 || cleanName.length > 40) {
    return res.status(400).json({ error: 'İsim 1-40 karakter olmalı' });
  }
  if (await db.findByEmail(normalized)) {
    return res.status(400).json({ error: 'Bu e-posta zaten kayıtlı' });
  }
  // Aynı IP'den 24 saatte en fazla 2 hesap (registrationLogModel). Yalnız başarılı kayıtlar sayılır.
  if (await registrations.countRecent(req.ip) >= registrations.LIMIT) {
    return res.status(429).json({ error: `Aynı IP adresinden 24 saat içinde en fazla ${registrations.LIMIT} hesap açılabilir. Lütfen daha sonra tekrar deneyin.` });
  }

  const user = await db.create({
    id: uuidv4(),
    email: normalized,
    password: await bcrypt.hash(password, 12),
    name: cleanName,
    tokenBalance: getDefaultBalance(),
    planExpiry: null,
    balanceMerged: true,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalTokensUsed: 0,
    banned: false,
    createdAt: new Date().toISOString()
  });

  await registrations.record(req.ip).catch(() => {});
  res.status(201).json({ token: sign(user), user: safe(user) });
}

async function login(req, res) {
  const { email, password } = req.body;
  // Yalnız metin: nesne gönderen enjeksiyon denemeleri burada 400 alır
  if (typeof email !== 'string' || typeof password !== 'string' || !email || !password) {
    return res.status(400).json({ error: 'E-posta ve şifre gerekli' });
  }
  const user = await db.findByEmail(email.toLowerCase().trim());
  if (!user || !(await bcrypt.compare(password, user.password))) {
    return res.status(401).json({ error: 'E-posta veya şifre hatalı' });
  }
  if (user.banned) {
    return res.status(403).json({ error: 'Hesabınız askıya alındı. Destek ile iletişime geçin.' });
  }
  res.json({ token: sign(user), user: safe(user) });
}

module.exports = { register, login, sign };
