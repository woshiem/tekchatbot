// Public, READ-ONLY showcase for logged-out visitors.
//
// Lets someone landing on /chat (e.g. from a store listing) see what the
// product actually looks like before signing up — the same content the demo
// account holds, minus any "demo account" framing.
//
// SAFETY: every query here is hard-scoped to the demo account's userId. The
// model helpers take userId as a filter (`{ id, userId }`), so even a guessed
// conversation id belonging to a real customer returns null. There is no write
// path in this file — list and read only.
const db = require('../models/userModel');
const convModel = require('../models/conversationModel');
const imageStore = require('../models/imageStore');

const DEMO_EMAIL = (process.env.DEMO_EMAIL || 'demo@example.com').toLowerCase();

// The demo account's id never changes; cache it so we don't hit the DB per request.
let demoIdCache = null;
async function demoUserId() {
  if (demoIdCache) return demoIdCache;
  const u = await db.findByEmail(DEMO_EMAIL);
  demoIdCache = u ? u.id : null;
  return demoIdCache;
}

// GET /api/public/showcase → the demo account's chat list (no messages)
async function showcaseList(req, res) {
  const uid = await demoUserId();
  if (!uid) return res.json({ conversations: [] });
  const conversations = await convModel.findByUser(uid);
  res.json({ conversations });
}

// GET /api/public/showcase/:id → one demo chat with its messages
async function showcaseConversation(req, res) {
  const uid = await demoUserId();
  if (!uid) return res.status(404).json({ error: 'Bulunamadı' });
  // Scoped to the demo user — a real customer's id can never match here.
  const conv = await convModel.findById(req.params.id, uid);
  if (!conv) return res.status(404).json({ error: 'Bulunamadı' });
  // Private blob refs → short-lived presigned URLs the browser can render
  if (conv.messages?.length) {
    await Promise.all(conv.messages.map(async (m) => {
      if (typeof m.content === 'string' && m.content.startsWith('img:')) {
        const signed = await imageStore.presign(m.content.slice(4));
        if (signed) m.content = `img:${signed}`;
      }
    }));
  }
  res.json(conv);
}

module.exports = { showcaseList, showcaseConversation };
