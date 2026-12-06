// Cloud image storage via Vercel Blob (PRIVATE store). Keeps big images out of
// MongoDB so a conversation can hold unlimited generated images.
//
// Privacy model: blobs are uploaded with access:'private' — they are NOT publicly
// reachable by URL (a raw GET returns 403). To show an image to its owner we mint
// a short-lived *presigned* URL (valid ~1h) that the browser loads directly from
// the CDN. So images stay private, yet the heavy bytes never pass through our
// server. Images are compressed to JPEG (q88) first — ~5x smaller than Gemini's PNG.
//
// Falls back to inline data URLs automatically when BLOB_READ_WRITE_TOKEN isn't
// set (e.g. local without setup) so image generation never breaks.
const { put, del, issueSignedToken, presignUrl } = require('@vercel/blob');
const sharp = require('sharp');

// Depo iki yolla açılır: BLOB_READ_WRITE_TOKEN (yerel) ya da Vercel'in OIDC kimliği + BLOB_STORE_ID
// (üretim). 17.10.2026'ya dek yalnız token'a bakılıyordu; üretimde token olmadığı için depo hiç
// denenmiyor, görseller sessizce veritabanına düşüyor, videolar kaydedilemiyordu.
function blobEnabled() {
  return !!(process.env.BLOB_READ_WRITE_TOKEN || process.env.BLOB_STORE_ID);
}

// Yalnız Vercel Blob adresleri: depolama anahtarı başka bir adrese ASLA gönderilmez, başka
// adresler imzalanmaz/silinmez (12.10.2026 güvenlik düzeltmesi).
function isBlobUrl(u) {
  try {
    const x = new URL(u);
    return x.protocol === 'https:' && x.hostname.endsWith('.blob.vercel-storage.com');
  } catch { return false; }
}

function pathnameOf(blobUrl) {
  try { return new URL(blobUrl).pathname.replace(/^\//, ''); } catch { return null; }
}

// Compress any image buffer → JPEG. Returns original on failure.
async function toJpeg(buffer) {
  try {
    return await sharp(buffer).jpeg({ quality: 88, mozjpeg: true }).toBuffer();
  } catch (e) {
    console.error('jpeg convert failed, using original:', e.message);
    return buffer;
  }
}

// Upload an image buffer → returns { url } (the private blob URL), or null.
async function uploadImage(buffer) {
  if (!blobEnabled()) return null;
  try {
    const jpeg = await toJpeg(buffer);
    const name = `gorseller/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.jpg`;
    const res = await put(name, jpeg, { access: 'private', contentType: 'image/jpeg' });
    return res && res.url ? { url: res.url } : null;
  } catch (e) {
    console.error('blob upload failed:', e.message);
    return null;
  }
}

// ── Presigned read URLs ──
// issueSignedToken is a control-plane call; cache its delegation token in memory
// and reuse it for all presigns until it's near expiry (presignUrl itself is local).
let _signed = null; // { delegationToken, clientSigningToken, validUntil }
async function getSignedToken() {
  const now = Date.now();
  if (_signed && _signed.validUntil - now > 5 * 60 * 1000) return _signed;
  const validUntil = now + 60 * 60 * 1000; // 1h
  _signed = await issueSignedToken({ pathname: '*', operations: ['get'], validUntil });
  return _signed;
}

// Turn a private blob URL into a browser-loadable presigned URL (valid ~1h).
// Returns null on failure (caller decides the fallback).
async function presign(blobUrl) {
  if (!blobEnabled() || !isBlobUrl(blobUrl)) return null;
  const pathname = pathnameOf(blobUrl);
  if (!pathname) return null;
  try {
    const t = await getSignedToken();
    const { presignedUrl } = await presignUrl(
      { clientSigningToken: t.clientSigningToken, delegationToken: t.delegationToken },
      { operation: 'get', pathname, access: 'private', validUntil: t.validUntil }
    );
    return presignedUrl || null;
  } catch (e) {
    console.error('blob presign failed:', e.message);
    return null;
  }
}

// Delete a stored blob by its URL. Best-effort: never throws.
async function deleteImage(url) {
  if (!blobEnabled() || !isBlobUrl(url)) return false;
  try { await del(url); return true; }
  catch (e) { console.error('blob delete failed:', e.message); return false; }
}

// Fetch a private blob (server-side) → { data: base64, mimeType }. Used for image-to-image editing
// (feeding the previous image back to the model). Kısa ömürlü imzalı bağlantıyla okunur: hem token
// hem OIDC kimliğinde çalışır, istekte ham anahtar hiç gönderilmez.
async function fetchAsBase64(url) {
  if (!isBlobUrl(url)) return null;
  try {
    const signed = await presign(url);
    if (!signed || !isBlobUrl(signed)) return null;
    const r = await fetch(signed, { redirect: 'error' });
    if (!r.ok) return null;
    const buf = Buffer.from(await r.arrayBuffer());
    return { data: buf.toString('base64'), mimeType: r.headers.get('content-type') || 'image/jpeg' };
  } catch {
    return null;
  }
}

// Gece temizliğinde depo sağlık testi: küçük bir dosya yükleyip siler. Sessiz arıza bir sonraki
// sabah settings.last_cron_run.blob alanında görünür.
async function selfTest() {
  if (!blobEnabled()) return 'kapali (kimlik yok)';
  try {
    const r = await put(`saglik/${Date.now()}.txt`, 'ok', { access: 'private', contentType: 'text/plain' });
    await del(r.url);
    return 'ok';
  } catch (e) { return 'HATA: ' + String(e.message || e).slice(0, 160); }
}

module.exports = { blobEnabled, isBlobUrl, toJpeg, uploadImage, presign, deleteImage, fetchAsBase64, selfTest };
