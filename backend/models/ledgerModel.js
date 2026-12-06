const { getDB } = require('../db/mongo');

const col = () => getDB().collection('ledger');

// Records every token credit defined to an account (coupon redeem, manual add,
// monthly plan) for a per-user history.
module.exports = {
  add: (entry) => col().insertOne({ ...entry, at: entry.at || new Date().toISOString() }),

  findByUser: (userId, limit = 200) =>
    col().find({ userId }, { projection: { _id: 0 } }).sort({ at: -1 }).limit(limit).toArray()
};
