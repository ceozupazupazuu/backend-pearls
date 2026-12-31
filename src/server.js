const path = require('path');
const express = require('express');
const multer = require('multer');
const ExcelJS = require('exceljs');
const fs = require('fs');
const crypto = require('crypto');
const { query, withTx, getSettings, DEFAULT_SETTINGS, dbPath, dataDir } = require('./db');
const pool = { query }; // nama lama, isinya SQLite
const auth = require('./auth');
const { poEtaLines } = require('./poEta');
const { todayWib, parseCloseDate, isPast } = require('./poClose');
const { normalizeStockType, guessStockType } = require('./stockType');

const app = express();
const PORT = process.env.PORT || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

const STATUSES = ['menunggu_bayar', 'dibayar', 'dikirim', 'selesai', 'batal'];

app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(express.json({ limit: '200kb' }));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  next();
});

// ---------- helper ----------
class HttpError extends Error {
  constructor(status, message, extra) { super(message); this.status = status; this.extra = extra; }
}
const bad = (msg, extra) => new HttpError(400, msg, extra);

function normCode(v) {
  return String(v ?? '').trim().toUpperCase().replace(/\s+/g, '');
}
const CODE_RE = /^[A-Z0-9][A-Z0-9\-_.\/]{0,39}$/;

function toInt(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? Math.round(v) : null;
  if (typeof v === 'object' && v.result !== undefined) return toInt(v.result); // sel formula Excel
  const digits = String(v).replace(/[^0-9-]/g, '');
  if (!digits || digits === '-') return null;
  const n = parseInt(digits, 10);
  return Number.isFinite(n) ? n : null;
}

function toBool(v, fallback = true) {
  if (v === null || v === undefined || v === '') return fallback;
  if (typeof v === 'boolean') return v;
  const s = String(v).trim().toLowerCase();
  if (['ya', 'y', 'yes', 'true', '1', 'aktif', 'on'].includes(s)) return true;
  if (['tidak', 'tdk', 'no', 'n', 'false', '0', 'nonaktif', 'off'].includes(s)) return false;
  return fallback;
}

function cellText(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') {
    if (v.richText) return v.richText.map(t => t.text).join('');
    if (v.text !== undefined) return String(v.text);
    if (v.result !== undefined) return String(v.result);
  }
  return String(v);
}

function normPhone(v) {
  let p = String(v ?? '').replace(/[^0-9+]/g, '').replace(/^\+/, '');
  if (p.startsWith('0')) p = '62' + p.slice(1);
  else if (p.startsWith('8')) p = '62' + p;
  return p;
}

// nilai yang dipakai front end pearls.zupazupazuu.id
const MATERIALS = { copper: 'Tembaga', silver: 'Silver 925' };
const PEARLS = { freshwater: 'Freshwater (air tawar)', akoya: 'Akoya', southsea: 'South Sea', tahitian: 'Tahitian' };
const CATEGORIES = { rings: 'Cincin', necklaces: 'Kalung', earrings: 'Anting', bracelets: 'Gelang' };

function normMaterial(v) {
  const s = String(v ?? '').trim().toLowerCase();
  if (!s) return null;
  if (['copper', 'tembaga', 'cu'].includes(s)) return 'copper';
  if (s.includes('silver') || s.includes('perak') || s === '925' || s === 's925') return 'silver';
  return undefined; // tidak dikenali
}
function normPearl(v) {
  const s = String(v ?? '').trim().toLowerCase();
  if (!s) return null;
  if (/fresh\s*water|tawar/.test(s)) return 'freshwater';
  if (/akoya|jepang|japan/.test(s)) return 'akoya';
  if (/south\s*sea|southsea|australia/.test(s)) return 'southsea';
  if (/tahiti/.test(s)) return 'tahitian';
  return undefined;
}
function normCategory(v) {
  const s = String(v ?? '').trim().toLowerCase();
  if (!s) return null;
  if (['rings', 'ring', 'cincin'].includes(s)) return 'rings';
  if (['necklaces', 'necklace', 'kalung'].includes(s)) return 'necklaces';
  if (['earrings', 'earring', 'anting', 'anting-anting'].includes(s)) return 'earrings';
  if (['bracelets', 'bracelet', 'gelang'].includes(s)) return 'bracelets';
  return undefined;
}

// CORS: front end ada di domain lain (GitHub Pages)
const ALLOWED_ORIGINS = (process.env.CORS_ORIGINS || 'https://pearls.zupazupazuu.id')
  .split(',').map(s => s.trim()).filter(Boolean);
function cors(req, res, next) {
  const origin = req.headers.origin;
  if (origin && (ALLOWED_ORIGINS.includes(origin) || ALLOWED_ORIGINS.includes('*'))) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Max-Age', '86400');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
}

const rupiah = n => 'Rp ' + Number(n || 0).toLocaleString('id-ID');
const clean = (v, max) => String(v ?? '').trim().slice(0, max);

// pembatas sederhana per IP
function limiter(max, windowMs) {
  const hits = new Map();
  return (req, res, next) => {
    const now = Date.now();
    const rec = hits.get(req.ip) || { n: 0, reset: now + windowMs };
    if (now > rec.reset) { rec.n = 0; rec.reset = now + windowMs; }
    rec.n++;
    hits.set(req.ip, rec);
    if (rec.n > max) return res.status(429).json({ error: 'Terlalu banyak permintaan. Coba lagi sebentar lagi.' });
    next();
  };
}

async function loadOrder(db, where, params) {
  const { rows } = await db.query(`SELECT * FROM orders WHERE ${where}`, params);
  if (!rows[0]) return null;
  const items = await db.query('SELECT product_code, supplier_code, size, price, qty, stock_type FROM order_items WHERE order_id = $1 ORDER BY id', [rows[0].id]);
  return { ...rows[0], items: items.rows };
}

function waMessage(settings, order) {
  const lines = [
    `Halo admin ${settings.store_name}, saya mau konfirmasi pesanan:`,
    '',
    `No. Pesanan: *${order.order_no}*`,
    ...order.items.map(i => `- ${i.product_code}${i.size ? ' (ukuran ' + i.size + ')' : ''} x${i.qty} = ${rupiah(i.price * i.qty)}${i.stock_type === 'po30' ? ' [PO 30 hari]' : ''}`),
    `Total: *${rupiah(order.total)}* (belum termasuk ongkir JNT, dibayar penerima)`,
    ...(order.items.some(i => i.stock_type === 'po30') ? ['', ...poEtaLines(order.created_at)] : []),
    '',
    `Nama: ${order.name}`,
    `No. HP: ${order.phone}`,
  ];
  if (order.email) lines.push(`Email: ${order.email}`);
  lines.push(`Alamat: ${[order.address, order.district, order.city, order.province].filter(Boolean).join(', ')}${order.postal_code ? ' ' + order.postal_code : ''}`);
  if (order.note) lines.push(`Catatan: ${order.note}`);
  if (settings.bank_info) lines.push('', 'Transfer ke:', settings.bank_info);
  lines.push('', 'Bukti transfer saya kirim di chat ini.');
  return lines.join('\n');
}

function waLink(settings, order) {
  const num = normPhone(settings.admin_wa);
  if (!num) return null;
  return `https://wa.me/${num}?text=${encodeURIComponent(waMessage(settings, order))}`;
}

// ---------- pesan resi ke customer ----------
function shipMessage(settings, order) {
  const items = order.items.map(i => `- ${i.product_code}${i.size ? ' (uk ' + i.size + ')' : ''} x${i.qty}`).join('\n');
  const vars = {
    nama: order.name, no_pesanan: order.order_no, toko: settings.store_name, items,
    kurir: order.courier || 'JNT', resi: order.resi || '', total: rupiah(order.total),
  };
  return String(settings.ship_message || DEFAULT_SETTINGS.ship_message)
    .replace(/\\n/g, '\n')
    .replace(/\{(\w+)\}/g, (m, k) => (vars[k] !== undefined ? vars[k] : m));
}

const FONNTE_TOKEN = process.env.FONNTE_TOKEN || '';

