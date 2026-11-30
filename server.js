import express from 'express';
import http from 'http';
import crypto from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';
import { WebSocketServer } from 'ws';
import { createClient } from '@libsql/client';
import webpush from 'web-push';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;

/* ---------- Base de données (fichier local, ou Turso si les variables sont définies) ---------- */
const db = createClient({
  url: process.env.TURSO_DATABASE_URL || 'file:fil.db',
  authToken: process.env.TURSO_AUTH_TOKEN,
});

await db.batch(
  [
    `CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      code TEXT NOT NULL UNIQUE,
      token_hash TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS contacts (
      user_id INTEGER NOT NULL,
      contact_id INTEGER NOT NULL,
      PRIMARY KEY (user_id, contact_id)
    )`,
    `CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      from_id INTEGER NOT NULL,
      to_id INTEGER NOT NULL,
      body TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      read INTEGER NOT NULL DEFAULT 0
    )`,
    `CREATE INDEX IF NOT EXISTS idx_messages_pair ON messages (from_id, to_id, id)`,
    `CREATE TABLE IF NOT EXISTS push_subs (
      endpoint TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  ],
  'write'
);

/* ---------- Clés VAPID (générées une fois, puis conservées dans la base) ---------- */
async function loadVapid() {
  if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
    return { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY };
  }
  const r = await db.execute("SELECT value FROM settings WHERE key = 'vapid'");
  if (r.rows.length) return JSON.parse(r.rows[0].value);
  const keys = webpush.generateVAPIDKeys();
  await db.execute({ sql: "INSERT INTO settings (key, value) VALUES ('vapid', ?)", args: [JSON.stringify(keys)] });
  return keys;
}
const vapid = await loadVapid();
webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:contact@example.com', vapid.publicKey, vapid.privateKey);

/* ---------- Utilitaires ---------- */
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // sans 0/O/1/I pour éviter les confusions
const hash = (s) => crypto.createHash('sha256').update(s).digest('hex');

function randomCode() {
  const bytes = crypto.randomBytes(8);
  let s = '';
  for (const b of bytes) s += ALPHABET[b % ALPHABET.length];
  return s.slice(0, 4) + '-' + s.slice(4);
}
function normalizeCode(input) {
  const s = String(input || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (s.length !== 8) return null;
  return s.slice(0, 4) + '-' + s.slice(4);
}
const cleanName = (s) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 30);

const publicUser = (u) => ({ id: Number(u.id), name: u.name });
const now = () => Date.now();

async function userByToken(token) {
  if (!token) return null;
  const r = await db.execute({ sql: 'SELECT * FROM users WHERE token_hash = ?', args: [hash(token)] });
  return r.rows[0] || null;
}
async function areContacts(a, b) {
  const r = await db.execute({
    sql: 'SELECT 1 FROM contacts WHERE user_id = ? AND contact_id = ?',
    args: [a, b],
  });
  return r.rows.length > 0;
}

/* ---------- Connexions temps réel ---------- */
// userId -> Set<{ ws, visible }>
const conns = new Map();
function sendTo(userId, payload) {
  const set = conns.get(userId);
  if (!set) return;
  const data = JSON.stringify(payload);
  for (const c of set) if (c.ws.readyState === 1) c.ws.send(data);
}
const isVisible = (userId) => [...(conns.get(userId) || [])].some((c) => c.visible);

async function pushTo(userId, payload) {
  const r = await db.execute({ sql: 'SELECT * FROM push_subs WHERE user_id = ?', args: [userId] });
  await Promise.all(
    r.rows.map(async (s) => {
      try {
        await webpush.sendNotification(
          { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
          JSON.stringify(payload),
          { TTL: 60 * 60 * 24 }
        );
      } catch (e) {
        if (e.statusCode === 404 || e.statusCode === 410) {
          await db.execute({ sql: 'DELETE FROM push_subs WHERE endpoint = ?', args: [s.endpoint] });
        } else {
          console.error('push error', e.statusCode || e.message);
        }
      }
    })
  );
}

/* ---------- API ---------- */
const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '20kb' }));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  next();
});

const wrap = (fn) => (req, res) => fn(req, res).catch((e) => {
  console.error(e);
  res.status(500).json({ error: 'Erreur serveur' });
});

// Limiteur très simple, en mémoire
const hits = new Map();
function limit(key, max, windowMs) {
  const t = now();
  const arr = (hits.get(key) || []).filter((x) => t - x < windowMs);
  if (arr.length >= max) return false;
  arr.push(t);
  hits.set(key, arr);
  return true;
}
setInterval(() => hits.clear(), 60 * 60 * 1000).unref();

const auth = wrap2(async (req, res, next) => {
  const h = req.headers.authorization || '';
  const user = await userByToken(h.startsWith('Bearer ') ? h.slice(7) : '');
  if (!user) return res.status(401).json({ error: 'Non connecté' });
  req.user = user;
  next();
});
function wrap2(fn) {
  return (req, res, next) => fn(req, res, next).catch((e) => {
    console.error(e);
    res.status(500).json({ error: 'Erreur serveur' });
  });
}

// Inscription : crée le compte + le code unique
app.post('/api/join', wrap(async (req, res) => {
  if (!limit('join:' + req.ip, 10, 60 * 60 * 1000)) return res.status(429).json({ error: 'Trop de tentatives, réessaie plus tard' });
  const name = cleanName(req.body.name);
  if (!name) return res.status(400).json({ error: 'Choisis un nom' });
  const token = crypto.randomBytes(32).toString('hex');
  for (let i = 0; i < 10; i++) {
    const code = randomCode();
    try {
      const r = await db.execute({
        sql: 'INSERT INTO users (name, code, token_hash, created_at) VALUES (?, ?, ?, ?)',
        args: [name, code, hash(token), now()],
      });
      return res.json({ token, user: { id: Number(r.lastInsertRowid), name, code } });
    } catch (e) {
      if (!String(e.message).includes('UNIQUE')) throw e; // collision de code : on retente
    }
  }
  res.status(500).json({ error: 'Impossible de créer le code' });
}));

app.get('/api/me', auth, wrap(async (req, res) => {
  const u = req.user;
  res.json({ id: Number(u.id), name: u.name, code: u.code });
}));

app.patch('/api/me', auth, wrap(async (req, res) => {
  const name = cleanName(req.body.name);
  if (!name) return res.status(400).json({ error: 'Nom invalide' });
  await db.execute({ sql: 'UPDATE users SET name = ? WHERE id = ?', args: [name, req.user.id] });
  res.json({ ok: true });
}));

// Liste des contacts avec dernier message et non-lus
app.get('/api/contacts', auth, wrap(async (req, res) => {
  const me = Number(req.user.id);
  const r = await db.execute({
    sql: `SELECT u.id, u.name,
      (SELECT body FROM messages m WHERE (m.from_id = u.id AND m.to_id = :me) OR (m.from_id = :me AND m.to_id = u.id) ORDER BY m.id DESC LIMIT 1) AS last_body,
      (SELECT created_at FROM messages m WHERE (m.from_id = u.id AND m.to_id = :me) OR (m.from_id = :me AND m.to_id = u.id) ORDER BY m.id DESC LIMIT 1) AS last_at,
      (SELECT COUNT(*) FROM messages m WHERE m.from_id = u.id AND m.to_id = :me AND m.read = 0) AS unread
      FROM contacts c JOIN users u ON u.id = c.contact_id WHERE c.user_id = :me`,
    args: { me },
  });
  res.json(r.rows.map((x) => ({
    id: Number(x.id), name: x.name, last_body: x.last_body, last_at: x.last_at == null ? null : Number(x.last_at), unread: Number(x.unread),
  })));
}));

// Ajouter quelqu'un avec son code (ajout réciproque)
app.post('/api/contacts', auth, wrap(async (req, res) => {
  if (!limit('add:' + req.user.id, 30, 60 * 60 * 1000)) return res.status(429).json({ error: 'Trop de tentatives' });
  const code = normalizeCode(req.body.code);
  if (!code) return res.status(400).json({ error: 'Code invalide (8 caractères)' });
  const r = await db.execute({ sql: 'SELECT id, name FROM users WHERE code = ?', args: [code] });
  const other = r.rows[0];
  if (!other) return res.status(404).json({ error: 'Aucun utilisateur avec ce code' });
  if (Number(other.id) === Number(req.user.id)) return res.status(400).json({ error: "C'est ton propre code" });
  const already = await areContacts(req.user.id, other.id);
  await db.batch([
    { sql: 'INSERT OR IGNORE INTO contacts (user_id, contact_id) VALUES (?, ?)', args: [req.user.id, other.id] },
    { sql: 'INSERT OR IGNORE INTO contacts (user_id, contact_id) VALUES (?, ?)', args: [other.id, req.user.id] },
  ], 'write');
  if (!already) {
    sendTo(Number(other.id), { type: 'contact', contact: publicUser(req.user) });
    if (!isVisible(Number(other.id))) {
      pushTo(Number(other.id), { title: 'fil', body: `${req.user.name} t'a ajouté`, tag: 'add-' + req.user.id, url: '/?c=' + req.user.id });
    }
  }
  res.json({ contact: publicUser(other) });
}));

