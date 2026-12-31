const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');

// Sama seperti Panel Toko lama: DATA_DIR diarahkan ke persistent volume Railway (/data).
// Kalau tidak diset, database disimpan di folder proyek (untuk development lokal).
const dataDir = process.env.DATA_DIR || path.join(__dirname, '..');
fs.mkdirSync(dataDir, { recursive: true });
const dbPath = path.join(dataDir, 'pearls.sqlite');

const db = new Database(dbPath);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.pragma('busy_timeout = 5000');

// fungsi bantu yang dipakai di query
db.function('now', { deterministic: false }, () => new Date().toISOString());
db.function('add_hours', { deterministic: false }, (h) => new Date(Date.now() + Number(h) * 3600 * 1000).toISOString());

const DEFAULT_SETTINGS = {
  store_name: 'Zupazupazuu Pearls',
  tagline: 'Mutiara air tawar & laut. Pilih kode, checkout, selesai.',
  store_open: 'true',
  closed_message: 'Toko sedang tutup. Nantikan sesi berikutnya ya.',
  admin_wa: '6285288461556',
  bank_info: 'BCA 5776322641 a.n. CV Sukses Mandiri Zupa',
  payment_hours: '24',
  notes: 'Semua produk all size / adjustable.\nOngkir JNT dibayar penerima saat paket sampai.\nPesanan diproses setelah pembayaran dikonfirmasi admin.',
  instagram_url: '',
  order_prefix: 'ZP',
  max_qty_per_code: '5',
  usd_rate: '18400', // kurs: 1 USD = Rp ... (untuk tampilan harga perkiraan dalam USD)
  ship_message: 'Halo {nama}, pesanan *{no_pesanan}* dari {toko} sudah dikirim ya!\n\n{items}\n\nKurir: {kurir}\nNo. resi: *{resi}*\nLacak: https://jet.co.id/track\n\nOngkir dibayar saat paket sampai. Terima kasih sudah belanja 🤍',
};

const NOW = "(strftime('%Y-%m-%dT%H:%M:%fZ','now'))";

db.exec(`
  CREATE TABLE IF NOT EXISTS products (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    code TEXT NOT NULL UNIQUE,
    name TEXT,
    collection TEXT,
    price INTEGER NOT NULL CHECK (price >= 0),
    stock INTEGER NOT NULL DEFAULT 0 CHECK (stock >= 0),
    supplier_code TEXT,
    material TEXT,
    pearl TEXT,
    category TEXT,
    needs_size INTEGER NOT NULL DEFAULT 0,
    note TEXT,
    active INTEGER NOT NULL DEFAULT 1,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT ${NOW},
    updated_at TEXT NOT NULL DEFAULT ${NOW}
  );

  CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_no TEXT UNIQUE,
    name TEXT NOT NULL,
    phone TEXT NOT NULL,
    email TEXT,
    address TEXT NOT NULL,
    province TEXT,
    city TEXT NOT NULL,
    district TEXT,
    postal_code TEXT,
    note TEXT,
    total INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'menunggu_bayar',
    courier TEXT NOT NULL DEFAULT 'JNT',
    resi TEXT,
    admin_note TEXT,
    created_at TEXT NOT NULL DEFAULT ${NOW},
    expires_at TEXT,
    paid_at TEXT,
    shipped_at TEXT,
    completed_at TEXT,
    cancelled_at TEXT,
    cancel_reason TEXT,
    resi_notified_at TEXT,
    resi_notify_error TEXT
  );
  CREATE INDEX IF NOT EXISTS orders_status_idx ON orders(status);
  CREATE INDEX IF NOT EXISTS orders_created_idx ON orders(created_at);

  CREATE TABLE IF NOT EXISTS order_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    product_code TEXT NOT NULL,
    supplier_code TEXT,
    size TEXT,
    price INTEGER NOT NULL,
    qty INTEGER NOT NULL CHECK (qty > 0)
  );
  CREATE INDEX IF NOT EXISTS order_items_order_idx ON order_items(order_id);

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`);

