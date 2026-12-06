const { randomUUID: uuidv4 } = require('crypto');
const { getDB } = require('../db/mongo');

const col = () => getDB().collection('conversations');

module.exports = {
  createWithMessages: async (userId, userMsg, assistantMsg, tokensUsed = 0, title = null, model = null, projectId = null) => {
    const ts = new Date().toISOString();
    const conv = {
      id: uuidv4(),
      userId,
      title: (title || userMsg).slice(0, 60),
      projectId: projectId || null,
      tokensUsed,
      models: model ? [model] : [],   // every model used in this chat (for usage panel)
      messages: [
        { role: 'user',      content: userMsg,      ts },
        { role: 'assistant', content: assistantMsg, ts, model }
      ],
      createdAt: ts,
      updatedAt: ts
    };
    await col().insertOne({ ...conv });
    return conv;
  },

  addMessages: async (id, userId, userMsg, assistantMsg, tokensUsed = 0, model = null) => {
    const ts = new Date().toISOString();
    const update = {
      $push: { messages: { $each: [
        { role: 'user',      content: userMsg,      ts },
        { role: 'assistant', content: assistantMsg, ts, model }
      ] } },
      $inc: { tokensUsed },
      $set: { updatedAt: ts }
    };
    if (model) update.$addToSet = { models: model };   // track each model used
    await col().updateOne({ id, userId }, update);
    return col().findOne({ id, userId }, { projection: { _id: 0 } });
  },

  // Soft-deleted chats can't be reopened
  findById: (id, userId) =>
    col().findOne({ id, userId, deleted: { $ne: true } }, { projection: { _id: 0 } }),

  // Active chats only — used by the chat sidebar (pinned first, then recent)
  findByUser: (userId) =>
    col()
      .find({ userId, deleted: { $ne: true } }, { projection: { _id: 0, messages: 0 } })
      .sort({ pinned: -1, updatedAt: -1 })
      .toArray()
      .then(rows => rows.map(r => ({ ...r, tokensUsed: r.tokensUsed || 0 }))),

  setPinned: async (id, userId, pinned) => {
    await col().updateOne({ id, userId }, { $set: { pinned: !!pinned } });
    return col().findOne({ id, userId }, { projection: { _id: 0, messages: 0 } });
  },

  // All chats incl. soft-deleted — used by the usage dashboard so deleting a
  // chat never erases its usage record (title + tokens + models survive)
  findAllByUser: (userId) =>
    col()
      .find({ userId }, { projection: { _id: 0, messages: 0 } })
      .sort({ updatedAt: -1 })
      .toArray()
      .then(rows => rows.map(r => ({ ...r, tokensUsed: r.tokensUsed || 0 }))),

  // Soft delete: wipe the message content (privacy) but keep the usage record
  // so the dashboard's "Son Sohbetler" still shows the title, tokens and model.
  delete: async (id, userId) => {
    const result = await col().updateOne(
      { id, userId, deleted: { $ne: true } },
      { $set: { deleted: true, deletedAt: new Date().toISOString(), messages: [] } }
    );
    return result.matchedCount > 0;
  },

  rename: async (id, userId, title) => {
    await col().updateOne({ id, userId }, { $set: { title: title.slice(0, 80) } });
    return col().findOne({ id, userId }, { projection: { _id: 0, messages: 0 } });
  },

  setProject: async (id, userId, projectId) => {
    await col().updateOne({ id, userId }, { $set: { projectId: projectId || null } });
    return col().findOne({ id, userId }, { projection: { _id: 0, messages: 0 } });
  },

  // When a project is deleted, move its chats back to "ungrouped"
  unassignProject: (projectId, userId) =>
    col().updateMany({ projectId, userId }, { $set: { projectId: null } }),

  // Every stored blob-image ref (`img:<url>`) a user owns, across all their chats
  // (incl. soft-deleted). Used to free Blob files before deleting the account.
  imageContentsByUser: (userId) =>
    col().aggregate([
      { $match: { userId } },
      { $unwind: '$messages' },
      { $match: { 'messages.role': 'assistant', 'messages.content': { $regex: '^(img|vid):' } } },
      { $project: { _id: 0, content: '$messages.content' } }
    ]).toArray(),

  // Remove all of a user's conversations (used on account deletion)
  deleteByUser: (userId) => col().deleteMany({ userId }),

  // ── Image gallery ──
  // Metadata of all AI-generated images (no base64 → small payload)
  imagesByUser: (userId, limit = 100) =>
    col().aggregate([
      { $match: { userId, deleted: { $ne: true } } },
      { $unwind: '$messages' },
      { $match: { 'messages.role': 'assistant', 'messages.content': { $regex: '^(data:image|img:)' } } },
      { $project: { _id: 0, ts: '$messages.ts', conversationId: '$id', title: '$title' } },
      { $sort: { ts: -1 } },
      { $limit: limit }
    ]).toArray(),

  // Single image's raw stored content (loaded lazily by the gallery): either a
  // data URL (inline) or an `img:<blobUrl>` ref. The caller presigns blob refs.
  getImage: async (id, userId, ts) => {
    const conv = await col().findOne({ id, userId }, { projection: { _id: 0, messages: 1 } });
    const m = conv?.messages?.find(x => x.ts === ts && x.role === 'assistant' && typeof x.content === 'string' && (x.content.startsWith('data:image') || x.content.startsWith('img:')));
    return m ? m.content : null;
  },

  // All image turns created before a cutoff (ISO ts). Used by the 15-day cleanup
  // job to free Blob storage. Returns enough to delete the blob + the message.
  imagesOlderThan: (cutoffIso, limit = 500) =>
    col().aggregate([
      { $unwind: '$messages' },
      { $match: {
          'messages.role': 'assistant',
          'messages.content': { $regex: '^(data:image|img:)' },
          'messages.ts': { $lt: cutoffIso }
      } },
      { $project: { _id: 0, conversationId: '$id', userId: '$userId', ts: '$messages.ts', content: '$messages.content' } },
      { $limit: limit }
    ]).toArray(),

  // Saklama süresi dolan video: içerik `vid-expired` olur (istem görünür kalır, video yok)
  expireVideo: async (id, userId, content) => {
    const r = await col().updateOne({ id, userId, 'messages.content': content }, { $set: { 'messages.$.content': 'vid-expired' } });
    return r.modifiedCount > 0;
  },

  // Delete one image turn (the prompt + image share the same ts)
  pullByTs: async (id, userId, ts) => {
    const r = await col().updateOne({ id, userId }, { $pull: { messages: { ts } } });
    return r.matchedCount > 0;
  }
};