// Kirim WhatsApp otomatis lewat Fonnte (kalau FONNTE_TOKEN di-set)
async function sendWhatsApp(target, message) {
  if (!FONNTE_TOKEN) return { sent: false, error: null };
  try {
    const form = new FormData();
    form.append('target', target);
    form.append('message', message);
    form.append('countryCode', '62');
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 15000);
    const r = await fetch('https://api.fonnte.com/send', {
      method: 'POST', headers: { Authorization: FONNTE_TOKEN }, body: form, signal: ctrl.signal,
    });
    clearTimeout(t);
    const data = await r.json().catch(() => ({}));
    if (r.ok && data.status === true) return { sent: true, error: null };
    return { sent: false, error: String(data.reason || data.detail || `HTTP ${r.status}`).slice(0, 200) };
  } catch (e) {
    return { sent: false, error: e.name === 'AbortError' ? 'timeout ke Fonnte' : e.message.slice(0, 200) };
  }
}

async function notifyResi(orderId) {
  const s = await getSettings();
  const o = await loadOrder(pool, 'id = $1', [orderId]);
  const message = shipMessage(s, o);
  const wa_url = `https://wa.me/${o.phone}?text=${encodeURIComponent(message)}`;
  const r = await sendWhatsApp(o.phone, message);
  if (r.sent) await pool.query('UPDATE orders SET resi_notified_at = now(), resi_notify_error = NULL WHERE id = $1', [orderId]);
  else if (r.error) await pool.query('UPDATE orders SET resi_notify_error = $2 WHERE id = $1', [orderId, r.error]);
  const order = await loadOrder(pool, 'id = $1', [orderId]);
  return { order, notify: { auto: !!FONNTE_TOKEN, sent: r.sent, error: r.error, wa_url } };
}

// ---------- email resi (Resend, opsional) ----------
const RESEND_API_KEY = process.env.RESEND_API_KEY || '';
const escHtml = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function sendResiEmail(order, settings) {
  if (!RESEND_API_KEY) return { sent: false, error: 'RESEND_API_KEY belum diisi di Railway.' };
  if (!order.email) return { sent: false, error: 'Customer tidak mengisi email.' };
  const rows = order.items.map(i => `<tr><td style="padding:6px 8px;border-bottom:1px solid #eee">${escHtml(i.product_code)}${i.size ? ' (uk ' + escHtml(i.size) + ')' : ''}</td><td style="padding:6px 8px;border-bottom:1px solid #eee;text-align:center">${i.qty}</td></tr>`).join('');
  const html = `<div style="font-family:Arial,sans-serif;max-width:480px;margin:0 auto;color:#222">
    <h2 style="margin-bottom:4px">${escHtml(settings.store_name)}</h2>
    <p style="color:#666;margin-top:0">Konfirmasi Pengiriman Pesanan</p>
    <p>Halo ${escHtml(order.name)},</p>
    <p>Pesanan <strong>${escHtml(order.order_no)}</strong> sudah dikirim!</p>
    <p style="background:#f6f3ec;padding:12px 16px;border-radius:4px"><strong>No. resi ${escHtml(order.courier || 'JNT')}:</strong> ${escHtml(order.resi)}</p>
    <table style="width:100%;border-collapse:collapse;margin:16px 0;font-size:14px"><thead><tr>
      <th style="text-align:left;padding:6px 8px;border-bottom:2px solid #333">Kode</th>
      <th style="text-align:center;padding:6px 8px;border-bottom:2px solid #333">Qty</th></tr></thead><tbody>${rows}</tbody></table>
    <p>Total pesanan: <strong>${rupiah(order.total)}</strong></p>
    <p style="color:#666;font-size:13px">Lacak paket di aplikasi/website JNT. Ongkir dibayar saat paket sampai. Terima kasih sudah berbelanja :)</p></div>`;
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 10000);
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: process.env.EMAIL_FROM || 'onboarding@resend.dev',
        to: order.email,
        subject: `Pesanan ${order.order_no} sudah dikirim - ${settings.store_name}`,
        html,
      }),
      signal: ctrl.signal,
    });
    clearTimeout(t);
    if (!r.ok) {
      const body = await r.json().catch(() => ({}));
      return { sent: false, error: body.message || `Resend error (${r.status})` };
    }
    return { sent: true, error: null };
  } catch (e) {
    return { sent: false, error: e.name === 'AbortError' ? 'timeout ke Resend' : e.message };
  }
}

// ---------- packing slip / resi siap print (A5) ----------
function packingSlipHtml(order, settings) {
  const addr = [order.address, order.district, [order.city, order.province].filter(Boolean).join(', '), order.postal_code]
    .filter(Boolean).map(escHtml).join('<br>');
  const rows = order.items.map(i => `<tr><td>${escHtml(i.product_code)}${i.size ? ' · uk ' + escHtml(i.size) : ''}${i.supplier_code ? ' <span class="sup">[' + escHtml(i.supplier_code) + ']</span>' : ''}</td>
    <td style="text-align:center">${i.qty}</td><td style="text-align:right">${rupiah(i.price * i.qty)}</td></tr>`).join('');
  const tgl = v => (v ? new Date(v).toLocaleString('id-ID', { dateStyle: 'long', timeStyle: 'short', timeZone: 'Asia/Jakarta' }) : '-');
  return `<!DOCTYPE html><html lang="id"><head><meta charset="UTF-8"><title>Resi ${escHtml(order.order_no)}</title>
<style>
  @page{size:A5;margin:14mm} body{font-family:'Courier New',monospace;color:#1a1a1a;margin:0;padding:24px}
  .header{text-align:center;border-bottom:2px solid #1a1a1a;padding-bottom:12px;margin-bottom:16px}
  .header h1{margin:0;font-size:20px;letter-spacing:1px}.header .sub{font-size:11px;color:#555;margin-top:4px}
  .meta{display:flex;justify-content:space-between;gap:10px;font-size:12px;margin-bottom:16px;flex-wrap:wrap}
  .section{margin-bottom:16px}.section h2{font-size:11px;text-transform:uppercase;letter-spacing:1px;border-bottom:1px solid #ccc;padding-bottom:4px;margin:0 0 8px}
  .section p{margin:2px 0;font-size:13px;line-height:1.5}
  table{width:100%;border-collapse:collapse;font-size:12px} th{text-align:left;border-bottom:1px solid #1a1a1a;padding:6px 4px;font-size:11px;text-transform:uppercase}
  td{padding:6px 4px;border-bottom:1px dashed #ccc}.sup{color:#888;font-size:10px}
  .total td{border-bottom:none;border-top:2px solid #1a1a1a;font-weight:bold;padding-top:10px}
  .courier{margin-top:20px;border:2px solid #1a1a1a;padding:12px;text-align:center;font-size:14px;font-weight:bold}
  .note{margin-top:16px;font-size:10px;color:#777;text-align:center} @media print{.no-print{display:none}}
</style></head><body>
  <div class="header"><h1>${escHtml(settings.store_name)}</h1><div class="sub">RESI PENGIRIMAN / PACKING SLIP</div></div>
  <div class="meta"><div><strong>No. Pesanan:</strong> ${escHtml(order.order_no)}</div><div><strong>Tanggal Bayar:</strong> ${tgl(order.paid_at)}</div></div>
  <div class="section"><h2>Kirim Kepada</h2><p><strong>${escHtml(order.name)}</strong></p><p>+${escHtml(order.phone)}</p><p>${addr || '-'}</p>${order.note ? `<p><em>Catatan: ${escHtml(order.note)}</em></p>` : ''}</div>
  <div class="section"><h2>Isi Pesanan</h2><table><thead><tr><th>Kode</th><th style="text-align:center">Qty</th><th style="text-align:right">Harga</th></tr></thead>
  <tbody>${rows}<tr class="total"><td colspan="2">Total</td><td style="text-align:right">${rupiah(order.total)}</td></tr></tbody></table></div>
  <div class="courier">KURIR: ${escHtml(order.courier || 'JNT')} &nbsp;|&nbsp; ONGKIR DIBAYAR PENERIMA${order.resi ? '<br>RESI: ' + escHtml(order.resi) : ''}</div>
  <div class="note">Dicetak dari Toko Panel ${escHtml(settings.store_name)}</div>
  <div class="no-print" style="text-align:center;margin-top:20px"><button onclick="window.print()" style="padding:10px 20px;font-family:inherit;cursor:pointer">Print Resi</button></div>
</body></html>`;
}