// migrasi: tambahkan kolom yang belum ada di database lama (tanpa menghapus data)
function ensureColumn(table, col, type) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
  if (!cols.includes(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
}
ensureColumn('products', 'collection', 'TEXT');
ensureColumn('products', 'po_close_date', 'TEXT'); // hari terakhir PO bisa dipesan (YYYY-MM-DD, WIB); NULL = tanpa batas
ensureColumn('products', 'stock_type', 'TEXT'); // 'po30' = PO 30 hari | 'ready' = ready stock
ensureColumn('order_items', 'stock_type', 'TEXT'); // status saat dipesan
// produk lama yang belum punya status ditebak dari kode 30D di nama; pilihan admin tidak pernah ditimpa
{
  const { guessStockType } = require('./stockType');
  const setType = db.prepare('UPDATE products SET stock_type = ? WHERE id = ?');
  const rows = db.prepare("SELECT id, name FROM products WHERE stock_type IS NULL OR stock_type = ''").all();
  db.transaction(() => { for (const p of rows) setType.run(guessStockType(p.name), p.id); })();
}
ensureColumn('products', 'photo', 'TEXT'); // nama file di DATA_DIR/photos
// foto etalase: 1 foto per nama koleksi
db.exec('CREATE TABLE IF NOT EXISTS collection_photos (collection TEXT PRIMARY KEY, photo TEXT NOT NULL)');

const insertSetting = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING');
for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) insertSetting.run(k, v);
// sekali saja: ganti nomor WA admin bawaan lama ke nomor brand ini (nomor yang sudah diubah admin tidak disentuh)
if (db.pragma('user_version', { simple: true }) < 1) {
  db.prepare("UPDATE settings SET value = ? WHERE key = 'admin_wa' AND value = '6285954893440'").run(DEFAULT_SETTINGS.admin_wa);
  db.pragma('user_version = 1');
}

// ---- lapisan kecil supaya kode query tetap rapi ----
// Parameter ditulis $1, $2, ... di SQL; boolean otomatis jadi 1/0;
// kolom boolean (active, needs_size) dikembalikan sebagai true/false.
const BOOL_COLS = ['active', 'needs_size'];
const stmtCache = new Map();

function prepare(sql) {
  let st = stmtCache.get(sql);
  if (!st) {
    st = db.prepare(sql.replace(/\$(\d+)/g, '@p$1'));
    stmtCache.set(sql, st);
  }
  return st;
}

function bindParams(params = []) {
  const obj = {};
  params.forEach((v, i) => {
    obj[`p${i + 1}`] = typeof v === 'boolean' ? (v ? 1 : 0) : v === undefined ? null : v;
  });
  return obj;
}

function fixRow(r) {
  if (!r) return r;
  for (const c of BOOL_COLS) if (c in r && r[c] !== null) r[c] = !!r[c];
  return r;
}

function query(sql, params = []) {
  try {
    const st = prepare(sql);
    const bound = bindParams(params);
    if (st.reader) {
      const rows = st.all(bound).map(fixRow);
      return { rows, rowCount: rows.length };
    }
    const info = st.run(bound);
    return { rows: [], rowCount: info.changes, lastInsertRowid: info.lastInsertRowid };
  } catch (e) {
    if (e.code === 'SQLITE_CONSTRAINT_UNIQUE') e.code = '23505';
    throw e;
  }
}

// Transaksi: dijalankan satu per satu (antre) supaya dua checkout/centang bayar
// tidak pernah saling tumpang-tindih.
let chain = Promise.resolve();
function withTx(fn) {
  const run = chain.then(async () => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const out = await fn({ query });
      db.exec('COMMIT');
      return out;
    } catch (e) {
      if (db.inTransaction) db.exec('ROLLBACK');
      throw e;
    }
  });
  chain = run.catch(() => {});
  return run;
}

function getSettings() {
  const s = { ...DEFAULT_SETTINGS };
  for (const r of db.prepare('SELECT key, value FROM settings').all()) s[r.key] = r.value;
  return s;
}

module.exports = { db, query, withTx, getSettings, DEFAULT_SETTINGS, dbPath, dataDir };
