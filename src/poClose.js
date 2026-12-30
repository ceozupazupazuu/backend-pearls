// Tanggal tutup PO: disimpan sebagai 'YYYY-MM-DD' = hari TERAKHIR bisa dipesan (WIB).
// Lewat pukul 23.59 WIB di tanggal itu, produk otomatis diarsipkan.
function todayWib() {
  return new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
}

// Terima '2027-01-31', '31/01/2027', '31-1-2027', objek Date, atau angka tanggal Excel.
// Hasil: 'YYYY-MM-DD', '' kalau kosong, null kalau tidak valid.
function parseCloseDate(v) {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString().slice(0, 10);
  const s = String(v).trim();
  if (!s) return '';
  if (/^\d{5}(\.\d+)?$/.test(s)) return new Date((Math.floor(Number(s)) - 25569) * 86400000).toISOString().slice(0, 10);
  let y, m, d, x;
  if ((x = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s))) [, y, m, d] = x;
  else if ((x = /^(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{4})$/.exec(s))) [, d, m, y] = x;
  else return null;
  const out = `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
  const t = new Date(out + 'T00:00:00Z');
  return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === out ? out : null;
}

const isPast = (date) => !!date && date < todayWib();

module.exports = { todayWib, parseCloseDate, isPast };