// potong stok saat dicentang bayar; gagal kalau stok sudah tidak cukup
async function deductStock(client, orderId) {
  const { rows } = await client.query(
    'SELECT product_code, SUM(qty) AS qty FROM order_items WHERE order_id = $1 GROUP BY product_code ORDER BY product_code', [orderId]);
  for (const it of rows) {
    const r = await client.query(
      'UPDATE products SET stock = stock - $2, updated_at = now() WHERE code = $1 AND stock >= $2 RETURNING stock', [it.product_code, it.qty]);
    if (!r.rows[0]) {
      const ex = await client.query('SELECT stock FROM products WHERE code = $1', [it.product_code]);
      if (!ex.rows[0]) continue; // produk sudah dihapus: tidak ada stok yang dilacak
      throw bad(`Stok ${it.product_code} tinggal ${ex.rows[0].stock}, tidak cukup untuk ${it.qty} pcs. Kemungkinan sudah terjual ke pesanan lain yang dibayar duluan.`);
    }
  }
}
async function restoreStock(client, orderId) {
  const { rows } = await client.query('SELECT product_code, qty FROM order_items WHERE order_id = $1', [orderId]);
  for (const it of rows) {
    await client.query('UPDATE products SET stock = stock + $1, updated_at = now() WHERE code = $2', [it.qty, it.product_code]);
  }
}

// batalkan (dipakai admin & auto-expire); stok dikembalikan hanya kalau sudah dipotong (status dibayar)
async function cancelOrder(client, orderId, reason) {
  const { rows } = await client.query('SELECT id, status FROM orders WHERE id = $1', [orderId]);
  const o = rows[0];
  if (!o) throw new HttpError(404, 'Pesanan tidak ditemukan.');
  if (!['menunggu_bayar', 'dibayar'].includes(o.status)) {
    throw bad('Pesanan yang sudah dikirim/selesai/batal tidak bisa dibatalkan.');
  }
  if (o.status === 'dibayar') await restoreStock(client, orderId);
  await client.query(
    "UPDATE orders SET status = 'batal', cancelled_at = now(), cancel_reason = $2 WHERE id = $1",
    [orderId, reason || null]
  );
}

// ---------- API publik (dipakai front end) ----------
app.use('/api', (req, res, next) => (req.path.startsWith('/admin') ? next() : cors(req, res, next)));

app.get('/api/health', (req, res) => res.json({ ok: true }));

// ---------- banner (2 slot), disimpan di volume: DATA_DIR/banners ----------
const BANNER_DIR = path.join(dataDir, 'banners');
fs.mkdirSync(BANNER_DIR, { recursive: true });
const BANNER_SLOTS = [1, 2];
const bannerFile = slot => path.join(BANNER_DIR, `banner-${slot}.jpg`);
function bannerInfo(slot) {
  try {
    const st = fs.statSync(bannerFile(slot));
    return { slot, url: `/banners/banner-${slot}.jpg?v=${Math.round(st.mtimeMs)}`, updated_at: st.mtime.toISOString() };
  } catch { return { slot, url: null, updated_at: null }; }
}
// daftar banner untuk front end (url null = pakai foto bawaan di front end)
app.get('/api/banners', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(BANNER_SLOTS.map(bannerInfo));
});
app.get('/banners/:file', (req, res) => {
  const m = /^banner-([12])\.jpg$/.exec(req.params.file);
  if (!m || !fs.existsSync(bannerFile(m[1]))) return res.status(404).end();
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable'); // url berubah tiap ganti foto (?v=)
  res.type('jpg').sendFile(bannerFile(m[1]));
});

// ---------- foto kode & foto etalase (masing-masing 1), disimpan di volume: DATA_DIR/photos ----------
const PHOTO_DIR = path.join(dataDir, 'photos');
fs.mkdirSync(PHOTO_DIR, { recursive: true });
const PHOTO_RE = /^[a-f0-9]{24}\.jpg$/;
const photoUrl = f => (f ? `/photos/${f}` : null);
function savePhoto(file) {
  if (!file) throw bad('Pilih foto dulu.');
  const b = file.buffer;
  if (!(b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff)) throw bad('Format foto harus JPG.');
  const name = crypto.randomBytes(12).toString('hex') + '.jpg'; // nama baru tiap upload, jadi aman di-cache
  fs.writeFileSync(path.join(PHOTO_DIR, name), b);
  return name;
}
function removePhoto(name) {
  if (name && PHOTO_RE.test(name)) try { fs.unlinkSync(path.join(PHOTO_DIR, name)); } catch {}
}
app.get('/photos/:file', (req, res) => {
  const file = path.join(PHOTO_DIR, req.params.file);
  if (!PHOTO_RE.test(req.params.file) || !fs.existsSync(file)) return res.status(404).end();
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  res.type('jpg').sendFile(file);
});
// foto etalase untuk front end: { "Collection A": "/photos/xxx.jpg" }
app.get('/api/collections', async (req, res) => {
  const { rows } = await pool.query('SELECT collection, photo FROM collection_photos');
  res.setHeader('Cache-Control', 'no-store');
  res.json(Object.fromEntries(rows.map(r => [r.collection, photoUrl(r.photo)])));
});

// Arsipkan otomatis produk PO yang tanggal tutupnya sudah lewat. Dipanggil setiap daftar produk
// dibaca, saat checkout, dan lewat timer, jadi produk hilang dari toko tepat setelah pukul 23.59 WIB.
async function archiveClosedPo(db = pool) {
  const r = await db.query(
    "UPDATE products SET active = FALSE, updated_at = now() WHERE active = TRUE AND stock_type = 'po30' AND po_close_date < $1", [todayWib()]);
  if (r.rowCount) console.log(`Auto-arsip ${r.rowCount} produk PO yang sudah tutup.`);
}

// Format persis seperti yang dibaca index.html di repo zupazupazuu/pearls
app.get('/api/products', async (req, res) => {
  await archiveClosedPo();
  const { rows } = await pool.query(
    `SELECT code, name, collection, price, stock, material, pearl, category, needs_size, photo, po_close_date, stock_type FROM products
     WHERE active = TRUE
     ORDER BY sort_order, code`
  );
  res.setHeader('Cache-Control', 'no-store');
  res.json(rows.map(p => ({
    id: p.code,
    code: p.code,
    name: { en: p.name || p.code, id: p.name || p.code },
    collection: p.collection || null,
    material: p.material,
    pearl: p.pearl,
    category: p.category,
    price: p.price,
    stock: p.stock,
    needsSize: p.needs_size,
    photo: photoUrl(p.photo),
    poCloseDate: p.po_close_date || null,
    stockType: p.stock_type || 'ready',
  })));
});

app.get('/api/store', async (req, res) => {
  const s = await getSettings();
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    name: s.store_name,
    open: s.store_open === 'true',
    closed_message: s.closed_message,
    admin_wa: normPhone(s.admin_wa),
    notes: s.notes,
    bank_info: s.bank_info,
    payment_hours: Number(s.payment_hours) || 24,
    max_qty: Number(s.max_qty_per_code) || 5,
    usd_rate: Number(s.usd_rate) || 0,
  });
});