app.get('/api/messages/:id', auth, wrap(async (req, res) => {
  const me = Number(req.user.id);
  const other = Number(req.params.id);
  if (!(await areContacts(me, other))) return res.status(403).json({ error: 'Pas dans tes contacts' });
  const before = Number(req.query.before) || Number.MAX_SAFE_INTEGER;
  const r = await db.execute({
    sql: `SELECT id, from_id, to_id, body, created_at FROM messages
      WHERE ((from_id = ? AND to_id = ?) OR (from_id = ? AND to_id = ?)) AND id < ?
      ORDER BY id DESC LIMIT 50`,
    args: [me, other, other, me, before],
  });
  res.json(r.rows.reverse().map((m) => ({
    id: Number(m.id), from: Number(m.from_id), to: Number(m.to_id), body: m.body, at: Number(m.created_at),
  })));
}));

app.post('/api/read/:id', auth, wrap(async (req, res) => {
  await db.execute({
    sql: 'UPDATE messages SET read = 1 WHERE from_id = ? AND to_id = ? AND read = 0',
    args: [Number(req.params.id), req.user.id],
  });
  res.json({ ok: true });
}));

app.get('/api/push/key', (req, res) => res.json({ key: vapid.publicKey }));

app.post('/api/push/subscribe', auth, wrap(async (req, res) => {
  const s = req.body || {};
  if (!s.endpoint || !s.keys?.p256dh || !s.keys?.auth) return res.status(400).json({ error: 'Abonnement invalide' });
  await db.execute({
    sql: `INSERT INTO push_subs (endpoint, user_id, p256dh, auth) VALUES (?, ?, ?, ?)
          ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth`,
    args: [s.endpoint, req.user.id, s.keys.p256dh, s.keys.auth],
  });
  res.json({ ok: true });
}));

