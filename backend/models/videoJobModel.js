// Video üretim işleri (Veo). Video uzun sürdüğü için (11 sn – 6 dk) istek anında
// beklenmez: iş kaydı açılır, istemci durumu yoklar, video hazır olunca geçici olarak
// blob'a kopyalanır, istemci cihazına indirince silinir. Ücret yalnızca video başarıyla
// gelince düşer. Kayıtta açıklama metni (istem) tutulmaz.
const { randomUUID: uuidv4 } = require('crypto');
const { getDB } = require('../db/mongo');

const col = () => getDB().collection('videoJobs');
const STALE_PROCESSING_MS = 3 * 60 * 1000; // işleyen istek çökerse 3 dk sonra tekrar alınabilir

module.exports = {
  create: async (job) => {
    const doc = { id: uuidv4(), status: 'pending', attempts: 0, createdAt: new Date().toISOString(), ...job };
    await col().insertOne({ ...doc });
    return doc;
  },

  findById: (id, userId) => col().findOne({ id, userId }, { projection: { _id: 0 } }),

  // Kullanıcının hâlâ hazırlanan işi (kişi başı aynı anda tek video)
  activeByUser: (userId) =>
    col().findOne({ userId, status: { $in: ['pending', 'processing'] } }, { projection: { _id: 0 } }),

  // Son X içinde başlatılan (başarısız olmayan) iş sayısı — günlük limitler için
  countSince: (filter, sinceIso) =>
    col().countDocuments({ ...filter, createdAt: { $gte: sinceIso }, status: { $ne: 'failed' } }),

  // Blob'da hâlâ duran videoların toplam boyutu (Hobby plan depo sigortası)
  storedBytes: async () => {
    const r = await col().aggregate([
      { $match: { status: 'done', blobDeleted: { $ne: true } } },
      { $group: { _id: null, b: { $sum: '$sizeBytes' } } }
    ]).toArray();
    return r[0] ? r[0].b : 0;
  },

  // Aynı anda gelen iki yoklamadan yalnızca biri videoyu işler
  claim: (id) => {
    const now = new Date();
    return col().findOneAndUpdate(
      { id, $or: [
        { status: 'pending' },
        { status: 'processing', processingAt: { $lt: new Date(now - STALE_PROCESSING_MS).toISOString() } }
      ] },
      { $set: { status: 'processing', processingAt: now.toISOString() } },
      { returnDocument: 'after', projection: { _id: 0 } }
    );
  },

  // unset: silinecek alan adları (iş bitince istem/sohbet bağı kalmasın)
  update: (id, set, inc, unset) => {
    const u = { $set: set };
    if (inc) u.$inc = inc;
    if (unset && unset.length) u.$unset = Object.fromEntries(unset.map(k => [k, '']));
    return col().updateOne({ id }, u);
  },

  // Saklama süresi dolmuş, blob'u henüz silinmemiş videolar (gece temizliği)
  expiredDone: (cutoffIso, limit = 500) =>
    col().find({ status: 'done', blobDeleted: { $ne: true }, doneAt: { $lt: cutoffIso } }, { projection: { _id: 0 } })
      .limit(limit).toArray(),

  // Sohbet / hesap silinince o videoların iş kaydını da "silindi" işaretle (depo sigortası doğru kalsın)
  markDeletedByBlob: (blobUrl) => col().updateMany({ blobUrl }, { $set: { blobDeleted: true } }),
  markDeletedByUser: (userId) => col().updateMany({ userId }, { $set: { blobDeleted: true } }),

  // Hesap silinirken: cihaza henüz alınmamış (blob'u duran) videolar
  undeliveredByUser: (userId) =>
    col().find({ userId, status: 'done', blobDeleted: { $ne: true }, blobUrl: { $exists: true } }, { projection: { _id: 0, blobUrl: 1 } }).toArray()
};
