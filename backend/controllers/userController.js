const bcrypt = require('bcryptjs');
const { randomUUID: uuidv4 } = require('crypto');
const db = require('../models/userModel');
const imageStore = require('../models/imageStore');
const couponModel = require('../models/couponModel');
const ledger = require('../models/ledgerModel');

const MAX_PERSONAS = 12;
const MAX_PERSONA_PROMPT = 2000;

// Deneme hesabı: bilgileri ana sayfada herkese açık paylaşılan ortak vitrin
// hesabı. Ortak kullanıldığı için üzerinde kalıcı değişikliğe izin verilmez
// (şifre/profil değiştirme, hesap silme, persona, kupon kullanma).
const DEMO_EMAIL = (process.env.DEMO_EMAIL || 'demo@example.com').toLowerCase();
const isDemo = (u) => (u.email || '').toLowerCase() === DEMO_EMAIL;
const demoBlocked = (res) => res.status(403).json({ error: 'Bu bir deneme hesabıdır — bu işlem deneme hesabında devre dışıdır.' });

function getBalance(u) {
  if (u.balanceMerged) return u.tokenBalance || 0;
  if (u.balances && typeof u.balances === 'object') {
    return (u.balances.claude || 0) + (u.balances.gemini || 0);
  }
  return u.tokenBalance || 0;
}
function getPlanExpiry(u) {
  if (u.balanceMerged) return u.planExpiry || null;
  if (u.planExpiry && typeof u.planExpiry === 'object') {
    const c = u.planExpiry.claude ? Date.parse(u.planExpiry.claude) : 0;
    const g = u.planExpiry.gemini ? Date.parse(u.planExpiry.gemini) : 0;
    const m = Math.max(c, g);
    return m ? new Date(m).toISOString() : null;
  }
  return (typeof u.planExpiry === 'string' ? u.planExpiry : null) || u.monthlyPlanExpiresAt || null;
}

async function getStats(req, res) {
  const user = await db.findById(req.user.id);
  if (!user) return res.status(404).json({ error: 'Kullanıcı bulunamadı' });

  // Sohbet sayısı / son sohbetler artık cihazdaki depodan okunur (dashboard.js) —
  // sunucuda sohbet tutulmuyor.
  const dailyUsage = user.dailyUsage || {};
  const days = [];
  for (let i = 29; i >= 0; i--) {
    const d = new Date(Date.now() - i * 86400000).toISOString().split('T')[0];
    days.push({ date: d, tokens: dailyUsage[d] || 0 });
  }

  // All user-facing values are CREDITS (marked-up). Never expose real token/$ cost.
  res.json({
    tokenBalance:         getBalance(user),         // single shared pool
    planExpiry:           getPlanExpiry(user),
    totalTokensUsed:      user.totalCreditsUsed  || 0,
    creditsByModel:       user.creditsByModel || {}, // per-model credit usage (marked-up)
    dailyUsage:           days,
    fableAccess:          user.fableAccess || false,  // Fable kullanım yetkisi
    gpt6Access:           user.gpt6Access  || false   // GPT-6 Astra kullanım yetkisi
  });
}

// ── Profile ───────────────────────────────────
async function getProfile(req, res) {
  const user = await db.findById(req.user.id);
  if (!user) return res.status(404).json({ error: 'Kullanıcı bulunamadı' });
  res.json({ name: user.name, email: user.email, avatar: user.avatar || null });
}

async function updateProfile(req, res) {
  const user = await db.findById(req.user.id);
  if (!user) return res.status(404).json({ error: 'Kullanıcı bulunamadı' });
  if (isDemo(user)) return demoBlocked(res);

  const updates = {};
  if (typeof req.body.name === 'string') {
    const name = req.body.name.trim();
    if (name.length < 2 || name.length > 40) {
      return res.status(400).json({ error: 'İsim 2 ile 40 karakter arasında olmalı' });
    }
    updates.name = name;
  }
  if (req.body.avatar !== undefined) {
    const a = req.body.avatar;
    if (a === null || a === '') {
      updates.avatar = null;
    // Sadece gercek base64 resim: tirnak/bosluk vb. iceren bir deger <img src> icinden
    // HTML'e sizamasin.
    } else if (typeof a === 'string' && a.length <= 400000 &&
               /^data:image\/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/.test(a)) {
      updates.avatar = a; // small base64 avatar (~300KB cap)
    } else {
      return res.status(400).json({ error: 'Geçersiz görsel. PNG/JPG yükleyin (en fazla ~300KB).' });
    }
  }
  if (!Object.keys(updates).length) return res.status(400).json({ error: 'Güncellenecek bir şey yok' });

  const updated = await db.update(user.id, updates);
  res.json({ success: true, name: updated.name, avatar: updated.avatar || null });
}

