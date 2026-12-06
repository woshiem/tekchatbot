// Express 4, async işleyicilerdeki hataları yakalamaz: reddedilen promise isteği yanıtsız bırakır
// ve Vercel 10 sn sonra 504 döner (12.10.2026: girişte şifre alanına nesne gönderen istekler
// fonksiyonu boşuna meşgul ediyordu). Bu yama her route işleyicisinin döndürdüğü promise'i
// next(err)'e bağlar; hata server.js'teki son hata işleyicisine düşer ve istek hemen kapanır.
// (express-async-errors paketinin yaptığı yamanın aynısı, Express 4.x Layer üzerinde.)
const Layer = require('express/lib/router/layer');

if (!Layer.prototype.__asyncPatched) {
  const original = Layer.prototype.handle_request;
  Layer.prototype.handle_request = function handleRequest(req, res, next) {
    const fn = this.handle;
    if (fn.length > 3) return original.call(this, req, res, next);   // hata ara katmanı
    try {
      const out = fn(req, res, next);
      if (out && typeof out.catch === 'function') out.catch(next);
    } catch (err) {
      next(err);
    }
  };
  Layer.prototype.__asyncPatched = true;
}