app.post('/api/orders', limiter(15, 60 * 60 * 1000), async (req, res) => {
  const s = await getSettings();
  if (s.store_open !== 'true') throw bad(s.closed_message || 'Toko sedang tutup.');

  const b = req.body || {};
  const name = clean(b.name, 100);
  const phone = normPhone(b.phone);
  const email = clean(b.email, 120);
  const address = clean(b.address, 500);
  const province = clean(b.province, 80);
  const city = clean(b.city, 120);
  const district = clean(b.district, 120);
  const postal_code = clean(b.postal_code ?? b.postal, 10).replace(/[^0-9]/g, '');
  const note = clean(b.note, 300);

  if (name.length < 2) throw bad('Nama penerima wajib diisi.');
  if (!/^62\d{8,13}$/.test(phone)) throw bad('Nomor WhatsApp tidak valid.');
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw bad('Email tidak valid.');
  if (address.length < 5) throw bad('Alamat pengiriman wajib diisi.');
  if (city.length < 2) throw bad('Kabupaten/kota wajib diisi.');

  // gabungkan baris yang sama (kode + ukuran), lalu hitung total per kode untuk stok
  const maxQty = Number(s.max_qty_per_code) || 5;
  const lines = new Map();
  for (const it of Array.isArray(b.items) ? b.items : []) {
    const code = normCode(it.code ?? it.id ?? it.pid);
    const qty = toInt(it.qty) ?? 1;
    const size = it.size ? clean(it.size, 10) : null;
    if (!code) continue;
    const key = `${code}|${size || ''}`;
    const prev = lines.get(key);
    lines.set(key, { code, size, qty: (prev ? prev.qty : 0) + qty });
  }
  if (lines.size === 0) throw bad('Keranjang masih kosong.');
  if (lines.size > 30) throw bad('Maksimal 30 item per pesanan.');
  const perCode = new Map();
  for (const l of lines.values()) {
    if (l.qty < 1) throw bad(`Jumlah untuk ${l.code} tidak valid.`);
    perCode.set(l.code, (perCode.get(l.code) || 0) + l.qty);
  }
  for (const [code, qty] of perCode) {
    if (qty > maxQty) throw bad(`Maksimal ${maxQty} pcs untuk kode ${code}.`, { code });
  }

  const hours = Number(s.payment_hours) || 24;
  const prefix = (s.order_prefix || 'ZP').replace(/[^A-Z0-9]/gi, '').toUpperCase() || 'ZP';

  await archiveClosedPo();
  const order = await withTx(async (c) => {
    const info = new Map();
    // stok hanya DICEK di sini; baru dipotong saat admin centang "sudah dibayar"
    for (const code of [...perCode.keys()].sort()) {
      const qty = perCode.get(code);
      const r = await c.query('SELECT price, supplier_code, needs_size, stock, active, po_close_date, stock_type FROM products WHERE code = $1', [code]);
      const p = r.rows[0];
      if (p && isPast(p.po_close_date)) throw bad(`Maaf, PO untuk ${code} sudah ditutup.`, { code, stock: 0 });
      if (!p || !p.active) throw bad(`Kode ${code} tidak ditemukan.`, { code, stock: 0 });
      if (p.stock === 0) throw bad(`Maaf, ${code} sudah habis.`, { code, stock: 0 });
      if (p.stock < qty) throw bad(`Stok ${code} tinggal ${p.stock}.`, { code, stock: p.stock });
      info.set(code, p);
    }
    const items = [...lines.values()].map(l => {
      const p = info.get(l.code);
      if (p.needs_size && !l.size) throw bad(`Pilih ukuran untuk ${l.code}.`, { code: l.code });
      return { product_code: l.code, size: p.needs_size ? l.size : null, qty: l.qty, price: p.price, supplier_code: p.supplier_code, stock_type: p.stock_type };
    });
    const total = items.reduce((t, i) => t + i.price * i.qty, 0);
    const ins = await c.query(
      `INSERT INTO orders (name, phone, email, address, province, city, district, postal_code, note, total, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, add_hours($11)) RETURNING id, created_at, expires_at`,
      [name, phone, email || null, address, province || null, city, district || null, postal_code || null, note || null, total, String(hours)]
    );
    const { id } = ins.rows[0];
    const d = new Date(new Date(ins.rows[0].created_at).getTime() + 7 * 3600 * 1000); // WIB
    const ymd = d.toISOString().slice(2, 10).replace(/-/g, '');
    const order_no = `${prefix}${ymd}-${String(id).padStart(4, '0')}`;
    await c.query('UPDATE orders SET order_no = $1 WHERE id = $2', [order_no, id]);
    for (const it of items) {
      await c.query(
        'INSERT INTO order_items (order_id, product_code, supplier_code, size, price, qty, stock_type) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [id, it.product_code, it.supplier_code, it.size, it.price, it.qty, it.stock_type]
      );
    }
    return { order_no, name, phone, email, address, province, city, district, postal_code, note, total, items, expires_at: ins.rows[0].expires_at };
  });

  res.status(201).json({
    order_no: order.order_no,
    total: order.total,
    expires_at: order.expires_at,
    items: order.items.map(({ product_code, size, qty, price }) => ({ code: product_code, size, qty, price })),
    bank_info: s.bank_info,
    wa_url: waLink(s, order),
  });
});

app.get('/api/orders/track', limiter(30, 15 * 60 * 1000), async (req, res) => {
  const order_no = clean(req.query.order_no, 40).toUpperCase();
  const phone = normPhone(req.query.phone);
  if (!order_no || !phone) throw bad('Isi nomor pesanan dan nomor HP.');
  const o = await loadOrder(pool, 'order_no = $1 AND phone = $2', [order_no, phone]);
  if (!o) throw new HttpError(404, 'Pesanan tidak ditemukan. Cek lagi nomor pesanan & nomor HP.');
  const s = await getSettings();
  res.json({
    order_no: o.order_no, status: o.status, total: o.total, courier: o.courier, resi: o.resi,
    created_at: o.created_at, expires_at: o.expires_at, paid_at: o.paid_at, shipped_at: o.shipped_at,
    items: o.items.map(i => ({ code: i.product_code, size: i.size, qty: i.qty, price: i.price })),
    bank_info: o.status === 'menunggu_bayar' ? s.bank_info : null,
    wa_url: o.status === 'menunggu_bayar' ? waLink(s, o) : null,
  });
});

// ---------- API admin ----------
const admin = express.Router();

admin.post('/login', auth.loginLimiter, (req, res) => {
  if (!auth.ready()) return res.status(503).json({ error: 'ADMIN_PASSWORD belum diisi di Railway (minimal 8 karakter).' });
  if (!auth.checkPassword(req.body?.password, req.body?.username)) {
    req.loginRecord.count++;
    return res.status(401).json({ error: 'Username atau password salah.' });
  }
  req.loginRecord.count = 0;
  auth.setSession(res, IS_PROD);
  res.json({ ok: true });
});
admin.post('/logout', (req, res) => { auth.clearSession(res); res.json({ ok: true }); });

admin.use(auth.requireAdmin);
admin.get('/me', (req, res) => res.json({ ok: true, wa_auto: !!FONNTE_TOKEN, email_ready: !!RESEND_API_KEY }));

admin.get('/stats', async (req, res) => {
  const counts = await pool.query('SELECT status, COUNT(*) AS n FROM orders GROUP BY status');
  const rev = await pool.query(`
    SELECT
      COALESCE(SUM(CASE WHEN date(paid_at, '+7 hours') = date('now', '+7 hours') THEN total END), 0) AS today,
      COALESCE(SUM(CASE WHEN strftime('%Y-%m', paid_at, '+7 hours') = strftime('%Y-%m', 'now', '+7 hours') THEN total END), 0) AS month
    FROM orders WHERE status IN ('dibayar','dikirim','selesai')`);
  const stock = await pool.query(`
    SELECT COALESCE(SUM(active), 0) AS active_products,
           COALESCE(SUM(CASE WHEN active = 1 AND stock = 0 THEN 1 ELSE 0 END), 0) AS sold_out,
           COALESCE(SUM(CASE WHEN active = 1 THEN stock END), 0) AS units,
           COALESCE(SUM(CASE WHEN active = 1 THEN stock * price END), 0) AS stock_value
    FROM products`);
  const byStatus = Object.fromEntries(STATUSES.map(s => [s, 0]));
  for (const r of counts.rows) byStatus[r.status] = r.n;
  res.json({ orders: byStatus, revenue: { today: Number(rev.rows[0].today), month: Number(rev.rows[0].month) }, stock: { ...stock.rows[0], stock_value: Number(stock.rows[0].stock_value) } });
});

// produk
admin.get('/products', async (req, res) => {
  await archiveClosedPo();
  const q = `%${clean(req.query.q, 60)}%`;
  const { rows } = await pool.query(
    `SELECT * FROM products WHERE code LIKE $1 OR COALESCE(supplier_code,'') LIKE $1 OR COALESCE(category,'') LIKE $1 OR COALESCE(collection,'') LIKE $1
     ORDER BY sort_order, code`, [q]);
  res.json(rows);
});

function closeDateFrom(v) {
  const d = parseCloseDate(v);
  if (d === null) throw bad('Tanggal tutup PO tidak valid.');
  if (isPast(d)) throw bad('Tanggal tutup PO sudah lewat.');
  return d || null;
}
// Diaktifkan lagi setelah PO tutup: tanggal lama dikosongkan, kalau tidak produk langsung terarsip lagi.
const clearPastDates = ids => pool.query(
  `UPDATE products SET po_close_date = NULL WHERE po_close_date < $1 AND id IN (${inList(ids, 1)})`, [todayWib(), ...ids]);

