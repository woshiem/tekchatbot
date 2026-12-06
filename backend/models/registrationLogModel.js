// Kayıt sınırı (17.10.2026): aynı IP'den 24 saatte en fazla 2 hesap. Saldırı/test
// hesabı gürültüsünü kaynağında keser (Gmail'le günde onlarca hesap açılıyordu; Gmail engellenemez).
// IP açık saklanmaz: sunucu sırrıyla HMAC'lenir (geri çevrilemez); kayıt 48 saatte TTL ile silinir
// (indeksler mongo.js'te). Yalnız BAŞARILI kayıtlar sayılır.
const crypto = require('crypto');
const { getDB } = require('../db/mongo');

const col = () => getDB().collection('registrations');
const LIMIT = 2;
const WINDOW_MS = 24 * 3600 * 1000;

const hashIp = (ip) => crypto.createHmac('sha256', (process.env.JWT_SECRET || '') + ':kayit-siniri')
  .update(String(ip || '')).digest('hex').slice(0, 32);

module.exports = {
  LIMIT,
  countRecent: (ip) => col().countDocuments({ ipHash: hashIp(ip), at: { $gte: new Date(Date.now() - WINDOW_MS) } }),
  record: (ip) => col().insertOne({ ipHash: hashIp(ip), at: new Date() })
};
