// Estimasi sampai produk PO 30D: 15-30 hari dari tanggal pemesanan (WIB).
// Hanya dipakai di teks WhatsApp order ke admin, tidak ditampilkan di website.
const PO_ETA_MIN_DAYS = 15;
const PO_ETA_MAX_DAYS = 30;
const HARI = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];
const BULAN = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];

// "Kamis, 14 Januari 2027"
function tglWib(date, addDays = 0) {
  const d = new Date(date.getTime() + 7 * 3600 * 1000 + addDays * 86400000);
  return `${HARI[d.getUTCDay()]}, ${d.getUTCDate()} ${BULAN[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

function poEtaLines(orderedAt) {
  const at = orderedAt ? new Date(orderedAt) : new Date();
  return [
    `Tanggal pesan: ${tglWib(at)}`,
    `Estimasi sampai produk PO 30D (${PO_ETA_MIN_DAYS}-${PO_ETA_MAX_DAYS} hari dari tanggal pesan):`,
    `*${tglWib(at, PO_ETA_MIN_DAYS)} s/d ${tglWib(at, PO_ETA_MAX_DAYS)}*`,
  ];
}

module.exports = { poEtaLines };
