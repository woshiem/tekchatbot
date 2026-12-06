// Sunucuda kalmış ESKİ sohbetlerin temizliği.
//
// 23.10.2026'dan beri sohbetler yalnız müşterinin cihazında (tarayıcı IndexedDB) durur;
// sunucuya hiçbir sohbet yazılmaz. Önceden kaydedilmiş sohbetler için geçiş:
//   1) Müşteri giriş yapınca istemci eski sohbetleri cihazına aktarır ve purgeUser ile
//      sunucudakileri hemen sildirir (POST /api/chat/conversations/clear).
//   2) Hiç giriş yapmayanlarınki PURGE_AT'ten sonra gece temizliğinde silinir.
// Deneme (vitrin) hesabının sohbetleri ziyaretçilere gösterildiği için hiç silinmez.
const { getDB } = require('../db/mongo');
const convModel = require('../models/conversationModel');
const projectModel = require('../models/projectModel');
const imageStore = require('../models/imageStore');
const userModel = require('../models/userModel');
const jobs = require('../models/videoJobModel');

const PURGE_AT = Date.parse('2026-10-31T00:00:00+03:00');   // 1 haftalık aktarım süresi
const DEMO_EMAIL = (process.env.DEMO_EMAIL || 'demo@example.com').toLowerCase();
const TIME_BUDGET_MS = 25000;                                // gece işi Vercel süre sınırına takılmasın

// Bir kullanıcının sunucudaki bütün eski sohbetleri + projeleri + görsel/video dosyaları
async function purgeUser(userId) {
  const refs = await convModel.imageContentsByUser(userId);   // `img:` / `vid:` içerikleri
  let blobs = 0;
  for (let i = 0; i < refs.length; i += 20) {
    const chunk = refs.slice(i, i + 20);
    const ok = await Promise.all(chunk.map(async (x) => {
      const url = x.content.slice(4);
      const d = await imageStore.deleteImage(url);
      if (x.content.startsWith('vid:')) await jobs.markDeletedByBlob(url);
      return d;
    }));
    blobs += ok.filter(Boolean).length;
  }
  const c = await convModel.deleteByUser(userId);
  const p = await projectModel.deleteByUser(userId);
  return { conversations: c.deletedCount || 0, projects: p.deletedCount || 0, blobs };
}

// Gece işi: PURGE_AT geçtiyse vitrin hesabı dışındaki bütün eski sohbetleri sil.
// Her gece: biten video işlerindeki açıklama metnini (istem) sil — sohbet içeriği sayılır.
async function runPurge() {
  const t0 = Date.now();
  const scrub = await getDB().collection('videoJobs').updateMany(
    { prompt: { $exists: true }, status: { $in: ['done', 'failed'] } },
    { $unset: { prompt: '' } }
  );
  const out = { promptsScrubbed: scrub.modifiedCount || 0, users: 0, conversations: 0, blobs: 0, pending: 0 };
  if (Date.now() < PURGE_AT) return { ...out, waitingUntil: new Date(PURGE_AT).toISOString() };

  const demo = await userModel.findByEmail(DEMO_EMAIL).catch(() => null);
  const filter = demo ? { userId: { $ne: demo.id } } : {};
  const userIds = await getDB().collection('conversations').distinct('userId', filter);
  for (const uid of userIds) {
    if (Date.now() - t0 > TIME_BUDGET_MS) { out.pending = userIds.length - out.users; break; }
    const r = await purgeUser(uid);
    out.users++; out.conversations += r.conversations; out.blobs += r.blobs;
  }
  // Sohbeti kalmamış kullanıcıların boş projeleri
  if (!out.pending) await getDB().collection('projects').deleteMany(filter);
  return out;
}

module.exports = { purgeUser, runPurge, PURGE_AT };