app.post('/api/push/unsubscribe', auth, wrap(async (req, res) => {
  await db.execute({ sql: 'DELETE FROM push_subs WHERE endpoint = ? AND user_id = ?', args: [req.body?.endpoint || '', req.user.id] });
  res.json({ ok: true });
}));

// Fichiers publics à la racine : seule cette liste est servie (le reste, comme server.js, reste privé)
const PUBLIC_FILES = ['index.html', 'style.css', 'app.js', 'sw.js', 'manifest.webmanifest', 'icon.svg', 'icon-180.png', 'icon-192.png', 'icon-512.png'];
for (const f of PUBLIC_FILES) {
  const send = (req, res) => {
    if (f === 'sw.js') res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(path.join(__dirname, f));
  };
  app.get('/' + f, send);
  if (f === 'index.html') app.get('/', send);
}

/* ---------- WebSocket ---------- */
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 16 * 1024 });

async function handleSend(user, msg) {
  const me = Number(user.id);
  const to = Number(msg.to);
  const body = String(msg.body || '').trim().slice(0, 2000);
  if (!body || !to) return;
  if (!limit('msg:' + me, 60, 60 * 1000)) return sendTo(me, { type: 'error', error: 'Doucement, trop de messages' });
  if (!(await areContacts(me, to))) return;
  const t = now();
  const r = await db.execute({
    sql: 'INSERT INTO messages (from_id, to_id, body, created_at) VALUES (?, ?, ?, ?)',
    args: [me, to, body, t],
  });
  const message = { id: Number(r.lastInsertRowid), from: me, to, body, at: t, cid: msg.cid };
  sendTo(me, { type: 'message', message });   // écho vers tous les appareils de l'expéditeur
  sendTo(to, { type: 'message', message });
  if (!isVisible(to)) {
    pushTo(to, {
      title: user.name,
      body: body.length > 120 ? body.slice(0, 117) + '…' : body,
      tag: 'from-' + me,
      url: '/?c=' + me,
    });
  }
}

wss.on('connection', (ws) => {
  let user = null;
  const conn = { ws, visible: true };
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  const authTimer = setTimeout(() => { if (!user) ws.close(); }, 10000);

  ws.on('message', async (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    try {
      if (!user) {
        if (msg.type !== 'auth') return;
        const u = await userByToken(msg.token);
        if (!u) { ws.send(JSON.stringify({ type: 'unauthorized' })); return ws.close(); }
        user = u;
        clearTimeout(authTimer);
        conn.visible = msg.visible !== false;
        const id = Number(u.id);
        if (!conns.has(id)) conns.set(id, new Set());
        conns.get(id).add(conn);
        ws.send(JSON.stringify({ type: 'ready' }));
        return;
      }
      if (msg.type === 'presence') conn.visible = !!msg.visible;
      else if (msg.type === 'send') await handleSend(user, msg);
    } catch (e) {
      console.error('ws error', e);
    }
  });

  ws.on('close', () => {
    clearTimeout(authTimer);
    if (user) {
      const set = conns.get(Number(user.id));
      if (set) { set.delete(conn); if (!set.size) conns.delete(Number(user.id)); }
    }
  });
});

setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000).unref();

server.listen(PORT, () => console.log(`fil écoute sur http://localhost:${PORT}`));