function productFromBody(b, partial = false) {
  const out = {};
  if (!partial || b.code !== undefined) {
    out.code = normCode(b.code);
    if (!CODE_RE.test(out.code)) throw bad('Kode hanya boleh huruf, angka, - _ . / (maks 40 karakter).');
  }
  if (!partial || b.price !== undefined) {
    out.price = toInt(b.price);
    if (out.price === null || out.price < 0) throw bad('Harga tidak valid.');
  }
  if (!partial || b.stock !== undefined) {
    out.stock = toInt(b.stock) ?? 0;
    if (out.stock < 0) throw bad('Stok tidak boleh minus.');
  }
  for (const k of ['supplier_code', 'note', 'name']) {
    if (!partial || b[k] !== undefined) out[k] = clean(b[k], 200) || null;
  }
  if (!partial || b.collection !== undefined) out.collection = clean(b.collection, 60) || null;
  const enums = { material: [normMaterial, MATERIALS], pearl: [normPearl, PEARLS], category: [normCategory, CATEGORIES] };
  for (const [k, [fn, list]] of Object.entries(enums)) {
    if (partial && b[k] === undefined) continue;
    const v = fn(b[k]);
    if (v === undefined) throw bad(`${{ material: 'Material', pearl: 'Jenis mutiara', category: 'Kategori' }[k]} tidak dikenali. Pilihan: ${Object.values(list).join(', ')}.`);
    out[k] = v;
  }
  if (!partial || b.needs_size !== undefined) out.needs_size = toBool(b.needs_size, false);
  if (!partial || b.active !== undefined) out.active = toBool(b.active, true);
  if (!partial || b.sort_order !== undefined) out.sort_order = toInt(b.sort_order) ?? 0;
  if (!partial || b.po_close_date !== undefined) out.po_close_date = closeDateFrom(b.po_close_date);
  const type = normalizeStockType(b.stock_type);
  if (type === null) throw bad('Status harus PO 30D atau ready stock.');
  if (type) out.stock_type = type;
  else if (out.po_close_date) out.stock_type = 'po30'; // diberi tanggal tutup = PO
  else if (!partial) out.stock_type = guessStockType(out.name);
  if (out.stock_type === 'ready') out.po_close_date = null; // ready stock tidak punya tanggal tutup
  return out;
}

