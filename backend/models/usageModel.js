const { getDB } = require('../db/mongo');

const col = () => getDB().collection('usage');

// Her ücretlendirme (sohbet mesajı + görsel) için tek bir "harcama olayı" kaydı.
// Amaç: bakiye bir anda erirse "en son kim / hangi model / kaç kredi / kaç $ / ne
// zaman" sorusunu tek yerden yanıtlamak. Conversation mesajları silinse/temizlense
// bile bu log kalıcı kalır (mesajlara değil ayrı koleksiyona yazılır).
module.exports = {
  // Yanıtı bloklamaz — çağıran taraf .catch(() => {}) ile ateşle-unut kullanır.
  record: (entry) =>
    col().insertOne({ ...entry, at: entry.at || new Date().toISOString() }),

  // En son (at ↓) ya da en pahalı (credits ↓) olaylar; opsiyonel model/provider filtresi
  query: async ({ filter = {}, sort = 'recent', limit = 60 } = {}) => {
    const s = sort === 'top' ? { credits: -1 } : { at: -1 };
    return col().find(filter, { projection: { _id: 0 } }).sort(s).limit(limit).toArray();
  },

  // Hesap silinince: kayıtlar kalır, ad ve e-posta çıkarılır
  anonymizeUser: (userId) => col().updateMany({ userId }, { $unset: { email: '', name: '' } })
};
