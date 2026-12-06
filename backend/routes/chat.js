const router = require('express').Router();
const { requireAuth } = require('../middleware/auth');
const {
  chat, generateImage, uploadFile, upload, getModels,
  listConversations, getConversation, listProjects, clearServerConversations
} = require('../controllers/chatController');

router.post('/',                    requireAuth, chat);
router.post('/image',               requireAuth, generateImage);
router.post('/upload',              requireAuth, upload.single('file'), uploadFile);
// Misafire de açık: model çarpanları + görsel kredisi (arayüzdeki 💰 rozetleri için).
router.get('/models',               getModels);

// Sohbetler cihazda tutulur (23.10.2026). Bu uçlar yalnız sunucuda kalmış ESKİ
// sohbetlerin cihaza aktarılması içindir: oku → cihaza yaz → hepsini sil.
router.get('/conversations',        requireAuth, listConversations);
router.post('/conversations/clear', requireAuth, clearServerConversations);
router.get('/conversations/:id',    requireAuth, getConversation);
router.get('/projects',             requireAuth, listProjects);

module.exports = router;