admin.post('/products', async (req, res) => {
  const p = productFromBody(req.body || {});
  try {
    const { rows } = await pool.query(
      `INSERT INTO products (code, name, collection, price, stock, supplier_code, material, pearl, category, needs_size, note, active, sort_order, po_close_date, stock_type)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
      [p.code, p.name, p.collection, p.price, p.stock, p.supplier_code, p.material, p.pearl, p.category, p.needs_size, p.note, p.active, p.sort_order, p.po_close_date, p.stock_type]);
    res.status(201).json(rows[0]);
  } catch (e) {
    if (e.code === '23505') throw bad(`Kode ${p.code} sudah ada.`);
    throw e;
  }
});

admin.patch('/products/:id', async (req, res) => {
  const p = productFromBody(req.body || {}, true);
  const keys = Object.keys(p);
  if (!keys.length) throw bad('Tidak ada perubahan.');
  const sets = keys.map((k, i) => `${k} = $${i + 2}`).join(', ');
  if (p.active) await clearPastDates([req.params.id]);
  try {
    const { rows } = await pool.query(
      `UPDATE products SET ${sets}, updated_at = now() WHERE id = $1 RETURNING *`,
      [req.params.id, ...keys.map(k => p[k])]);
    if (!rows[0]) throw new HttpError(404, 'Produk tidak ditemukan.');
    res.json(rows[0]);
  } catch (e) {
    if (e.code === '23505') throw bad(`Kode ${p.code} sudah ada.`);
    throw e;
  }
});

// aksi checklist banyak produk sekaligus
function inList(ids, offset = 0) {
  return ids.map((_, i) => `$${i + 1 + offset}`).join(',');
}
function idList(v) {
  const ids = (Array.isArray(v) ? v : []).map(x => toInt(x)).filter(x => x > 0);
  if (!ids.length) throw bad('Belum ada produk yang dicentang.');
  if (ids.length > 5000) throw bad('Terlalu banyak produk sekaligus.');
  return ids;
}
admin.post('/products/bulk-stock', async (req, res) => {
  const ids = idList(req.body?.ids);
  const mode = req.body?.mode;
  const value = toInt(req.body?.value);
  if (value === null || value < 0) throw bad('Jumlah stok tidak valid.');
  const expr = { set: '$1', add: 'stock + $1', subtract: 'MAX(stock - $1, 0)' }[mode];
  if (!expr) throw bad('Mode harus set, add, atau subtract.');
  const r = await pool.query(`UPDATE products SET stock = ${expr}, updated_at = now() WHERE id IN (${inList(ids, 1)})`, [value, ...ids]);
  res.json({ updated: r.rowCount });
});
admin.post('/products/bulk-archive', async (req, res) => {
  const ids = idList(req.body?.ids);
  const archived = req.body?.archived !== false;
  if (!archived) await clearPastDates(ids);
  const r = await pool.query(`UPDATE products SET active = $1, updated_at = now() WHERE id IN (${inList(ids, 1)})`, [!archived, ...ids]);
  res.json({ updated: r.rowCount, archived });
});
// tanggal tutup PO untuk banyak produk sekaligus ('' = hapus tanggal, PO buka terus)
admin.post('/products/bulk-po-close', async (req, res) => {
  const ids = idList(req.body?.ids);
  const date = closeDateFrom(req.body?.po_close_date);
  const r = await pool.query(`UPDATE products SET po_close_date = $1${date ? ", stock_type = 'po30'" : ''}, updated_at = now() WHERE id IN (${inList(ids, 1)})`, [date, ...ids]);
  res.json({ updated: r.rowCount, po_close_date: date });
});
// ceklis PO 30D / ready stock untuk banyak produk sekaligus
admin.post('/products/bulk-stock-type', async (req, res) => {
  const ids = idList(req.body?.ids);
  const type = normalizeStockType(req.body?.stock_type);
  if (!type) throw bad('Status harus PO 30D atau ready stock.');
  const r = await pool.query(`UPDATE products SET stock_type = $1${type === 'ready' ? ', po_close_date = NULL' : ''}, updated_at = now() WHERE id IN (${inList(ids, 1)})`, [type, ...ids]);
  res.json({ updated: r.rowCount, stock_type: type });
});
admin.post('/products/bulk-delete', async (req, res) => {
  const ids = idList(req.body?.ids);
  const { rows } = await pool.query(`DELETE FROM products WHERE id IN (${inList(ids)}) RETURNING photo`, ids);
  rows.forEach(r => removePhoto(r.photo));
  res.json({ deleted: rows.length });
});

admin.delete('/products/:id', async (req, res) => {
  const { rows } = await pool.query('DELETE FROM products WHERE id = $1 RETURNING photo', [req.params.id]);
  if (rows[0]) removePhoto(rows[0].photo);
  res.json({ ok: true });
});

// foto per kode (1 foto): upload = ganti foto lama
const photoUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024 } });
async function setProductPhoto(id, file) {
  const { rows } = await pool.query('SELECT photo FROM products WHERE id = $1', [id]);
  if (!rows[0]) throw new HttpError(404, 'Produk tidak ditemukan.');
  const photo = file === null ? null : savePhoto(file);
  await pool.query('UPDATE products SET photo = $2, updated_at = now() WHERE id = $1', [id, photo]);
  removePhoto(rows[0].photo);
  return { photo };
}
admin.post('/products/:id/photo', photoUpload.single('file'), async (req, res) => res.json(await setProductPhoto(req.params.id, req.file)));
admin.delete('/products/:id/photo', async (req, res) => res.json(await setProductPhoto(req.params.id, null)));

// foto etalase (1 foto per koleksi)
admin.get('/collections', async (req, res) => {
  const { rows } = await pool.query(
    `SELECT p.collection AS name, COUNT(*) AS n, c.photo FROM products p
     LEFT JOIN collection_photos c ON c.collection = p.collection
     WHERE COALESCE(p.collection, '') <> '' GROUP BY p.collection`);
  rows.sort((a, b) => a.name.localeCompare(b.name, 'id', { numeric: true, sensitivity: 'base' }));
  res.json(rows);
});
async function setCollectionPhoto(rawName, file) {
  const name = clean(rawName, 60);
  if (!name) throw bad('Nama etalase kosong.');
  const { rows } = await pool.query('SELECT photo FROM collection_photos WHERE collection = $1', [name]);
  if (file === null) await pool.query('DELETE FROM collection_photos WHERE collection = $1', [name]);
  else await pool.query(
    'INSERT INTO collection_photos (collection, photo) VALUES ($1, $2) ON CONFLICT (collection) DO UPDATE SET photo = EXCLUDED.photo',
    [name, savePhoto(file)]);
  if (rows[0]) removePhoto(rows[0].photo);
  return { ok: true };
}
admin.post('/collections/photo', photoUpload.single('file'), async (req, res) => res.json(await setCollectionPhoto(req.body?.name, req.file)));
admin.post('/collections/photo-delete', async (req, res) => res.json(await setCollectionPhoto(req.body?.name, null)));

const TEMPLATE_COLS = [
  { header: 'kode', key: 'code', width: 16 },
  { header: 'koleksi', key: 'collection', width: 18 },
  { header: 'harga', key: 'price', width: 14 },
  { header: 'stok', key: 'stock', width: 8 },
  { header: 'material', key: 'material', width: 14 },
  { header: 'mutiara', key: 'pearl', width: 22 },
  { header: 'kategori', key: 'category', width: 12 },
  { header: 'kode_supplier', key: 'supplier_code', width: 16 },
  { header: 'pakai_ukuran', key: 'needs_size', width: 13 },
  { header: 'nama', key: 'name', width: 20 },
  { header: 'catatan', key: 'note', width: 30 },
  { header: 'aktif', key: 'active', width: 8 },
  { header: 'urutan', key: 'sort_order', width: 8 },
  { header: 'ketersediaan', key: 'stock_type', width: 14 },
  { header: 'tanggal_tutup_po', key: 'po_close_date', width: 18 },
];

async function sendWorkbook(res, wb, filename) {
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  await wb.xlsx.write(res);
  res.end();
}

function styleHeader(ws) {
  ws.getRow(1).font = { bold: true };
  ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEDE7DB' } };
  ws.views = [{ state: 'frozen', ySplit: 1 }];
}

admin.get('/products/template.xlsx', async (req, res) => {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('produk');
  ws.columns = TEMPLATE_COLS;
  ws.addRow({ code: 'P001', collection: 'Collection A', price: 450000, stock: 3, material: 'silver', pearl: 'freshwater', category: 'cincin', supplier_code: 'SZ925', needs_size: 'tidak', name: '', note: '', active: 'ya', sort_order: 1 });
  ws.addRow({ code: 'P002', collection: 'Collection B', price: 125000, stock: 10, material: 'tembaga', pearl: 'tahitian', category: 'kalung', supplier_code: 'LE', needs_size: 'tidak', name: '', note: '', active: 'ya', sort_order: 2 });
  styleHeader(ws);
  const info = wb.addWorksheet('petunjuk');
  [
    ['Kolom wajib: kode, harga. Kolom lain boleh kosong.'],
    ['kode: unik, huruf/angka (contoh P001). Ini yang dilihat & diketik pembeli.'],
    ['harga: angka rupiah tanpa titik (450000). "Rp 450.000" juga bisa.'],
    ['stok: jumlah tersedia. Saat upload pilih "ganti stok" atau "tambah stok".'],
    ['koleksi: nama koleksi, contoh "Collection A". Di toko, kode dikelompokkan per koleksi dengan judul "Collection A · Mutiara Air Tawar · perak 925".'],
    ['material: tembaga atau silver (opsional)'],
    ['mutiara: freshwater / akoya / south sea / tahitian (opsional)'],
    ['kategori: cincin / kalung / anting / gelang (opsional)'],
    ['kode_supplier: kode internal, TIDAK tampil ke pembeli.'],
    ['pakai_ukuran: ya = pembeli pilih ukuran 4–13; tidak = all size / adjustable (default tidak).'],
    ['nama: opsional. Kosong = yang tampil di toko adalah kodenya.'],
    ['aktif: ya / tidak. "tidak" = disembunyikan dari toko.'],
    ['urutan: angka kecil tampil duluan.'],
    ['ketersediaan: PO 30D atau ready stock. Kosong = produk baru ditebak dari kode 30D di nama, produk lama tidak berubah.'],
    ['tanggal_tutup_po: hari terakhir PO bisa dipesan, contoh 31/01/2027 (opsional). Setelah itu produk otomatis diarsipkan. Kosong = buka terus.'],
    ['Kode yang sudah ada akan di-update, kode baru akan ditambahkan.'],
  ].forEach(r => info.addRow(r));
  info.getColumn(1).width = 90;
  await sendWorkbook(res, wb, 'template-produk-pearls.xlsx');
});

admin.get('/products/export.xlsx', async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM products ORDER BY sort_order, code');
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('produk');
  ws.columns = TEMPLATE_COLS;
  rows.forEach(r => ws.addRow({
    ...r,
    material: MATERIALS[r.material] || '', pearl: PEARLS[r.pearl] || '', category: CATEGORIES[r.category] || '',
    needs_size: r.needs_size ? 'ya' : 'tidak', active: r.active ? 'ya' : 'tidak',
    stock_type: r.stock_type === 'po30' ? 'PO 30D' : 'ready stock',
  }));
  styleHeader(ws);
  await sendWorkbook(res, wb, `produk-pearls-${new Date().toISOString().slice(0, 10)}.xlsx`);
});

admin.post('/products/import', upload.single('file'), async (req, res) => {
  if (!req.file) throw bad('File Excel belum dipilih.');
  const stockMode = req.body?.stock_mode === 'add' ? 'add' : 'set';
  const wb = new ExcelJS.Workbook();
  try { await wb.xlsx.load(req.file.buffer); } catch { throw bad('File tidak terbaca. Pastikan formatnya .xlsx.'); }
  const ws = wb.worksheets[0];
  if (!ws) throw bad('Sheet kosong.');

  const aliases = {
    code: ['kode', 'code', 'kode produk', 'kode_produk', 'sku'],
    price: ['harga', 'price', 'harga jual', 'harga_jual'],
    stock: ['stok', 'stock', 'qty', 'jumlah'],
    supplier_code: ['kode_supplier', 'kode supplier', 'supplier', 'supplier_code'],
    category: ['kategori', 'category', 'jenis'],
    material: ['material', 'bahan', 'logam'],
    pearl: ['mutiara', 'pearl', 'jenis mutiara', 'jenis_mutiara', 'batu'],
    needs_size: ['pakai_ukuran', 'pakai ukuran', 'ukuran', 'size', 'needs_size'],
    name: ['nama', 'name', 'nama produk'],
    collection: ['koleksi', 'collection', 'nama koleksi', 'nama_koleksi'],
    note: ['catatan', 'note', 'keterangan'],
    active: ['aktif', 'active', 'status'],
    sort_order: ['urutan', 'sort', 'sort_order', 'no'],
    stock_type: ['ketersediaan', 'po_ready', 'stock_type'],
    po_close_date: ['tanggal_tutup_po', 'tanggal tutup po', 'tutup_po', 'tutup po', 'po_close_date'],
  };
  const colIdx = {};
  ws.getRow(1).eachCell((cell, col) => {
    const h = cellText(cell.value).trim().toLowerCase();
    for (const [key, names] of Object.entries(aliases)) if (names.includes(h)) colIdx[key] = col;
  });
  if (!colIdx.code || !colIdx.price) throw bad('Baris pertama harus berisi judul kolom minimal "kode" dan "harga". Download template untuk contoh.');

  const parsed = [];
  const errors = [];
  const seen = new Set();
  ws.eachRow((row, n) => {
    if (n === 1) return;
    const get = k => (colIdx[k] ? row.getCell(colIdx[k]).value : undefined);
    const code = normCode(cellText(get('code')));
    if (!code) return; // baris kosong
    if (!CODE_RE.test(code)) return errors.push({ row: n, code, error: 'Format kode tidak valid' });
    if (seen.has(code)) return errors.push({ row: n, code, error: 'Kode dobel di file' });
    const price = toInt(get('price'));
    if (price === null || price < 0) return errors.push({ row: n, code, error: 'Harga kosong/tidak valid' });
    const stock = colIdx.stock ? toInt(get('stock')) : null;
    if (stock !== null && stock < 0) return errors.push({ row: n, code, error: 'Stok minus' });
    const material = colIdx.material ? normMaterial(cellText(get('material'))) : undefined;
    const pearl = colIdx.pearl ? normPearl(cellText(get('pearl'))) : undefined;
    const category = colIdx.category ? normCategory(cellText(get('category'))) : undefined;
    if (colIdx.material && material === undefined) return errors.push({ row: n, code, error: 'Material harus tembaga/silver' });
    if (colIdx.pearl && pearl === undefined) return errors.push({ row: n, code, error: 'Mutiara harus freshwater/akoya/south sea/tahitian' });
    if (colIdx.category && category === undefined) return errors.push({ row: n, code, error: 'Kategori harus cincin/kalung/anting/gelang' });
    const closeCell = get('po_close_date');
    const po_close_date = colIdx.po_close_date ? parseCloseDate(closeCell instanceof Date ? closeCell : cellText(closeCell)) : undefined;
    if (po_close_date === null) return errors.push({ row: n, code, error: 'Tanggal tutup PO tidak valid (contoh 31/01/2027)' });
    let stock_type = normalizeStockType(cellText(get('stock_type')));
    if (stock_type === null) return errors.push({ row: n, code, error: 'Ketersediaan harus PO 30D atau ready stock' });
    if (stock_type === 'ready' && po_close_date) return errors.push({ row: n, code, error: 'Ready stock tidak boleh punya tanggal tutup PO' });
    if (!stock_type && po_close_date) stock_type = 'po30';
    seen.add(code);
    parsed.push({
      code, price, stock,
      supplier_code: colIdx.supplier_code ? clean(cellText(get('supplier_code')), 200) || null : undefined,
      material, pearl, category,
      needs_size: colIdx.needs_size ? toBool(cellText(get('needs_size')), false) : undefined,
      name: colIdx.name ? clean(cellText(get('name')), 200) || null : undefined,
      collection: colIdx.collection ? clean(cellText(get('collection')), 60) || null : undefined,
      note: colIdx.note ? clean(cellText(get('note')), 200) || null : undefined,
      active: colIdx.active ? toBool(cellText(get('active')), true) : undefined,
      sort_order: colIdx.sort_order ? toInt(get('sort_order')) ?? 0 : undefined,
      stock_type: stock_type || undefined,
      po_close_date: stock_type === 'ready' ? null : po_close_date === undefined ? undefined : po_close_date || null,
    });
  });
  if (parsed.length > 5000) throw bad('Maksimal 5000 baris per upload.');

  let added = 0, updated = 0;
  await withTx(async (c) => {
    for (const p of parsed) {
      const ex = await c.query('SELECT id FROM products WHERE code = $1', [p.code]);
      if (ex.rows[0]) {
        const fields = { price: p.price };
        for (const k of ['supplier_code', 'material', 'pearl', 'category', 'needs_size', 'name', 'collection', 'note', 'active', 'sort_order', 'po_close_date', 'stock_type']) if (p[k] !== undefined) fields[k] = p[k];
        const keys = Object.keys(fields);
        let sets = keys.map((k, i) => `${k} = $${i + 2}`).join(', ');
        const vals = keys.map(k => fields[k]);
        if (p.stock !== null) {
          vals.push(p.stock);
          sets += stockMode === 'add' ? `, stock = stock + $${vals.length + 1}` : `, stock = $${vals.length + 1}`;
        }
        await c.query(`UPDATE products SET ${sets}, updated_at = now() WHERE id = $1`, [ex.rows[0].id, ...vals]);
        updated++;
      } else {
        await c.query(
          `INSERT INTO products (code, name, collection, price, stock, supplier_code, material, pearl, category, needs_size, note, active, sort_order, po_close_date, stock_type)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
          [p.code, p.name ?? null, p.collection ?? null, p.price, p.stock ?? 0, p.supplier_code ?? null, p.material ?? null, p.pearl ?? null, p.category ?? null,
           p.needs_size ?? false, p.note ?? null, p.active ?? true, p.sort_order ?? 0, p.po_close_date ?? null, p.stock_type || guessStockType(p.name)]);
        added++;
      }
    }
  });
  res.json({ added, updated, errors, stock_mode: stockMode });
});

