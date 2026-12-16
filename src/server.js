import 'dotenv/config';
import express from 'express';
import multer from 'multer';
import OpenAI from 'openai';
import makeWASocket, { DisconnectReason, fetchLatestBaileysVersion, useMultiFileAuthState } from '@whiskeysockets/baileys';
import QRCode from 'qrcode';
import pino from 'pino';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = path.resolve(process.env.DATA_DIR || '.data');
const AUTH_DIR = path.join(DATA_DIR, 'whatsapp-auth');
fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new Database(path.join(DATA_DIR, 'bot.sqlite'));
db.pragma('journal_mode = WAL');
db.exec(`
  CREATE TABLE IF NOT EXISTS chats (
    jid TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('contact','group')),
    allowed INTEGER NOT NULL DEFAULT 0,
    added_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    jid TEXT NOT NULL,
    direction TEXT NOT NULL CHECK(direction IN ('in','out')),
    body TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS messages_chat_time ON messages(jid, created_at);
  CREATE TABLE IF NOT EXISTS style_samples (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    body TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS drafts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    jid TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`);
db.prepare("INSERT OR IGNORE INTO settings(key,value) VALUES ('auto_send','false')").run();

const app = express();
app.use(express.json({ limit: '1mb' }));
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024 } });

function auth(req, res, next) {
  const expected = process.env.DASHBOARD_PASSWORD;
  if (!expected || expected === 'change-this-before-deploying') {
    return res.status(503).send('Set a strong DASHBOARD_PASSWORD before using the dashboard.');
  }
  const header = req.headers.authorization || '';
  const encoded = header.startsWith('Basic ') ? header.slice(6) : '';
  let supplied = '';
  try { supplied = Buffer.from(encoded, 'base64').toString('utf8').split(':').slice(1).join(':'); } catch {}
  if (supplied !== expected) {
    res.setHeader('WWW-Authenticate', 'Basic realm="WhatsApp Bot Dashboard"');
    return res.status(401).send('Authentication required');
  }
  next();
}
app.use(auth);
app.use(express.static(path.resolve('public')));

let sock = null;
let qrDataUrl = null;
let connectionState = 'disconnected';
let reconnecting = false;
let openai = null;
if (process.env.OPENAI_API_KEY) openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

