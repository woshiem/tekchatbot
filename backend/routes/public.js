const router = require('express').Router();
const { showcaseList, showcaseConversation } = require('../controllers/publicController');

// No auth by design — read-only showcase of the demo account for logged-out
// visitors. Nothing here can write, and nothing can reach another user's data.
router.get('/showcase',     showcaseList);
router.get('/showcase/:id', showcaseConversation);

module.exports = router;
