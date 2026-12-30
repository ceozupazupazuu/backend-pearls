// Status ketersediaan produk: 'po30' = pre-order 30 hari (kode 30D), 'ready' = ready stock.
const STOCK_TYPES = ['po30', 'ready'];

function normalizeStockType(v) {
  const s = String(v || '').trim().toLowerCase();
  if (!s) return '';
  if (/^(po|pre-?order)?\s*30\s*(d|hari)?$|^(po|pre-?order)$/.test(s)) return 'po30';
  if (/^ready(\s*stoc?k)?$/.test(s)) return 'ready';
  return STOCK_TYPES.includes(s) ? s : null; // null = tidak valid
}

// Tebakan dari nama produk, mis. "TS925 - 30D - Amethyst Round Earrings" = PO 30 hari.
function guessStockType(name) {
  return /(^|[^a-z0-9])30D(?![a-z0-9])/i.test(name || '') ? 'po30' : 'ready';
}

module.exports = { STOCK_TYPES, normalizeStockType, guessStockType };
