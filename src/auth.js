const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { dataDir } = require('./db');

// Kunci untuk menandatangani sesi login. Pakai SESSION_SECRET kalau diisi;
// kalau tidak, dibuat acak sekali lalu disimpan di volume supaya login tetap berlaku setelah deploy ulang.
function loadSecret() {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  const file = path.join(dataDir, 'session-secret');
  try {
    const saved = fs.readFileSync(file, 'utf8').trim();
    if (saved.length >= 32) return saved;
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const secret = crypto.randomBytes(48).toString('hex');
  fs.writeFileSync(file, secret, { mode: 0o600 });
  return secret;
}
const SECRET = loadSecret();
const USERNAME = (process.env.ADMIN_USERNAME || 'admin').trim();
const PASSWORD = process.env.ADMIN_PASSWORD || '';
const COOKIE = 'zp_admin';
const SESSION_HOURS = 12;

if (!PASSWORD || PASSWORD.length < 8) {
  console.warn('PERINGATAN: ADMIN_PASSWORD belum di-set atau kurang dari 8 karakter. Login admin dimatikan.');
}
if (SECRET.length < 32) {
  console.warn('PERINGATAN: SESSION_SECRET kurang dari 32 karakter. Login admin dimatikan.');
}

const ready = () => PASSWORD.length >= 8 && SECRET.length >= 32;

function sign(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
  return `${body}.${sig}`;
}

function verify(token) {
  if (!token || !ready()) return null;
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const expected = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString());
    if (!p.exp || p.exp < Date.now()) return null;
    return p;
  } catch {
    return null;
  }
}

function same(x, y) {
  const a = crypto.createHash('sha256').update(String(x)).digest();
  const b = crypto.createHash('sha256').update(String(y)).digest();
  return crypto.timingSafeEqual(a, b);
}
function checkPassword(input, username) {
  if (!ready() || typeof input !== 'string') return false;
  const userOk = same(String(username ?? '').trim().toLowerCase(), USERNAME.toLowerCase());
  const passOk = same(input, PASSWORD);
  return userOk && passOk;
}

function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > -1) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function setSession(res, secure) {
  const token = sign({ role: 'admin', exp: Date.now() + SESSION_HOURS * 3600 * 1000 });
  res.setHeader('Set-Cookie',
    `${COOKIE}=${token}; HttpOnly; Path=/; SameSite=Strict; Max-Age=${SESSION_HOURS * 3600}${secure ? '; Secure' : ''}`);
}

function clearSession(res) {
  res.setHeader('Set-Cookie', `${COOKIE}=; HttpOnly; Path=/; SameSite=Strict; Max-Age=0`);
}

function requireAdmin(req, res, next) {
  const session = verify(parseCookies(req.headers.cookie)[COOKIE]);
  if (!session) return res.status(401).json({ error: 'Silakan login dulu.' });
  next();
}

// Pembatas percobaan login sederhana: 10 kali gagal / 15 menit per IP
const attempts = new Map();
function loginLimiter(req, res, next) {
  const ip = req.ip;
  const now = Date.now();
  const rec = attempts.get(ip) || { count: 0, reset: now + 15 * 60 * 1000 };
  if (now > rec.reset) { rec.count = 0; rec.reset = now + 15 * 60 * 1000; }
  if (rec.count >= 10) return res.status(429).json({ error: 'Terlalu banyak percobaan. Coba lagi 15 menit lagi.' });
  req.loginRecord = rec;
  attempts.set(ip, rec);
  next();
}

module.exports = { checkPassword, setSession, clearSession, requireAdmin, loginLimiter, ready };
