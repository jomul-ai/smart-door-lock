// server.js — API + live dashboard for the smart door lock
require('dotenv').config();
const express = require('express');
const path = require('path');
const os = require('os');
const db = require('./db');
const { sendTelegram, telegramEnabled } = require('./notify');

const PORT = Number(process.env.PORT || 3000);
const API_KEY = process.env.DEVICE_API_KEY || 'change-me-123';
const OFFLINE_AFTER_SEC = Number(process.env.OFFLINE_AFTER_SEC || 180);
const AUTO_LOCK_SEC = Number(process.env.AUTO_LOCK_SEC || 60);   // must match UNLOCK_MS in the Arduino sketch

const app = express();
app.use(express.json({ limit: '100kb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ---------- event rules ----------
const EVENT_RULES = {
  UNLOCK_SUCCESS: { category: 'access',   severity: 'info' },
  ACCESS_DENIED:  { category: 'access',   severity: 'warning' },
  DOOR_LOCKED:    { category: 'access',   severity: 'info' },
  LOCKOUT:        { category: 'security', severity: 'critical' },
  LOCKOUT_END:    { category: 'security', severity: 'info' },
  DEVICE_BOOT:    { category: 'system',   severity: 'info' },
  DEVICE_ONLINE:  { category: 'system',   severity: 'info' },
  DEVICE_OFFLINE: { category: 'system',   severity: 'warning' },
};
const ACCESS_TYPES = ['UNLOCK_SUCCESS', 'ACCESS_DENIED', 'DOOR_LOCKED'];
const SECURITY_TYPES = ['ACCESS_DENIED', 'LOCKOUT', 'LOCKOUT_END', 'DEVICE_BOOT', 'DEVICE_ONLINE', 'DEVICE_OFFLINE'];

// ---------- live updates (Server-Sent Events) ----------
const clients = new Set();
function broadcast(kind, payload) {
  const msg = `event: ${kind}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of clients) res.write(msg);
}
app.get('/api/stream', (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.flushHeaders();
  res.write('retry: 3000\n\n');
  clients.add(res);
  const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => { clearInterval(ping); clients.delete(res); });
});

// ---------- helpers ----------
const getSetting = (k) => db.prepare('SELECT value FROM settings WHERE key = ?').get(k)?.value;
const findUserByUid = db.prepare('SELECT * FROM users WHERE rfid_uid = ?');
const insertEvent = db.prepare(`
  INSERT INTO events (type, category, severity, method, uid, user_name, attempt, message, device_id, device_time, received_at)
  VALUES (@type, @category, @severity, @method, @uid, @user_name, @attempt, @message, @device_id, @device_time, @received_at)`);

function cleanUid(uid) {
  return uid ? String(uid).replace(/[^0-9a-fA-F]/g, '').toUpperCase() : null;
}

function storeEvent(raw, deviceId) {
  const type = String(raw.type || '').toUpperCase();
  const rule = EVENT_RULES[type];
  if (!rule) throw new Error(`Unknown event type: ${raw.type}`);

  const uid = cleanUid(raw.uid);
  let userName = raw.user || null;
  if (uid) {
    const u = findUserByUid.get(uid);
    if (u) userName = u.name;
    else if (type === 'ACCESS_DENIED') userName = 'Unknown card';
  }
  if (!userName && type === 'ACCESS_DENIED' && ['PIN', 'APP'].includes(String(raw.method).toUpperCase())) userName = 'Wrong PIN';

  const row = {
    type,
    category: rule.category,
    severity: rule.severity,
    method: raw.method ? String(raw.method).toUpperCase() : null,
    uid,
    user_name: userName,
    attempt: raw.attempt != null ? Number(raw.attempt) : null,
    message: raw.message || defaultMessage(type, raw, userName),
    device_id: deviceId || raw.device || 'door-1',
    device_time: raw.ts || null,
    received_at: new Date().toISOString(),
  };
  const info = insertEvent.run(row);
  const saved = { id: info.lastInsertRowid, ...row };
  broadcast('door-event', saved);
  maybeNotify(saved);
  return saved;
}

function defaultMessage(type, raw, user) {
  switch (type) {
    case 'UNLOCK_SUCCESS': return `Door unlocked by ${user || 'user'} via ${raw.method === 'APP' ? 'the app' : raw.method || '?'}`;
    case 'ACCESS_DENIED':  return `Failed ${raw.method || ''} attempt ${raw.attempt || '?'}/3`.replace('  ', ' ');
    case 'DOOR_LOCKED':
      if (raw.method === 'APP') return `Door locked by ${user || 'user'} from the app`;
      if (raw.method === 'KEYPAD') return 'Door locked from the keypad';
      return `Door locked automatically after ${AUTO_LOCK_SEC}s`;
    case 'LOCKOUT':        return `Too many failed attempts — keypad and RFID locked for ${raw.duration || 30}s`;
    case 'LOCKOUT_END':    return 'Lockout ended';
    case 'DEVICE_BOOT':    return 'Door lock started up';
    case 'DEVICE_ONLINE':  return 'Door lock is back online';
    case 'DEVICE_OFFLINE': return 'Door lock stopped responding';
    default: return type;
  }
}

function maybeNotify(e) {
  const when = e.device_time || new Date(e.received_at).toLocaleString();
  let text = null;
  if (e.type === 'UNLOCK_SUCCESS' && getSetting('notify_unlock') === '1')
    text = `🔓 <b>Door unlocked</b>\nBy: ${e.user_name || 'Unknown'}\nMethod: ${e.method}\nTime: ${when}`;
  if (e.type === 'ACCESS_DENIED' && getSetting('notify_denied') === '1')
    text = `⚠️ <b>Failed attempt</b> (${e.attempt}/3)\nMethod: ${e.method}${e.uid ? `\nCard: ${e.uid}` : ''}\nTime: ${when}`;
  if (e.type === 'LOCKOUT' && getSetting('notify_lockout') === '1')
    text = `🚨 <b>SECURITY ALERT</b>\n3 failed attempts in a row — the lock is temporarily blocked.\nLast method: ${e.method || '-'}${e.uid ? `\nCard: ${e.uid}` : ''}\nTime: ${when}`;
  if (e.type === 'DEVICE_OFFLINE' && getSetting('notify_offline') === '1')
    text = `📡 <b>Door lock offline</b>\nNo signal for ${OFFLINE_AFTER_SEC}s. Check power / WiFi.`;
  if (text) sendTelegram(text);
}

function touchDevice(deviceId, ip, rssi) {
  const existing = db.prepare('SELECT * FROM devices WHERE device_id = ?').get(deviceId);
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO devices (device_id, last_seen, ip, rssi, online) VALUES (?, ?, ?, ?, 1)
              ON CONFLICT(device_id) DO UPDATE SET last_seen = excluded.last_seen, ip = excluded.ip,
              rssi = COALESCE(excluded.rssi, devices.rssi), online = 1`).run(deviceId, now, ip, rssi ?? null);
  if (existing && existing.online === 0) storeEvent({ type: 'DEVICE_ONLINE' }, deviceId);
  broadcast('device', { device_id: deviceId, last_seen: now, online: 1, rssi });
}

function requireKey(req, res, next) {
  if (req.get('X-API-Key') !== API_KEY) return res.status(401).json({ error: 'Invalid API key' });
  next();
}

// ---------- device API (called by the ESP8266) ----------
app.post('/api/events', requireKey, (req, res) => {
  const deviceId = req.get('X-Device-Id') || 'door-1';
  const list = Array.isArray(req.body) ? req.body : [req.body];
  try {
    touchDevice(deviceId, req.ip, req.body?.rssi);
    const saved = list.filter((e) => String(e.type).toUpperCase() !== 'HEARTBEAT').map((e) => storeEvent(e, deviceId));
    res.json({ ok: true, saved: saved.length });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post('/api/heartbeat', requireKey, (req, res) => {
  touchDevice(req.get('X-Device-Id') || 'door-1', req.ip, req.body?.rssi);
  res.json({ ok: true, serverTime: new Date().toISOString() });
});

// ---------- remote unlock from phone ----------
// Phone -> POST /api/remote-unlock {pin, name}  -> command waits here (memory only, PIN never saved)
// Phone -> POST /api/remote-lock {name}         -> manual lock (no PIN needed)
// ESP8266 -> GET /api/commands/next            -> gets "id:U:pin:name" or "id:L:name", passes it to the UNO
// UNO checks the PIN (same 3-attempt rule) -> ESP8266 -> POST /api/commands/result
// Phone polls GET /api/remote-unlock/:id for the answer
const COMMAND_TIMEOUT_MS = 15000;
const commands = new Map();
let nextCmdId = 1;

function cmdStatus(c) {
  if ((c.status === 'pending' || c.status === 'sent') && Date.now() - c.created > COMMAND_TIMEOUT_MS) {
    c.status = 'timeout'; c.pin = null;
  }
  return c.status;
}

const cleanName = (n) => String(n || 'Phone').replace(/[^A-Za-z0-9 ]/g, '').trim().slice(0, 12) || 'Phone';

// returns an error message, or null if a new command can be queued
function canQueue() {
  const dev = db.prepare('SELECT * FROM devices ORDER BY last_seen DESC LIMIT 1').get();
  if (!dev || !dev.online) return [503, 'The door lock is offline'];
  for (const c of commands.values()) {
    if (['pending', 'sent'].includes(cmdStatus(c))) return [429, 'Another request is still running, try again in a moment'];
  }
  for (const [k, c] of commands) if (Date.now() - c.created > 5 * 60000) commands.delete(k);
  return null;
}

// manual lock from the app — no PIN needed to LOCK
app.post('/api/remote-lock', (req, res) => {
  const err = canQueue();
  if (err) return res.status(err[0]).json({ error: err[1] });
  const id = nextCmdId++;
  commands.set(id, { id, kind: 'lock', name: cleanName(req.body?.name), status: 'pending', created: Date.now(), attempt: null });
  res.json({ ok: true, id });
});

app.post('/api/remote-unlock', (req, res) => {
  const pin = String(req.body?.pin || '');
  const name = cleanName(req.body?.name);
  if (!/^\d{6}$/.test(pin)) return res.status(400).json({ error: 'PIN must be 6 digits' });
  const err = canQueue();
  if (err) return res.status(err[0]).json({ error: err[1] });
  const id = nextCmdId++;
  commands.set(id, { id, kind: 'unlock', pin, name, status: 'pending', created: Date.now(), attempt: null });
  res.json({ ok: true, id });
});

app.get(['/api/remote-unlock/:id', '/api/remote-lock/:id'], (req, res) => {
  const c = commands.get(Number(req.params.id));
  if (!c) return res.status(404).json({ error: 'Unknown request' });
  res.json({ status: cmdStatus(c), attempt: c.attempt });
});

app.get('/api/commands/next', requireKey, (req, res) => {
  // polling also counts as "alive" (quietly, without refreshing every dashboard)
  const devId = req.get('X-Device-Id') || 'door-1';
  const d = db.prepare('SELECT online FROM devices WHERE device_id = ?').get(devId);
  if (!d || !d.online) touchDevice(devId, req.ip, null);
  else db.prepare('UPDATE devices SET last_seen = ? WHERE device_id = ?').run(new Date().toISOString(), devId);
  const c = [...commands.values()].find((x) => cmdStatus(x) === 'pending');
  if (!c) return res.status(204).end();
  c.status = 'sent';
  const text = c.kind === 'lock' ? `${c.id}:L:${c.name}` : `${c.id}:U:${c.pin}:${c.name}`;
  c.pin = null;                                       // PIN leaves server memory once delivered
  res.type('text/plain').send(text);
});

// body: {"line":"RES:<id>:OK"} | "RES:<id>:DENIED:<attempt>" | "RES:<id>:LOCKED"
app.post('/api/commands/result', requireKey, (req, res) => {
  const m = /^RES:(\d+):(OK|DENIED|LOCKED|CLOSED)(?::(\d+))?$/.exec(String(req.body?.line || '').trim());
  if (!m) return res.status(400).json({ error: 'Bad result line' });
  const c = commands.get(Number(m[1]));
  if (c) {
    c.status = { OK: 'unlocked', DENIED: 'denied', LOCKED: 'locked_out', CLOSED: 'locked' }[m[2]];
    c.attempt = m[3] ? Number(m[3]) : null;
  }
  res.json({ ok: true });
});

// ---------- dashboard API ----------
app.get('/api/events', (req, res) => {
  const { view, type, method, q, from, to } = req.query;
  const limit = Math.min(Number(req.query.limit) || 200, 2000);
  const where = [];
  const params = {};
  if (view === 'access') where.push(`type IN (${ACCESS_TYPES.map((t) => `'${t}'`).join(',')})`);
  if (view === 'security') where.push(`type IN (${SECURITY_TYPES.map((t) => `'${t}'`).join(',')})`);
  if (type) { where.push('type = @type'); params.type = type; }
  if (method) { where.push('method = @method'); params.method = method; }
  if (from) { where.push('received_at >= @from'); params.from = from; }
  if (to) { where.push('received_at <= @to'); params.to = to; }
  if (q) { where.push('(user_name LIKE @q OR uid LIKE @q OR message LIKE @q)'); params.q = `%${q}%`; }
  const sql = `SELECT * FROM events ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ${limit}`;
  res.json(db.prepare(sql).all(params));
});

app.get('/api/stats', (req, res) => {
  const since = new Date(); since.setHours(0, 0, 0, 0);
  const s = since.toISOString();
  const count = (type) => db.prepare('SELECT COUNT(*) c FROM events WHERE type = ? AND received_at >= ?').get(type, s).c;
  const lastAccess = db.prepare("SELECT * FROM events WHERE type = 'UNLOCK_SUCCESS' ORDER BY id DESC LIMIT 1").get();
  const lastLock = db.prepare("SELECT type, received_at FROM events WHERE type IN ('UNLOCK_SUCCESS','DOOR_LOCKED') ORDER BY id DESC LIMIT 1").get();
  const lockout = db.prepare("SELECT type, received_at FROM events WHERE type IN ('LOCKOUT','LOCKOUT_END') ORDER BY id DESC LIMIT 1").get();

  // last 7 days, per day
  const week = [];
  for (let i = 6; i >= 0; i--) {
    const d0 = new Date(); d0.setHours(0, 0, 0, 0); d0.setDate(d0.getDate() - i);
    const d1 = new Date(d0); d1.setDate(d1.getDate() + 1);
    const q = (t) => db.prepare('SELECT COUNT(*) c FROM events WHERE type = ? AND received_at >= ? AND received_at < ?').get(t, d0.toISOString(), d1.toISOString()).c;
    week.push({ date: d0.toISOString(), unlocks: q('UNLOCK_SUCCESS'), failed: q('ACCESS_DENIED'), lockouts: q('LOCKOUT') });
  }

  res.json({
    unlocksToday: count('UNLOCK_SUCCESS'),
    failedToday: count('ACCESS_DENIED'),
    lockoutsToday: count('LOCKOUT'),
    lastAccess,
    doorState: lastLock?.type === 'UNLOCK_SUCCESS' ? 'UNLOCKED' : 'LOCKED',
    autoLockAt: lastLock?.type === 'UNLOCK_SUCCESS' ? new Date(new Date(lastLock.received_at).getTime() + AUTO_LOCK_SEC * 1000).toISOString() : null,
    autoLockSec: AUTO_LOCK_SEC,
    lockedOut: lockout?.type === 'LOCKOUT',
    devices: db.prepare('SELECT * FROM devices').all(),
    telegram: telegramEnabled(),
    week,
  });
});

app.get('/api/export.csv', (req, res) => {
  const rows = db.prepare('SELECT * FROM events ORDER BY id DESC').all();
  const cols = ['id', 'received_at', 'device_time', 'type', 'severity', 'method', 'user_name', 'uid', 'attempt', 'message', 'device_id'];
  const esc = (v) => (v == null ? '' : `"${String(v).replace(/"/g, '""')}"`);
  const csv = [cols.join(','), ...rows.map((r) => cols.map((c) => esc(r[c])).join(','))].join('\n');
  res.set({ 'Content-Type': 'text/csv', 'Content-Disposition': 'attachment; filename="door-events.csv"' });
  res.send(csv);
});

// users (RFID card owners)
app.get('/api/users', (req, res) => res.json(db.prepare('SELECT * FROM users ORDER BY name').all()));
app.post('/api/users', (req, res) => {
  const { name, rfid_uid, note } = req.body || {};
  if (!name) return res.status(400).json({ error: 'Name is required' });
  try {
    const info = db.prepare('INSERT INTO users (name, rfid_uid, note, created_at) VALUES (?, ?, ?, ?)')
      .run(name.trim(), cleanUid(rfid_uid), note || null, new Date().toISOString());
    res.json({ ok: true, id: info.lastInsertRowid });
  } catch (err) {
    res.status(400).json({ error: err.message.includes('UNIQUE') ? 'That card UID is already registered' : err.message });
  }
});
app.delete('/api/users/:id', (req, res) => {
  db.prepare('DELETE FROM users WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

// settings
app.get('/api/settings', (req, res) => {
  const rows = db.prepare('SELECT * FROM settings').all();
  res.json(Object.fromEntries(rows.map((r) => [r.key, r.value])));
});
app.put('/api/settings', (req, res) => {
  const up = db.prepare('UPDATE settings SET value = ? WHERE key = ?');
  for (const [k, v] of Object.entries(req.body || {})) up.run(v ? '1' : '0', k);
  res.json({ ok: true });
});
app.post('/api/test-notify', async (req, res) => {
  const r = await sendTelegram('✅ Test notification from your Smart Door Lock dashboard.');
  res.json(r);
});
app.delete('/api/events', (req, res) => {
  db.prepare('DELETE FROM events').run();
  broadcast('reset', {});
  res.json({ ok: true });
});

// ---------- offline watchdog ----------
setInterval(() => {
  const limit = new Date(Date.now() - OFFLINE_AFTER_SEC * 1000).toISOString();
  const stale = db.prepare('SELECT * FROM devices WHERE online = 1 AND last_seen < ?').all(limit);
  for (const d of stale) {
    db.prepare('UPDATE devices SET online = 0 WHERE device_id = ?').run(d.device_id);
    storeEvent({ type: 'DEVICE_OFFLINE' }, d.device_id);
    broadcast('device', { ...d, online: 0 });
  }
}, 15000);

app.listen(PORT, '0.0.0.0', () => {
  const ips = Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address);
  console.log(`\nSmart Door Lock server running`);
  console.log(`  Dashboard:        http://localhost:${PORT}`);
  ips.forEach((ip) => console.log(`  For the ESP8266:  http://${ip}:${PORT}   <- put this in esp8266_bridge.ino`));
  console.log(`  Telegram alerts:  ${telegramEnabled() ? 'ON' : 'off (set TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID in .env)'}\n`);
});