async function changePassword(req, res) {
  const user = await db.findById(req.user.id);
  if (!user) return res.status(404).json({ error: 'Kullanıcı bulunamadı' });
  if (isDemo(user)) return demoBlocked(res);

  const { currentPassword, newPassword } = req.body;
  if (typeof currentPassword !== 'string' || typeof newPassword !== 'string' || !currentPassword || !newPassword) {
    return res.status(400).json({ error: 'Mevcut ve yeni şifre zorunlu' });
  }
  if (newPassword.length < 6) {
    return res.status(400).json({ error: 'Yeni şifre en az 6 karakter olmalı' });
  }
  const ok = await bcrypt.compare(currentPassword, user.password);
  if (!ok) return res.status(400).json({ error: 'Mevcut şifreniz hatalı' });

  // tokenVersion artar → diğer cihazlardaki (ve çalınmış) oturumlar düşer; bu cihaz yeni
  // anahtarla devam eder.
  const updated = await db.update(user.id, { password: await bcrypt.hash(newPassword, 12), tokenVersion: (user.tokenVersion || 0) + 1 });
  res.json({ success: true, token: require('./authController').sign(updated) });
}

// ── Personas (saved custom system prompts) ────
async function getPersonas(req, res) {
  const user = await db.findById(req.user.id);
  if (!user) return res.status(404).json({ error: 'Kullanıcı bulunamadı' });
  res.json({
    personas: user.personas || [],
    activePersona: user.activePersona || null,
    responseLength: user.responseLength || 'short'
  });
}

const RESPONSE_LENGTHS = ['short', 'medium', 'long'];
async function setResponseLength(req, res) {
  const user = await db.findById(req.user.id);
  if (!user) return res.status(404).json({ error: 'Kullanıcı bulunamadı' });
  const v = req.body.length;
  if (!RESPONSE_LENGTHS.includes(v)) return res.status(400).json({ error: 'Geçersiz uzunluk' });
  await db.update(user.id, { responseLength: v });
  res.json({ success: true, responseLength: v });
}

async function savePersona(req, res) {
  const user = await db.findById(req.user.id);
  if (!user) return res.status(404).json({ error: 'Kullanıcı bulunamadı' });
  if (isDemo(user)) return demoBlocked(res);

  const name = (req.body.name || '').trim();
  const prompt = (req.body.prompt || '').trim();
  if (name.length < 1 || name.length > 40) return res.status(400).json({ error: 'İsim 1-40 karakter olmalı' });
  if (prompt.length < 1 || prompt.length > MAX_PERSONA_PROMPT) {
    return res.status(400).json({ error: `Talimat 1-${MAX_PERSONA_PROMPT} karakter olmalı` });
  }

  let personas = Array.isArray(user.personas) ? user.personas.slice() : [];
  const id = req.body.id;
  if (id) {
    const idx = personas.findIndex(p => p.id === id);
    if (idx === -1) return res.status(404).json({ error: 'Kişilik bulunamadı' });
    personas[idx] = { ...personas[idx], name, prompt };
  } else {
    if (personas.length >= MAX_PERSONAS) return res.status(400).json({ error: `En fazla ${MAX_PERSONAS} kişilik ekleyebilirsiniz` });
    personas.push({ id: uuidv4(), name, prompt });
  }
  await db.update(user.id, { personas });
  res.json({ success: true, personas });
}

async function deletePersona(req, res) {
  const user = await db.findById(req.user.id);
  if (!user) return res.status(404).json({ error: 'Kullanıcı bulunamadı' });
  if (isDemo(user)) return demoBlocked(res);
  const personas = (user.personas || []).filter(p => p.id !== req.params.id);
  const activePersona = user.activePersona === req.params.id ? null : (user.activePersona || null);
  await db.update(user.id, { personas, activePersona });
  res.json({ success: true, personas, activePersona });
}

async function setActivePersona(req, res) {
  const user = await db.findById(req.user.id);
  if (!user) return res.status(404).json({ error: 'Kullanıcı bulunamadı' });
  const id = req.body.id || null;
  if (id && !(user.personas || []).some(p => p.id === id)) {
    return res.status(404).json({ error: 'Kişilik bulunamadı' });
  }
  await db.update(user.id, { activePersona: id });
  res.json({ success: true, activePersona: id });
}

