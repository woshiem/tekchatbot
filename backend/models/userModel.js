const { getDB } = require('../db/mongo');

const col = () => getDB().collection('users');

module.exports = {
  findByEmail: (email) => col().findOne({ email }, { projection: { _id: 0 } }),
  findById:    (id)    => col().findOne({ id },    { projection: { _id: 0 } }),

  create: async (user) => {
    await col().insertOne({ ...user });
    return user;
  },

  update: async (id, updates) => {
    await col().updateOne({ id }, { $set: updates });
    return col().findOne({ id }, { projection: { _id: 0 } });
  },

  // Bakiye düşümü + sayaç artırma tek atomik işlemde ($inc). Eski oku→hesapla→yaz
  // yolu, aynı anda gelen iki istekte birinin yazdığını eziyordu (mesaj bedavaya
  // gelebiliyordu). Negatife düşen bakiye ayrı bir adımla 0'a sabitlenir (eski
  // Math.max(0, ...) davranışıyla aynı).
  chargeUsage: async (id, creditCost, incs, sets = {}, unsetPaths = []) => {
    const update = { $inc: { tokenBalance: -creditCost, ...incs }, $set: sets };
    if (unsetPaths.length) update.$unset = Object.fromEntries(unsetPaths.map(p => [p, '']));
    await col().updateOne({ id }, update);
    await col().updateOne({ id, tokenBalance: { $lt: 0 } }, { $set: { tokenBalance: 0 } });
    return col().findOne({ id }, { projection: { _id: 0 } });
  },

  getAll: () => col().find({}, { projection: { _id: 0 } }).toArray(),

  remove: async (id) => {
    const result = await col().deleteOne({ id });
    return result.deletedCount > 0;
  }
};