// pesanan
admin.get('/orders', async (req, res) => {
  const params = [];
  const where = [];
  if (STATUSES.includes(req.query.status)) { params.push(req.query.status); where.push(`o.status = $${params.length}`); }
  const q = clean(req.query.q, 60);
  if (q) {
    params.push(`%${q}%`);
    const i = params.length;
    where.push(`(o.order_no LIKE $${i} OR o.name LIKE $${i} OR o.phone LIKE $${i} OR COALESCE(o.resi,'') LIKE $${i}
      OR EXISTS (SELECT 1 FROM order_items x WHERE x.order_id = o.id AND x.product_code LIKE $${i}))`);
  }
  const limit = Math.min(toInt(req.query.limit) || 100, 500);
  const { rows: orderRows } = await pool.query(
    `SELECT o.* FROM orders o
     ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
     ORDER BY o.created_at DESC LIMIT ${limit}`, params);
  const rows = orderRows.map(o => ({ ...o, items: [] }));
  if (rows.length) {
    const byId = new Map(rows.map(o => [o.id, o]));
    const ph = rows.map((_, i) => `$${i + 1}`).join(',');
    const its = await pool.query(
      `SELECT order_id, product_code AS code, supplier_code, size, qty, price, stock_type FROM order_items WHERE order_id IN (${ph}) ORDER BY id`,
      rows.map(o => o.id));
    for (const it of its.rows) { const { order_id, ...rest } = it; byId.get(order_id).items.push(rest); }
  }
  const st = await getSettings();
  res.json(rows.map(o => {
    if (!o.resi) return o;
    const msg = shipMessage(st, { ...o, items: o.items.map(i => ({ product_code: i.code, size: i.size, qty: i.qty })) });
    return { ...o, resi_wa_url: `https://wa.me/${o.phone}?text=${encodeURIComponent(msg)}` };
  }));
});

async function transition(id, from, sql, params = []) {
  return withTx(async (c) => {
    const { rows } = await c.query('SELECT status FROM orders WHERE id = $1', [id]);
    if (!rows[0]) throw new HttpError(404, 'Pesanan tidak ditemukan.');
    if (!from.includes(rows[0].status)) throw bad(`Status sekarang "${rows[0].status}", aksi ini tidak bisa dilakukan.`);
    await c.query(sql, [id, ...params]);
    return loadOrder(c, 'id = $1', [id]);
  });
}

admin.post('/orders/:id/pay', async (req, res) => {
  res.json(await withTx(async (c) => {
    const { rows } = await c.query('SELECT status FROM orders WHERE id = $1', [req.params.id]);
    if (!rows[0]) throw new HttpError(404, 'Pesanan tidak ditemukan.');
    if (rows[0].status !== 'menunggu_bayar') throw bad(`Status sekarang "${rows[0].status}", aksi ini tidak bisa dilakukan.`);
    await deductStock(c, req.params.id);
    await c.query("UPDATE orders SET status = 'dibayar', paid_at = now() WHERE id = $1", [req.params.id]);
    return loadOrder(c, 'id = $1', [req.params.id]);
  }));
});

// batalkan centang "sudah dibayar" (salah klik): stok yang tadi dipotong dikembalikan,
// batas bayar dihitung ulang dari sekarang.
admin.post('/orders/:id/unpay', async (req, res) => {
  const s = await getSettings();
  res.json(await withTx(async (c) => {
    const { rows } = await c.query('SELECT status FROM orders WHERE id = $1', [req.params.id]);
    if (!rows[0]) throw new HttpError(404, 'Pesanan tidak ditemukan.');
    if (rows[0].status !== 'dibayar') throw bad(`Status sekarang "${rows[0].status}", aksi ini tidak bisa dilakukan.`);
    await restoreStock(c, req.params.id);
    await c.query(
      "UPDATE orders SET status = 'menunggu_bayar', paid_at = NULL, expires_at = add_hours($2) WHERE id = $1",
      [req.params.id, String(Number(s.payment_hours) || 24)]);
    return loadOrder(c, 'id = $1', [req.params.id]);
  }));
});

// halaman resi / packing slip siap print (buka di tab baru)
admin.get('/orders/:id/resi.html', async (req, res) => {
  const o = await loadOrder(pool, 'id = $1', [req.params.id]);
  if (!o) throw new HttpError(404, 'Pesanan tidak ditemukan.');
  res.type('html').send(packingSlipHtml(o, await getSettings()));
});

