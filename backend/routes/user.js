const router = require('express').Router();
const { requireAuth } = require('../middleware/auth');
const {
  getStats, getProfile, updateProfile, changePassword,
  getPersonas, savePersona, deletePersona, setActivePersona, setResponseLength,
  deleteAccount, redeemCoupon
} = require('../controllers/userController');

router.get('/stats', requireAuth, getStats);
router.get('/profile', requireAuth, getProfile);
router.post('/profile', requireAuth, updateProfile);
router.post('/password', requireAuth, changePassword);

router.get('/personas', requireAuth, getPersonas);
router.post('/personas', requireAuth, savePersona);
router.delete('/personas/:id', requireAuth, deletePersona);
router.post('/personas/active', requireAuth, setActivePersona);
router.post('/response-length', requireAuth, setResponseLength);
router.post('/redeem', requireAuth, redeemCoupon);
router.delete('/account', requireAuth, deleteAccount);

module.exports = router;
