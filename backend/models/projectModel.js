const { randomUUID: uuidv4 } = require('crypto');
const { getDB } = require('../db/mongo');

const col = () => getDB().collection('projects');

module.exports = {
  create: async (userId, name) => {
    const ts = new Date().toISOString();
    const project = { id: uuidv4(), userId, name: (name || 'Proje').slice(0, 60), createdAt: ts };
    await col().insertOne({ ...project });
    return project;
  },

  findByUser: (userId) =>
    col().find({ userId }, { projection: { _id: 0 } }).sort({ createdAt: 1 }).toArray(),

  findById: (id, userId) =>
    col().findOne({ id, userId }, { projection: { _id: 0 } }),

  rename: async (id, userId, name) => {
    await col().updateOne({ id, userId }, { $set: { name: (name || 'Proje').slice(0, 60) } });
    return col().findOne({ id, userId }, { projection: { _id: 0 } });
  },

  delete: async (id, userId) => {
    const result = await col().deleteOne({ id, userId });
    return result.deletedCount > 0;
  },

  // Remove all of a user's projects (used on account deletion)
  deleteByUser: (userId) => col().deleteMany({ userId })
};
