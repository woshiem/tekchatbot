const { getDB } = require('../db/mongo');

const col = () => getDB().collection('coupons');

module.exports = {
  insertMany: (coupons) => col().insertMany(coupons, { ordered: false }),

  findByCode: (code) => col().findOne({ code }, { projection: { _id: 0 } }),

  // Atomically claim an unredeemed coupon. Returns the coupon doc if this call
  // claimed it, otherwise null (invalid code or already redeemed). The single
  // updateOne is atomic, so two simultaneous redeems can't both succeed.
  redeem: async (code, userId) => {
    const r = await col().updateOne(
      { code, redeemed: { $ne: true } },
      { $set: { redeemed: true, redeemedBy: userId, redeemedAt: new Date().toISOString() } }
    );
    if (r.matchedCount === 0) return null;
    return col().findOne({ code }, { projection: { _id: 0 } });
  },

  list: (filter = {}, limit = 100) =>
    col().find(filter, { projection: { _id: 0 } }).sort({ createdAt: -1 }).limit(limit).toArray(),

  deleteByCode: (code) => col().deleteOne({ code }),
  deleteAll: (filter = {}) => col().deleteMany(filter),

  stats: async () => {
    const docs = await col().find({}, { projection: { _id: 0, value: 1, redeemed: 1 } }).toArray();
    let total = docs.length, redeemed = 0, totalValue = 0, redeemedValue = 0;
    for (const d of docs) {
      totalValue += d.value || 0;
      if (d.redeemed) { redeemed++; redeemedValue += d.value || 0; }
    }
    return {
      total, redeemed, active: total - redeemed,
      totalValue, redeemedValue, activeValue: totalValue - redeemedValue
    };
  }
};