// kirim resi via email ke customer
admin.post('/orders/:id/email', async (req, res) => {
  const o = await loadOrder(pool, 'id = $1', [req.params.id]);
  if (!o) throw new HttpError(404, 'Pesanan tidak ditemukan.');
  if (!o.resi) throw bad('Isi nomor resi dulu sebelum kirim email.');
  const r = await sendResiEmail(o, await getSettings());
  if (!r.sent) throw bad(r.error);
  res.json({ sent: true });
});

admin.post('/orders/:id/ship', async (req, res) => {
  const resi = clean(req.body?.resi, 60).toUpperCase().replace(/\s+/g, '');
  if (resi.length < 6) throw bad('Nomor resi tidak valid.');
  const courier = clean(req.body?.courier, 30) || 'JNT';
  await transition(req.params.id, ['dibayar', 'dikirim'],
    "UPDATE orders SET status = 'dikirim', resi = $2, courier = $3, shipped_at = COALESCE(shipped_at, now()) WHERE id = $1",
    [resi, courier]);
  res.json(await notifyResi(req.params.id));
});

// kirim ulang pesan resi ke customer
admin.post('/orders/:id/notify', async (req, res) => {
  const { rows } = await pool.query('SELECT status, resi FROM orders WHERE id = $1', [req.params.id]);
  if (!rows[0]) throw new HttpError(404, 'Pesanan tidak ditemukan.');
  if (!rows[0].resi) throw bad('Pesanan ini belum punya nomor resi.');
  res.json(await notifyResi(req.params.id));
});

admin.post('/orders/:id/complete', async (req, res) => {
  res.json(await transition(req.params.id, ['dikirim'],
    "UPDATE orders SET status = 'selesai', completed_at = now() WHERE id = $1"));
});

admin.post('/orders/:id/cancel', async (req, res) => {
  const reason = clean(req.body?.reason, 200);
  const o = await withTx(async (c) => { await cancelOrder(c, req.params.id, reason || 'dibatalkan admin'); return loadOrder(c, 'id = $1', [req.params.id]); });
  res.json(o);
});

admin.patch('/orders/:id', async (req, res) => {
  const note = clean(req.body?.admin_note, 500);
  const { rows } = await pool.query('UPDATE orders SET admin_note = $2 WHERE id = $1 RETURNING id', [req.params.id, note || null]);
  if (!rows[0]) throw new HttpError(404, 'Pesanan tidak ditemukan.');
  res.json(await loadOrder(pool, 'id = $1', [req.params.id]));
});

admin.get('/orders/export.xlsx', async (req, res) => {
  const status = STATUSES.includes(req.query.status) ? req.query.status : null;
  const { rows } = await pool.query(
    `SELECT o.*, i.product_code, i.supplier_code, i.size, i.qty, i.price
     FROM orders o JOIN order_items i ON i.order_id = o.id
     ${status ? 'WHERE o.status = $1' : ''} ORDER BY o.created_at, i.id`, status ? [status] : []);
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('pesanan');
  ws.columns = [
    { header: 'no_pesanan', key: 'order_no', width: 18 },
    { header: 'tanggal', key: 'created', width: 18 },
    { header: 'status', key: 'status', width: 15 },
    { header: 'kode', key: 'product_code', width: 12 },
    { header: 'kode_supplier', key: 'supplier_code', width: 14 },
    { header: 'ukuran', key: 'size', width: 8 },
    { header: 'qty', key: 'qty', width: 6 },
    { header: 'harga', key: 'price', width: 12 },
    { header: 'nama', key: 'name', width: 20 },
    { header: 'no_hp', key: 'phone', width: 15 },
    { header: 'email', key: 'email', width: 20 },
    { header: 'alamat', key: 'address', width: 40 },
    { header: 'kecamatan', key: 'district', width: 16 },
    { header: 'kota', key: 'city', width: 16 },
    { header: 'provinsi', key: 'province', width: 16 },
    { header: 'kode_pos', key: 'postal_code', width: 9 },
    { header: 'catatan', key: 'note', width: 20 },
    { header: 'total_pesanan', key: 'total', width: 13 },
    { header: 'resi', key: 'resi', width: 18 },
  ];
  rows.forEach(r => ws.addRow({
    ...r,
    created: new Date(r.created_at).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' }),
  }));
  styleHeader(ws);
  await sendWorkbook(res, wb, `pesanan-${status || 'semua'}-${new Date().toISOString().slice(0, 10)}.xlsx`);
});

// pengaturan
admin.get('/settings', async (req, res) => res.json(await getSettings()));
admin.put('/settings', async (req, res) => {
  const b = req.body || {};
  for (const key of Object.keys(DEFAULT_SETTINGS)) {
    if (b[key] === undefined) continue;
    let v = String(b[key]).slice(0, 2000);
    if (key === 'store_open') v = toBool(v, true) ? 'true' : 'false';
    if (key === 'admin_wa') v = normPhone(v);
    if (['payment_hours', 'max_qty_per_code'].includes(key)) v = String(Math.max(1, toInt(v) || 1));
    if (key === 'usd_rate') {
      const r = toInt(v);
      if (!r || r < 1000 || r > 100000) throw bad('Kurs USD tidak masuk akal. Isi angka rupiah per 1 USD, misalnya 18400.');
      v = String(r);
    }
    await pool.query('INSERT INTO settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [key, v]);
  }
  res.json(await getSettings());
});

// banner: upload (JPEG, sudah dikecilkan di browser oleh Toko Panel) & kembalikan ke bawaan
const bannerUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 12 * 1024 * 1024 } });
admin.get('/banners', (req, res) => res.json(BANNER_SLOTS.map(bannerInfo)));
admin.post('/banners/:slot', bannerUpload.single('file'), (req, res) => {
  const slot = Number(req.params.slot);
  if (!BANNER_SLOTS.includes(slot)) throw bad('Slot banner hanya 1 atau 2.');
  const f = req.file;
  if (!f) throw bad('Pilih foto dulu.');
  const isJpeg = f.buffer.length > 3 && f.buffer[0] === 0xff && f.buffer[1] === 0xd8 && f.buffer[2] === 0xff;
  if (!isJpeg) throw bad('Format foto harus JPG.');
  const tmp = bannerFile(slot) + '.tmp';
  fs.writeFileSync(tmp, f.buffer);
  fs.renameSync(tmp, bannerFile(slot));
  res.json(bannerInfo(slot));
});
admin.delete('/banners/:slot', (req, res) => {
  const slot = Number(req.params.slot);
  if (!BANNER_SLOTS.includes(slot)) throw bad('Slot banner hanya 1 atau 2.');
  try { fs.unlinkSync(bannerFile(slot)); } catch {}
  res.json(bannerInfo(slot));
});

app.use('/api/admin', admin);
app.use('/api', (req, res) => res.status(404).json({ error: 'Endpoint tidak ada.' }));

// ---------- halaman ----------
const pub = path.join(__dirname, '..', 'public');
app.use(express.static(pub, { extensions: ['html'], maxAge: IS_PROD ? '5m' : 0 }));

// ---------- error ----------
app.use((err, req, res, next) => {
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.message, ...(err.extra || {}) });
  if (err instanceof multer.MulterError) return res.status(400).json({ error: req.path.includes('/banners/') ? 'Foto banner terlalu besar (maks 12 MB).' : /\/photo$/.test(req.path) ? 'Foto terlalu besar (maks 8 MB).' : 'File terlalu besar (maks 5 MB).' });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Data tidak valid.' });
  console.error(err);
  res.status(500).json({ error: 'Terjadi kesalahan di server.' });
});

// ---------- batalkan otomatis pesanan yang lewat batas bayar ----------
async function expireOrders() {
  try {
    const { rows } = await pool.query(
      "SELECT id FROM orders WHERE status = 'menunggu_bayar' AND expires_at < now() LIMIT 200");
    for (const r of rows) {
      await withTx(c => cancelOrder(c, r.id, 'otomatis: lewat batas waktu bayar')).catch(() => {});
    }
    if (rows.length) console.log(`Auto-batal ${rows.length} pesanan yang lewat batas bayar.`);
  } catch (e) {
    console.error('expireOrders gagal:', e.message);
  }
}

app.listen(PORT, () => {
  console.log(`Server jalan di port ${PORT}`);
  console.log(`Database: ${dbPath}`);
});
setInterval(expireOrders, 5 * 60 * 1000);
expireOrders();
const autoArchive = () => archiveClosedPo().catch(e => console.error('Auto-arsip PO gagal:', e.message));
setInterval(autoArchive, 5 * 60 * 1000);
autoArchive();
