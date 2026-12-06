const { getDB } = require('../db/mongo');

const col = () => getDB().collection('settings');

// 60 sn'lik bellek içi önbellek: her chat mesajında 3-4 settings sorgusu
// (çarpanlar, rate limit, API key) Mongo'ya gitmesin — mesaj daha hızlı
// başlar, Atlas yükü düşer. set/remove aynı instance'ın önbelleğini anında
// tazeler; diğer serverless instance'lar en geç 60 sn içinde yeni değeri görür.
const TTL_MS = 60 * 1000;
const cache = new Map(); // key -> { value, at }

module.exports = {
  get: async (key) => {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
    const doc = await col().findOne({ key });
    const value = doc ? doc.value : null;
    cache.set(key, { value, at: Date.now() });
    return value;
  },

  set: async (key, value) => {
    await col().updateOne(
      { key },
      { $set: { key, value, updatedAt: new Date().toISOString() } },
      { upsert: true }
    );
    cache.set(key, { value, at: Date.now() });
    return { key, value };
  },

  remove: async (key) => {
    const result = await col().deleteOne({ key });
    cache.set(key, { value: null, at: Date.now() });
    return result.deletedCount > 0;
  }
};