const getSetting = key => db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value;
const setSetting = (key, value) => db.prepare('INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, String(value));
const getAllowed = jid => Boolean(db.prepare('SELECT allowed FROM chats WHERE jid=?').get(jid)?.allowed);
const cleanText = message => {
  const m = message?.message;
  if (!m) return '';
  return m.conversation || m.extendedTextMessage?.text ||
    m.imageMessage?.caption || m.videoMessage?.caption || '';
};

function upsertChat(jid, name, kind) {
  if (!jid || jid === 'status@broadcast' || jid.endsWith('@broadcast')) return;
  db.prepare(`INSERT INTO chats(jid,name,kind,allowed) VALUES (?,?,?,0)
    ON CONFLICT(jid) DO UPDATE SET name=CASE WHEN excluded.name='' THEN chats.name ELSE excluded.name END,
    kind=excluded.kind`).run(jid, name || jid, kind);
}

function isGroupTrigger(message) {
  const context = message?.message?.extendedTextMessage?.contextInfo ||
    message?.message?.imageMessage?.contextInfo ||
    message?.message?.videoMessage?.contextInfo;
  const myId = sock?.user?.id?.split(':')[0];
  const mentions = context?.mentionedJid || [];
  const mentionedMe = myId && mentions.some(id => id.split('@')[0].split(':')[0] === myId);
  const quotedMe = myId && context?.participant?.split('@')[0].split(':')[0] === myId;
  return Boolean(mentionedMe || quotedMe);
}

function saveMessage(id, jid, direction, body) {
  return db.prepare('INSERT OR IGNORE INTO messages(id,jid,direction,body) VALUES (?,?,?,?)').run(id, jid, direction, body).changes > 0;
}

async function makeReply(jid, incoming) {
  if (!openai) throw new Error('OPENAI_API_KEY is not configured');
  const history = db.prepare('SELECT direction,body FROM messages WHERE jid=? ORDER BY rowid DESC LIMIT 14').all(jid).reverse();
  const style = db.prepare('SELECT body FROM style_samples ORDER BY RANDOM() LIMIT 35').all().map(x => x.body);
  const chatName = db.prepare('SELECT name FROM chats WHERE jid=?').get(jid)?.name || 'this contact';
  const prompt = [
    'Write a natural WhatsApp reply in the account owner’s usual texting style.',
    'Use the style samples as examples of wording, abbreviations, punctuation and emoji habits. Do not copy a sample verbatim unless it fits.',
    'Keep the reply concise and relevant. Do not invent facts, commitments, availability, or personal experiences.',
    'If the incoming message needs a decision, private information, or a sensitive/high-stakes response that is not clear from context, return exactly: NEEDS_HUMAN_REVIEW',
    'Return only the message text, with no explanation.',
    '',
    'Style samples (messages written by the account owner):',
    ...style.map(s => '- ' + s),
    '',
    'Recent conversation context:',
    ...history.map(m => (m.direction === 'in' ? 'Them: ' : 'Me: ') + m.body),
    '',
    'Latest incoming message from ' + chatName + ':',
    incoming
  ].join('\n');
  const result = await openai.chat.completions.create({
    model: process.env.OPENAI_MODEL || 'gpt-4.1-mini',
    messages: [{ role: 'system', content: 'You draft WhatsApp messages. Never claim to have done something the account owner has not confirmed.' }, { role: 'user', content: prompt }],
    temperature: 0.7,
    max_tokens: 180
  });
  return result.choices?.[0]?.message?.content?.trim() || '';
}

async function handleIncoming(message) {
  const jid = message?.key?.remoteJid;
  const id = message?.key?.id;
  if (!jid || !id || message.key.fromMe || jid === 'status@broadcast' || jid.endsWith('@broadcast')) return;

  // CRITICAL: check explicit allowlist before extracting or storing message text or calling AI.
  if (!getAllowed(jid)) return;

  const isGroup = jid.endsWith('@g.us');
  if (isGroup && !isGroupTrigger(message)) return;

  const body = cleanText(message).trim();
  if (!body) return;
  if (!saveMessage(id, jid, 'in', body)) return;

  // Avoid rapid-fire group replies and repeated processing.
  const recent = db.prepare("SELECT created_at FROM messages WHERE jid=? AND direction='out' ORDER BY rowid DESC LIMIT 1").get(jid);
  if (recent && Date.now() - new Date(recent.created_at + 'Z').getTime() < 30000) return;

  try {
    const reply = await makeReply(jid, body);
    if (!reply || reply === 'NEEDS_HUMAN_REVIEW') {
      db.prepare('INSERT INTO drafts(jid,body) VALUES (?,?)').run(jid, reply === 'NEEDS_HUMAN_REVIEW' ? 'Needs your review before replying.' : 'No reply generated.');
      return;
    }
    if (getSetting('auto_send') !== 'true') {
      db.prepare('INSERT INTO drafts(jid,body) VALUES (?,?)').run(jid, reply);
      return;
    }
    // Re-check allowlist immediately before sending, in case it was disabled while AI was working.
    if (!getAllowed(jid) || !sock) return;
    await sock.sendMessage(jid, { text: reply });
    saveMessage('out-' + id, jid, 'out', reply);
  } catch (error) {
    console.error('Reply generation/send failed:', error?.message || error);
  }
}

async function connectWhatsApp() {
  if (reconnecting) return;
  reconnecting = true;
  try {
    fs.mkdirSync(AUTH_DIR, { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    const { version } = await fetchLatestBaileysVersion();
    sock = makeWASocket({
      version,
      auth: state,
      logger: pino({ level: 'silent' }),
      markOnlineOnConnect: false,
      syncFullHistory: false,
      generateHighQualityLinkPreview: false
    });
    sock.ev.on('creds.update', saveCreds);
    sock.ev.on('connection.update', async update => {
      if (update.qr) qrDataUrl = await QRCode.toDataURL(update.qr);
      if (update.connection === 'open') {
        connectionState = 'connected';
        qrDataUrl = null;
        try {
          const groups = await sock.groupFetchAllParticipating();
          for (const [jid, group] of Object.entries(groups)) upsertChat(jid, group.subject || jid, 'group');
        } catch (e) { console.error('Group list unavailable:', e.message); }
      }
      if (update.connection === 'close') {
        connectionState = 'disconnected';
        const code = update.lastDisconnect?.error?.output?.statusCode;
        if (code === DisconnectReason.loggedOut) {
          console.error('WhatsApp session logged out. Clear the linked-device session and reconnect.');
          sock = null;
          return;
        }
        sock = null;
        setTimeout(() => connectWhatsApp().catch(console.error), 5000);
      }
    });
    sock.ev.on('contacts.upsert', contacts => {
      for (const c of contacts) {
        const jid = c.id || c.lid;
        if (jid?.endsWith('@s.whatsapp.net')) upsertChat(jid, c.name || c.notify || c.verifiedName || jid, 'contact');
      }
    });
    sock.ev.on('chats.upsert', chats => {
      for (const c of chats) {
        const jid = c.id;
        if (jid?.endsWith('@g.us')) upsertChat(jid, c.name || jid, 'group');
        else if (jid?.endsWith('@s.whatsapp.net')) upsertChat(jid, c.name || jid, 'contact');
      }
    });
    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return;
      for (const message of messages) await handleIncoming(message);
    });
  } finally {
    reconnecting = false;
  }
}

app.post('/api/pairing-code', async (req, res) => {
  const phoneNumber = String(req.body?.phoneNumber || '').replace(/\\D/g, '');
  if (!/^\\d{8,15}$/.test(phoneNumber)) return res.status(400).json({ error: 'Enter your number with country code, digits only.' });
  if (!sock || connectionState === 'connected') return res.status(409).json({ error: 'The WhatsApp connection is not waiting for a new pairing code.' });
  try {
    const code = await sock.requestPairingCode(phoneNumber);
    res.json({ code });
  } catch (error) {
    res.status(500).json({ error: error?.message || 'Could not create a pairing code.' });
  }
});
app.get('/api/status', (req, res) => res.json({
  connection: connectionState,
  qr: qrDataUrl,
  autoSend: getSetting('auto_send') === 'true',
  styleSamples: db.prepare('SELECT COUNT(*) AS count FROM style_samples').get().count,
  allowedChats: db.prepare('SELECT COUNT(*) AS count FROM chats WHERE allowed=1').get().count
}));
app.get('/api/chats', (req, res) => res.json(db.prepare('SELECT jid,name,kind,allowed FROM chats ORDER BY kind,name').all()));
app.post('/api/chats', (req, res) => {
  const { jid, name, kind } = req.body || {};
  if (typeof jid !== 'string' || !/^[^\s]{3,120}$/.test(jid) || !['contact','group'].includes(kind)) return res.status(400).json({ error: 'Provide a valid chat JID and kind.' });
  if (kind === 'group' && !jid.endsWith('@g.us')) return res.status(400).json({ error: 'Group JIDs must end in @g.us.' });
  if (kind === 'contact' && !jid.endsWith('@s.whatsapp.net')) return res.status(400).json({ error: 'Contact JIDs must end in @s.whatsapp.net.' });
  upsertChat(jid, String(name || jid).slice(0,100), kind);
  db.prepare('UPDATE chats SET allowed=1 WHERE jid=?').run(jid);
  res.json({ ok: true });
});
app.patch('/api/chats/:jid', (req, res) => {
  const allowed = req.body?.allowed === true;
  const result = db.prepare('UPDATE chats SET allowed=? WHERE jid=?').run(allowed ? 1 : 0, req.params.jid);
  if (!result.changes) return res.status(404).json({ error: 'Chat not found.' });
  res.json({ ok: true });
});
app.delete('/api/chats/:jid', (req, res) => {
  db.prepare('UPDATE chats SET allowed=0 WHERE jid=?').run(req.params.jid);
  res.json({ ok: true });
});
app.post('/api/settings/auto-send', (req, res) => {
  const enabled = req.body?.enabled === true;
  if (enabled && !openai) return res.status(400).json({ error: 'Set OPENAI_API_KEY before enabling automatic replies.' });
  setSetting('auto_send', enabled);
  res.json({ autoSend: enabled });
});
app.get('/api/drafts', (req, res) => {
  res.json(db.prepare(`SELECT drafts.id,drafts.jid,drafts.body,drafts.created_at,chats.name
    FROM drafts LEFT JOIN chats ON chats.jid=drafts.jid ORDER BY drafts.id DESC LIMIT 30`).all());
});
app.delete('/api/drafts/:id', (req, res) => {
  db.prepare('DELETE FROM drafts WHERE id=?').run(Number(req.params.id));
  res.json({ ok: true });
});
app.post('/api/style/import', upload.single('file'), (req, res) => {
  const mineLabel = String(req.body?.mineLabel || '').trim();
  if (!req.file || !mineLabel) return res.status(400).json({ error: 'Upload a WhatsApp .txt export and provide the exact sender label used for your own messages.' });
  const text = req.file.buffer.toString('utf8');
  const lines = text.split(/\r?\n/);
  let imported = 0;
  const insert = db.prepare('INSERT INTO style_samples(body) VALUES (?)');
  const transaction = db.transaction(() => {
    for (const line of lines) {
      const marker = ' - ' + mineLabel + ':';
      const idx = line.indexOf(marker);
      if (idx < 0) continue;
      const body = line.slice(idx + marker.length).trim();
      if (body && body.length <= 2000 && !/^<attached:/.test(body)) {
        insert.run(body);
        imported++;
      }
    }
  });
  transaction();
  res.json({ imported });
});
app.get('/healthz', (req, res) => res.json({ ok: true }));

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Dashboard listening on port ${PORT}`);
  connectWhatsApp().catch(error => console.error('WhatsApp startup failed:', error));
});
