// 15-day image retention. Deletes generated images (Blob file + the chat turn)
// older than RETENTION_DAYS to keep Blob storage bounded. Run daily via Vercel Cron.
const convModel = require('../models/conversationModel');
const imageStore = require('../models/imageStore');
const userModel = require('../models/userModel');

const RETENTION_DAYS = 15;
// Deneme hesabının vitrin görselleri süresiz kalır (ana sayfadaki demo sohbeti bozulmasın)
const DEMO_EMAIL = (process.env.DEMO_EMAIL || 'demo@example.com').toLowerCase();

async function runCleanup() {
  const cutoff = new Date(Date.now() - RETENTION_DAYS * 86400000).toISOString();
  const olds = await convModel.imagesOlderThan(cutoff, 500);
  const demo = await userModel.findByEmail(DEMO_EMAIL).catch(() => null);
  let blobsDeleted = 0;
  let turns = 0;
  let demoSkipped = 0;
  for (const it of olds) {
    if (demo && it.userId === demo.id) { demoSkipped++; continue; }
    if (typeof it.content === 'string' && it.content.startsWith('img:')) {
      if (await imageStore.deleteImage(it.content.slice(4))) blobsDeleted++;
    }
    // Removes both the prompt and the image (they share the same ts)
    if (await convModel.pullByTs(it.conversationId, it.userId, it.ts)) turns++;
  }
  return { scanned: olds.length, turns, blobsDeleted, demoSkipped, cutoff };
}

module.exports = { runCleanup, RETENTION_DAYS };