// ── Redeem balance coupon ─────────────────────
const REDEEM_MAX_FAILS = 2;            // wrong attempts allowed before a cooldown
const REDEEM_LOCK_MS   = 60 * 1000;    // 1 minute cooldown

async function redeemCoupon(req, res) {
  const user = await db.findById(req.user.id);
  if (!user) return res.status(404).json({ error: 'Kullanıcı bulunamadı' });
  // Deneme hesabına kod basılamaz — satın alınmış bir kod ortak hesapta heba olmasın
  if (isDemo(user)) return res.status(403).json({ error: 'Bu bir deneme hesabıdır — kod kullanmak için kendi hesabınızı oluşturun.' });

  // Cooldown after too many wrong codes (anti-abuse)
  const now = Date.now();
  if (user.redeemLockedUntil && now < user.redeemLockedUntil) {
    const wait = Math.ceil((user.redeemLockedUntil - now) / 1000);
    return res.status(429).json({ error: `Çok fazla hatalı deneme. ${wait} saniye sonra tekrar deneyin.`, retryAfter: wait });
  }

  const code = (req.body.code || '').toString().trim();   // codes are case-sensitive
  if (!code) return res.status(400).json({ error: 'Lütfen bir kod girin' });

  const coupon = await couponModel.redeem(code, user.id);
  if (!coupon) {
    // Invalid or already-used code → count the failure, lock after the limit
    const fails = (user.redeemFails || 0) + 1;
    const updates = { redeemFails: fails };
    let locked = false;
    if (fails >= REDEEM_MAX_FAILS) {
      updates.redeemFails = 0;
      updates.redeemLockedUntil = now + REDEEM_LOCK_MS;
      locked = true;
    }
    await db.update(user.id, updates);
    return res.status(400).json({
      error: locked
        ? 'Kod geçersiz veya kullanılmış. Çok fazla deneme — 1 dakika bekleyin.'
        : 'Kod geçersiz veya daha önce kullanılmış.',
      locked
    });
  }

  // Success → counts as a purchase. Credit the single shared balance and
  // reset the failure counter.
  const newBalance = getBalance(user) + (coupon.value || 0);
  const updated = await db.update(user.id, {
    tokenBalance: newBalance, balanceMerged: true, hasPurchased: true,
    redeemFails: 0, redeemLockedUntil: 0
  });
  await ledger.add({ userId: user.id, type: 'coupon', amount: coupon.value || 0, code: coupon.code });
  res.json({ success: true, amount: coupon.value || 0, tokenBalance: updated.tokenBalance });
}

// ── Account deletion (irreversible) ───────────
async function deleteAccount(req, res) {
  const user = await db.findById(req.user.id);
  if (!user) return res.status(404).json({ error: 'Kullanıcı bulunamadı' });
  if (isDemo(user)) return demoBlocked(res);

  // Require the current password so an account can't be deleted by accident
  // or by someone who just borrowed the device.
  const { password } = req.body;
  if (typeof password !== 'string' || !password) return res.status(400).json({ error: 'Devam etmek için şifrenizi girin' });
  const ok = await bcrypt.compare(password, user.password);
  if (!ok) return res.status(400).json({ error: 'Şifre hatalı' });

  // Sunucuda kalmış eski sohbetler (+ görsel/video dosyaları) ve henüz cihaza alınmamış
  // geçici videolar da silinir. Cihazdaki sohbetleri istemci ayrıca siler (profile.js).
  try {
    await require('../jobs/chatPurge').purgeUser(user.id);
    const vjobs = require('../models/videoJobModel');
    for (const j of await vjobs.undeliveredByUser(user.id)) await imageStore.deleteImage(j.blobUrl);
    await vjobs.markDeletedByUser(user.id);
  } catch (e) { console.error('account media cleanup failed:', e.message); }
  // Kullanım kayıtları (model/token/zaman) istatistik için kalır ama anonimleşir: ad ve
  // e-posta silinir (KVKK metni "anonimleştirilmiş kullanım istatistikleri" diyor).
  try { await require('../models/usageModel').anonymizeUser(user.id); }
  catch (e) { console.error('usage anonymize failed:', e.message); }

  await db.remove(user.id);
  res.json({ success: true });
}

module.exports = {
  getStats, getProfile, updateProfile, changePassword,
  getPersonas, savePersona, deletePersona, setActivePersona, setResponseLength,
  deleteAccount, redeemCoupon
};
