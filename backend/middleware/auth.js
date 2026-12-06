const jwt = require('jsonwebtoken');
const { getDB } = require('../db/mongo');

// Oturum anahtarı, imzalandığı andaki tokenVersion'ı (tv) taşır. Şifre değişince (kullanıcı ya da
// yönetici) kullanıcının tokenVersion'ı artar ve eski anahtarlar 401 alır — biri hesabı ele geçirse
// bile sahibi şifresini değiştirince dışarıda kalır (11.10.2026; önceden anahtar 7 gün geçerliydi).
// Eski anahtarlarda tv yok → 0 sayılır: şifresini hiç değiştirmemiş kimse çıkışa zorlanmaz.
// Silinmiş hesabın anahtarı da artık geçmez.
async function requireAuth(req, res, next) {
  const auth = req.headers.authorization;
  if (!auth?.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  let payload;
  try {
    payload = jwt.verify(auth.slice(7), process.env.JWT_SECRET, { algorithms: ['HS256'] });
  } catch {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
  try {
    const user = await getDB().collection('users').findOne({ id: payload.id }, { projection: { _id: 0, tokenVersion: 1 } });
    if (!user || (user.tokenVersion || 0) !== (payload.tv || 0)) {
      return res.status(401).json({ error: 'Oturumunuz sona erdi, lütfen tekrar giriş yapın', code: 'SESSION_REVOKED' });
    }
  } catch (e) {
    return next(e);
  }
  req.user = payload;
  next();
}

module.exports = { requireAuth };
