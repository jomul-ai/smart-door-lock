// Smart Door Lock API + dashboard (PostgreSQL / Neon)
require('dotenv').config();
const express = require('express');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const db = require('./db');
const { sendTelegram, telegramEnabled } = require('./notify');

const PORT = Number(process.env.PORT || 3000);
const API_KEY = process.env.DEVICE_API_KEY;
const ADMIN_USERNAME = process.env.ADMIN_USERNAME;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
// The ESP8266 polls every 1.5 s, so 45 s of silence means it really is gone.
const OFFLINE_AFTER_SEC = Number(process.env.OFFLINE_AFTER_SEC || 45);
// Fallback only: the UNO sends its real unlock duration with every UNLOCK_SUCCESS.
const AUTO_LOCK_SEC = Number(process.env.AUTO_LOCK_SEC || 30);
// How long the dashboard shows the red "Access denied" status after a failed attempt.
const DENIED_ALERT_SEC = Number(process.env.DENIED_ALERT_SEC || 10);
const SERIAL_SILENT_SEC = Number(process.env.SERIAL_SILENT_SEC || 600);

if (!API_KEY || API_KEY === 'change-me-123') throw new Error('Set a unique DEVICE_API_KEY environment variable.');
if (!ADMIN_USERNAME || !ADMIN_PASSWORD || ADMIN_PASSWORD.length < 16) {
  throw new Error('Set ADMIN_USERNAME and an ADMIN_PASSWORD of at least 16 characters.');
}

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '100kb' }));

// Device routes use their own API key. All dashboard, static-file and remote-control
// routes require HTTP Basic authentication; deploy behind HTTPS only.
function safeEqual(a, b) {
  const aa = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}
function adminAuth(req, res, next) {
  const header = req.get('Authorization') || '';
  const match = /^Basic\s+(.+)$/i.exec(header);
  if (match) {
    try {
      const decoded = Buffer.from(match[1], 'base64').toString('utf8');
      const split = decoded.indexOf(':');
      if (split >= 0 && safeEqual(decoded.slice(0, split), ADMIN_USERNAME) &&
          safeEqual(decoded.slice(split + 1), ADMIN_PASSWORD)) return next();
    } catch (_) {}
  }
  res.set('WWW-Authenticate', 'Basic realm="Smart Door Lock Admin", charset="UTF-8"');
  return res.status(401).send('Authentication required');
}
app.use((req, res, next) => {
  // Only the device's own calls skip Basic auth (they use X-API-Key instead).
  // GET/DELETE /api/events are dashboard routes and must stay behind the login.
  if (req.path === '/health' ||
      (req.method === 'POST' && req.path === '/api/events') ||
      req.path === '/api/heartbeat' || req.path === '/api/commands/next' ||
      req.path === '/api/commands/result') return next();
  return adminAuth(req, res, next);
});
app.use(express.static(path.join(__dirname, 'public')));

const EVENT_RULES = {
  UNLOCK_SUCCESS: { category: 'access', severity: 'info' },
  ACCESS_DENIED: { category: 'access', severity: 'warning' },
  DOOR_LOCKED: { category: 'access', severity: 'info' },
  LOCKOUT: { category: 'security', severity: 'critical' },
  LOCKOUT_END: { category: 'security', severity: 'info' },
  DEVICE_BOOT: { category: 'system', severity: 'info' },
  DEVICE_ONLINE: { category: 'system', severity: 'info' },
  DEVICE_OFFLINE: { category: 'system', severity: 'warning' },
  // detected by the server itself; never accepted from the device
  REMOTE_TIMEOUT: { category: 'access', severity: 'warning', serverOnly: true },
  STATE_RESYNC: { category: 'system', severity: 'warning', serverOnly: true },
  CONTROLLER_LOST: { category: 'system', severity: 'critical', serverOnly: true },
  CONTROLLER_OK: { category: 'system', severity: 'info', serverOnly: true },
};
const ACCESS_TYPES = ['UNLOCK_SUCCESS', 'ACCESS_DENIED', 'DOOR_LOCKED', 'REMOTE_TIMEOUT'];
const SECURITY_TYPES = ['ACCESS_DENIED', 'LOCKOUT', 'LOCKOUT_END', 'DEVICE_BOOT', 'DEVICE_ONLINE', 'DEVICE_OFFLINE',
  'STATE_RESYNC', 'CONTROLLER_LOST', 'CONTROLLER_OK', 'REMOTE_TIMEOUT'];
class ValidationError extends Error {}
const clients = new Set();
function broadcast(kind, payload) {
  const msg = `event: ${kind}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of clients) res.write(msg);
}
app.get('/health', (req, res) => res.json({ ok: true }));
app.get('/api/stream', (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  res.write('retry: 3000\n\n');
  res.write(`event: state\ndata: ${JSON.stringify(statusFor(primaryId()))}\n\n`);   // current door state right away
  clients.add(res);
  const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => { clearInterval(ping); clients.delete(res); });
});

// ===================== DOOR STATE =====================
// The door's state is kept in its own table (door_state), separate from device connectivity.
// It changes only on what the lock itself reports: an event, a command answer, or its STATE line.
// It never changes because the server *sent* a command.
// No user names or card UIDs are stored here or sent in the status (see the privacy rule in index.html).
const DOOR_SCHEMA = `
CREATE TABLE IF NOT EXISTS door_state (
  device_id       TEXT PRIMARY KEY,
  lock_state      TEXT NOT NULL DEFAULT 'UNKNOWN',   -- LOCKED | UNLOCKED | UNKNOWN
  lockout         BOOLEAN NOT NULL DEFAULT FALSE,
  lockout_until   TIMESTAMPTZ,
  changed_at      TIMESTAMPTZ,
  method          TEXT,                              -- RFID | PIN | APP | AUTO | KEYPAD | BOOT | SYNC
  auto_lock_at    TIMESTAMPTZ,
  last_denied_at  TIMESTAMPTZ,
  last_denied_method TEXT,
  last_denied_attempt INTEGER,
  source          TEXT,                              -- EVENT | COMMAND_ACK | DEVICE_REPORT
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
)`;
const doorCache = new Map();     // device_id -> door_state row
const unlockSec = new Map();     // device_id -> unlock duration reported by the UNO
const liveReport = new Map();    // device_id -> { state, at } last state the UNO itself reported
const controller = new Map();    // device_id -> true/false: is the UNO talking to the ESP8266
const onlineCache = new Map();   // device_id -> { online, last_seen, rssi } mirror of the devices table
const emptyDoor = (id) => ({ device_id: id, lock_state: 'UNKNOWN', lockout: false, lockout_until: null, changed_at: null, method: null,
  auto_lock_at: null, last_denied_at: null, last_denied_method: null, last_denied_attempt: null, source: null, updated_at: null });
const doorOf = (id) => doorCache.get(id) || emptyDoor(id);
const durationOf = (id) => unlockSec.get(id) || AUTO_LOCK_SEC;
function primaryId() {
  let best = null;
  for (const [id, d] of onlineCache) if (!best || new Date(d.last_seen) > new Date(best.last_seen)) best = { id, ...d };
  return best ? best.id : 'door-1';
}
function statusFor(id) {
  const d = onlineCache.get(id);
  const door = doorOf(id);
  const live = liveReport.get(id);
  return {
    deviceId: id,
    serverTime: new Date().toISOString(),
    device: d ? { online: !!d.online, lastSeen: d.last_seen, rssi: d.rssi ?? null, controllerOk: controller.has(id) ? controller.get(id) : null } : null,
    door: {
      state: door.lock_state, lockout: door.lockout, lockoutUntil: door.lockout_until,
      changedAt: door.changed_at, method: door.method, source: door.source,
      autoLockAt: door.lock_state === 'UNLOCKED' ? door.auto_lock_at : null,
      confirmedAt: live && d?.online && Date.now() - live.at < 10000 ? new Date(live.at).toISOString() : null,
    },
    lastDenied: door.last_denied_at ? { at: door.last_denied_at, method: door.last_denied_method, attempt: door.last_denied_attempt } : null,
    autoLockSec: durationOf(id),
    deniedAlertSec: DENIED_ALERT_SEC,
  };
}
const broadcastState = (id) => broadcast('state', statusFor(id));
const DOOR_COLS = ['lock_state', 'lockout', 'lockout_until', 'changed_at', 'method', 'auto_lock_at',
  'last_denied_at', 'last_denied_method', 'last_denied_attempt', 'source'];
async function saveDoor(client, deviceId, patch) {
  const keys = Object.keys(patch).filter((k) => DOOR_COLS.includes(k));
  const cols = ['device_id', ...keys, 'updated_at'];
  const vals = [deviceId, ...keys.map((k) => patch[k]), new Date()];
  const sql = `INSERT INTO door_state (${cols.join(', ')}) VALUES (${cols.map((_, i) => '$' + (i + 1)).join(', ')})
    ON CONFLICT (device_id) DO UPDATE SET ${cols.slice(1).map((k) => `${k} = EXCLUDED.${k}`).join(', ')} RETURNING *`;
  return (await client.query(sql, vals)).rows[0];
}
// how an event from the lock changes the door state
function doorPatchFor(type, raw, method, deviceId, now) {
  const dur = Number(raw.duration) > 0 ? Number(raw.duration) : null;
  switch (type) {
    case 'UNLOCK_SUCCESS':
      return { lock_state: 'UNLOCKED', method, lockout: false, lockout_until: null, source: 'EVENT', changed_at: now,
        auto_lock_at: new Date(now.getTime() + (dur || durationOf(deviceId)) * 1000) };
    case 'DOOR_LOCKED':
      return { lock_state: 'LOCKED', method, auto_lock_at: null, source: 'EVENT', changed_at: now };
    case 'DEVICE_BOOT':     // the UNO moves the servo to the locked position in setup()
      return { lock_state: 'LOCKED', method: 'BOOT', auto_lock_at: null, lockout: false, lockout_until: null, source: 'EVENT', changed_at: now };
    case 'ACCESS_DENIED':
      return { last_denied_at: now, last_denied_method: method, last_denied_attempt: raw.attempt != null ? Number(raw.attempt) : null };
    case 'LOCKOUT':
      return { lockout: true, lockout_until: new Date(now.getTime() + (dur || 30) * 1000), last_denied_at: now, last_denied_method: method };
    case 'LOCKOUT_END':
      return { lockout: false, lockout_until: null };
    default: return null;
  }
}
async function ensureSchema() {
  for (let i = 1; ; i++) {
    try { await db.query(DOOR_SCHEMA); break; }
    catch (err) { if (i >= 10) throw err; console.error(`door_state setup failed (${err.message}), retry ${i}/9`); await new Promise((r) => setTimeout(r, 3000)); }
  }
  for (const r of (await db.query('SELECT * FROM door_state')).rows) doorCache.set(r.device_id, r);
  for (const r of (await db.query('SELECT device_id, online, last_seen, rssi FROM devices')).rows) onlineCache.set(r.device_id, r);
}

const getSetting = async (key) => (await db.query('SELECT value FROM settings WHERE key = $1', [key])).rows[0]?.value;
function cleanUid(uid) {
  return uid ? String(uid).replace(/[^0-9a-fA-F]/g, '').toUpperCase() : null;
}
function defaultMessage(type, raw, user) {
  switch (type) {
    case 'UNLOCK_SUCCESS': return `Door unlocked by ${user || 'user'} via ${raw.method === 'APP' ? 'the app' : raw.method || '?'}`;
    case 'ACCESS_DENIED': return `Failed ${raw.method || ''} attempt ${raw.attempt || '?'}/3`.replace('  ', ' ');
    case 'DOOR_LOCKED':
      if (raw.method === 'APP') return `Door locked by ${user || 'user'} from the app`;
      if (raw.method === 'KEYPAD') return 'Door locked from the keypad';
      return `Door locked automatically after ${AUTO_LOCK_SEC}s`;
    case 'LOCKOUT': return `Too many failed attempts — keypad and RFID locked for ${raw.duration || 30}s`;
    case 'LOCKOUT_END': return 'Lockout ended';
    case 'DEVICE_BOOT': return 'Door lock started up';
    case 'DEVICE_ONLINE': return 'Door lock is back online';
    case 'DEVICE_OFFLINE': return 'Door lock stopped responding';
    case 'CONTROLLER_LOST': return 'WiFi bridge is online but the lock controller (Arduino) stopped responding';
    case 'CONTROLLER_OK': return 'Lock controller (Arduino) is responding again';
    default: return type;
  }
}
async function maybeNotify(e) {
  const when = e.device_time || new Date(e.received_at).toLocaleString();
  let message = null;
  if (e.type === 'UNLOCK_SUCCESS' && await getSetting('notify_unlock') === '1')
    message = `🔓 <b>Door unlocked</b>\nBy: ${e.user_name || 'Unknown'}\nMethod: ${e.method}\nTime: ${when}`;
  if (e.type === 'ACCESS_DENIED' && await getSetting('notify_denied') === '1')
    message = `⚠️ <b>Failed attempt</b> (${e.attempt}/3)\nMethod: ${e.method}${e.uid ? `\nCard: ${e.uid}` : ''}\nTime: ${when}`;
  if (e.type === 'LOCKOUT' && await getSetting('notify_lockout') === '1')
    message = `🚨 <b>SECURITY ALERT</b>\n3 failed attempts in a row — the lock is temporarily blocked.\nLast method: ${e.method || '-'}${e.uid ? `\nCard: ${e.uid}` : ''}\nTime: ${when}`;
  if (e.type === 'CONTROLLER_LOST' && await getSetting('notify_offline') === '1')
    message = '📡 <b>Door lock not responding</b>\nThe WiFi bridge is online but the Arduino stopped answering. Check its power and the serial wires.';
  if (e.type === 'DEVICE_OFFLINE' && await getSetting('notify_offline') === '1')
    message = `📡 <b>Door lock offline</b>\nNo signal for ${OFFLINE_AFTER_SEC}s. Check power / WiFi.`;
  if (message) await sendTelegram(message);
}
// Store one event and apply its effect on the door state in one transaction.
// opts.source: 'device' (sent by the lock) or 'server' (detected here); opts.doorPatch overrides doorPatchFor.
async function storeEvent(raw, deviceId, opts = {}) {
  const source = opts.source || 'device';
  const type = String(raw.type || '').toUpperCase();
  const rule = EVENT_RULES[type];
  if (!rule) throw new ValidationError(`Unknown event type: ${raw.type}`);
  if (rule.serverOnly && source === 'device') throw new ValidationError(`${type} can only be created by the server`);
  deviceId = deviceId || raw.device || 'door-1';
  const method = raw.method ? String(raw.method).toUpperCase().slice(0, 16) : null;
  const uid = cleanUid(raw.uid);
  let userName = raw.user || null;
  if (uid) {
    const result = await db.query('SELECT name FROM users WHERE rfid_uid = $1', [uid]);
    if (result.rows[0]) userName = result.rows[0].name;
    else if (type === 'ACCESS_DENIED') userName = 'Unknown card';
  }
  if (!userName && type === 'ACCESS_DENIED' && ['PIN', 'APP'].includes(method)) userName = 'Wrong PIN';
  const attempt = raw.attempt != null && Number.isFinite(Number(raw.attempt)) ? Number(raw.attempt) : null;
  const deviceTime = raw.ts ? String(raw.ts).slice(0, 25) : null;

  // The ESP8266 resends an event when it gets no answer. The RTC timestamp + fields identify a
  // repeat; ignore one that matches any of the last 100 events.
  if (source === 'device' && deviceTime) {
    const dup = await db.query(
      `SELECT id FROM events WHERE device_id = $1 AND type = $2 AND device_time = $3
         AND method IS NOT DISTINCT FROM $4 AND uid IS NOT DISTINCT FROM $5 AND attempt IS NOT DISTINCT FROM $6
         AND id > (SELECT COALESCE(MAX(id), 0) - 100 FROM events) LIMIT 1`,
      [deviceId, type, deviceTime, method, uid, attempt]);
    if (dup.rows[0]) return { duplicate: true, id: dup.rows[0].id };
  }
  if (type === 'UNLOCK_SUCCESS' && Number(raw.duration) > 0) unlockSec.set(deviceId, Number(raw.duration));

  const now = new Date();
  const row = {
    type, category: rule.category, severity: raw.severity || rule.severity,
    method, uid, user_name: userName, attempt,
    message: raw.message || defaultMessage(type, { ...raw, method }, userName),
    device_id: deviceId, device_time: deviceTime, received_at: now.toISOString(),
  };
  const patch = opts.doorPatch !== undefined ? opts.doorPatch : doorPatchFor(type, raw, method, deviceId, now);

  const client = await db.connect();
  let id, door = null;
  try {
    await client.query('BEGIN');
    const result = await client.query(
      `INSERT INTO events (type, category, severity, method, uid, user_name, attempt, message, device_id, device_time, received_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
      [row.type,row.category,row.severity,row.method,row.uid,row.user_name,row.attempt,row.message,row.device_id,row.device_time,row.received_at]
    );
    id = result.rows[0].id;
    if (patch) door = await saveDoor(client, deviceId, patch);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally { client.release(); }

  if (door) doorCache.set(deviceId, door);
  // door_state tells the dashboard what the door became after this event
  const saved = { id: Number(id), ...row, door_state: patch?.lock_state || null };
  broadcast('door-event', saved);
  if (door || ['DEVICE_ONLINE', 'DEVICE_OFFLINE', 'CONTROLLER_LOST', 'CONTROLLER_OK'].includes(type)) broadcastState(deviceId);
  maybeNotify(saved).catch((err) => console.error('Notify:', err.message));
  return saved;
}
async function touchDevice(deviceId, ip, rssi) {
  const before = await db.query('SELECT online FROM devices WHERE device_id = $1', [deviceId]);
  const now = new Date().toISOString();
  await db.query(
    `INSERT INTO devices (device_id,last_seen,ip,rssi,online) VALUES ($1,$2,$3,$4,TRUE)
     ON CONFLICT (device_id) DO UPDATE SET last_seen=EXCLUDED.last_seen, ip=EXCLUDED.ip,
     rssi=COALESCE(EXCLUDED.rssi,devices.rssi), online=TRUE`,
    [deviceId, now, ip, rssi ?? null]
  );
  const prev = onlineCache.get(deviceId);
  onlineCache.set(deviceId, { online: true, last_seen: now, rssi: rssi ?? prev?.rssi ?? null });
  if (before.rows[0] && before.rows[0].online === false) await storeEvent({ type: 'DEVICE_ONLINE' }, deviceId, { source: 'server' });
  broadcast('device', { device_id: deviceId, last_seen: now, online: true, rssi });
  if (!prev || !prev.online) broadcastState(deviceId);
}

// ===================== LOCK'S OWN STATE REPORT =====================
// Firmware v2: the UNO prints "STATE:LOCKED" / "STATE:UNLOCKED:<secs>" / "STATE:LOCKOUT:<secs>"
// after every change and every 5 s; the ESP8266 relays it with each poll and heartbeat,
// plus whether the UNO is still talking (controller) and how many events it still has queued.
function parseReport(src) {
  if (!src) return null;
  const door = String(src.door || '').toUpperCase();
  const c = src.controller;
  return {
    door: ['LOCKED', 'UNLOCKED', 'LOCKOUT'].includes(door) ? door : null,
    secs: src.secs != null && src.secs !== '' && Number.isFinite(Number(src.secs)) ? Number(src.secs) : null,
    controller: c == null || c === '' ? undefined : ['1', 'true', true, 1].includes(c),
    queue: src.queue != null && src.queue !== '' ? Number(src.queue) : null,
  };
}
async function noteController(deviceId, ok) {
  if (ok !== true && ok !== false) return;
  const prev = controller.get(deviceId);
  controller.set(deviceId, ok);
  if (prev === true && ok === false) await storeEvent({ type: 'CONTROLLER_LOST' }, deviceId, { source: 'server' });
  else if (prev === false && ok === true) await storeEvent({ type: 'CONTROLLER_OK' }, deviceId, { source: 'server' });
  else if (prev === undefined) broadcastState(deviceId);
}
// Only trusted when the ESP8266 has no events waiting: otherwise the report is newer than what we have.
async function reconcile(deviceId, r) {
  if (!r || !r.door || r.controller !== true || r.queue !== 0) return;
  const now = Date.now();
  liveReport.set(deviceId, { state: r.door, at: now });
  const cur = doorOf(deviceId);
  const lock = r.door === 'UNLOCKED' ? 'UNLOCKED' : 'LOCKED';
  const lockout = r.door === 'LOCKOUT';
  const inSecs = (x) => (x != null ? new Date(now + x * 1000) : null);
  if (cur.lock_state !== lock || cur.lockout !== lockout) {
    if (cur.updated_at && now - new Date(cur.updated_at).getTime() < 3000) return;   // let a just-arrived change settle
    const first = cur.lock_state === 'UNKNOWN';
    const label = lockout ? 'Locked (lockout active)' : lock === 'UNLOCKED' ? 'Unlocked' : 'Locked';
    await storeEvent({
      type: 'STATE_RESYNC', severity: first ? 'info' : 'warning',
      message: first ? `Door status received from the lock: ${label}`
        : `Door status corrected to "${label}" from the lock's own report (an update from the device was missed)`,
    }, deviceId, { source: 'server', doorPatch: {
      lock_state: lock, lockout, lockout_until: lockout ? inSecs(r.secs) : null,
      auto_lock_at: lock === 'UNLOCKED' ? inSecs(r.secs) : null, method: 'SYNC', changed_at: new Date(now), source: 'DEVICE_REPORT',
    } });
    return;
  }
  // same state: keep the countdown right (a phone unlock while open restarts the UNO's timer)
  const field = lock === 'UNLOCKED' ? 'auto_lock_at' : lockout ? 'lockout_until' : null;
  const want = field && inSecs(r.secs);
  if (want && (!cur[field] || Math.abs(new Date(cur[field]) - want) > 3000)) {
    doorCache.set(deviceId, await saveDoor(db, deviceId, { [field]: want }));
    broadcastState(deviceId);
  }
}
function requireKey(req, res, next) {
  if (!safeEqual(req.get('X-API-Key') || '', API_KEY)) return res.status(401).json({ error: 'Invalid API key' });
  next();
}

app.post('/api/events', requireKey, async (req, res) => {
  const deviceId = req.get('X-Device-Id') || 'door-1';
  const list = Array.isArray(req.body) ? req.body : [req.body];
  // The ESP8266 drops an event on 200/400/401 and retries anything else. So: 200 = stored (or a
  // repeat), 400 = invalid (never retry), 503 = database problem (keep it and retry later).
  try { await touchDevice(deviceId, req.ip, req.body?.rssi); }
  catch (err) { console.error('Device update failed:', err.message); }
  let saved = 0, duplicates = 0;
  const rejected = [];
  for (const event of list) {
    if (!event || typeof event !== 'object') { rejected.push('not an object'); continue; }
    if (String(event.type).toUpperCase() === 'HEARTBEAT') continue;
    try {
      const r = await storeEvent(event, deviceId);
      if (r.duplicate) duplicates++; else saved++;
    } catch (err) {
      if (err instanceof ValidationError) { rejected.push(err.message); continue; }
      console.error('Event store failed:', err.message);
      return res.status(503).json({ ok: false, error: 'Database unavailable, retry later', saved });
    }
  }
  if (rejected.length && !saved && !duplicates) return res.status(400).json({ ok: false, error: rejected.join('; ') });
  res.json({ ok: true, saved, duplicates, rejected });
});
// Serial-link diagnostics reported by the ESP8266 in its heartbeat (kept in memory).
// Optional heartbeat fields: heap, uno_lines (lines received from the UNO since boot),
// last_line (most recent line from the UNO), last_line_age_ms (how long ago it arrived).
const diagnostics = new Map();
function recordDiagnostics(deviceId, b) {
  if (!b || typeof b !== 'object') return;
  const num = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
  if (b.uno_lines == null && b.heap == null && b.last_line == null) return;
  const now = Date.now();
  const age = num(b.last_line_age_ms);
  diagnostics.set(deviceId, {
    heap: num(b.heap),
    uno_lines: num(b.uno_lines),
    last_line: b.last_line != null ? String(b.last_line).slice(0, 200) : null,
    last_line_at: age != null ? new Date(now - age).toISOString() : null,
    reported_at: new Date(now).toISOString(),
  });
}
app.post('/api/heartbeat', requireKey, async (req, res) => {
  try {
    const devId = req.get('X-Device-Id') || 'door-1';
    recordDiagnostics(devId, req.body);
    await touchDevice(devId, req.ip, req.body?.rssi);
    const report = parseReport(req.body);
    await noteController(devId, report.controller);
    await reconcile(devId, report);
    res.json({ ok: true, serverTime: new Date().toISOString() });
  } catch (err) { res.status(500).json({ error: 'Database operation failed' }); }
});

const COMMAND_TIMEOUT_MS = 15000;
const commands = new Map();
let nextCmdId = Date.now() % 1000000;   // not reset to 1 on restart, so an old answer can't match a new command
const publicCmd = (c) => ({ id: c.id, kind: c.kind, status: c.status, attempt: c.attempt });
function cmdStatus(c) {
  if ((c.status === 'pending' || c.status === 'sent') && Date.now() - c.created > COMMAND_TIMEOUT_MS) {
    c.status = 'timeout'; c.pin = null;
  }
  return c.status;
}
const cleanName = (n) => String(n || 'Phone').replace(/[^A-Za-z0-9 ]/g, '').trim().slice(0, 12) || 'Phone';
async function canQueue() {
  const result = await db.query('SELECT online FROM devices ORDER BY last_seen DESC LIMIT 1');
  if (!result.rows[0] || !result.rows[0].online) return [503, 'The door lock is offline'];
  if (controller.get(primaryId()) === false) return [503, 'The lock controller is not responding'];
  for (const c of commands.values()) if (['pending','sent'].includes(cmdStatus(c))) return [429, 'Another request is still running, try again in a moment'];
  for (const [k,c] of commands) if (Date.now() - c.created > 5*60000) commands.delete(k);
  return null;
}
app.post('/api/remote-lock', async (req,res) => {
  try {
    const err = await canQueue(); if (err) return res.status(err[0]).json({ error: err[1] });
    const id = nextCmdId++;
    commands.set(id,{id,kind:'lock',name:cleanName(req.body?.name),status:'pending',created:Date.now(),attempt:null});
    broadcast('command', publicCmd(commands.get(id)));
    res.json({ok:true,id});
  } catch (_) { res.status(500).json({error:'Database operation failed'}); }
});
app.post('/api/remote-unlock', async (req,res) => {
  const pin = String(req.body?.pin || '');
  const name = cleanName(req.body?.name);
  if (!/^\d{6}$/.test(pin)) return res.status(400).json({error:'PIN must be 6 digits'});
  try {
    const err = await canQueue(); if (err) return res.status(err[0]).json({error:err[1]});
    const id = nextCmdId++;
    commands.set(id,{id,kind:'unlock',pin,name,status:'pending',created:Date.now(),attempt:null});
    broadcast('command', publicCmd(commands.get(id)));
    res.json({ok:true,id});
  } catch (_) { res.status(500).json({error:'Database operation failed'}); }
});
app.get(['/api/remote-unlock/:id','/api/remote-lock/:id'],(req,res) => {
  const c=commands.get(Number(req.params.id));
  if(!c) return res.status(404).json({error:'Unknown request'});
  res.json({status:cmdStatus(c),attempt:c.attempt});
});
app.get('/api/commands/next',requireKey,async(req,res)=>{
  try {
    const devId=req.get('X-Device-Id')||'door-1';
    const d=await db.query('SELECT online FROM devices WHERE device_id=$1',[devId]);
    if(!d.rows[0]||!d.rows[0].online) await touchDevice(devId,req.ip,null);
    else {
      const now=new Date().toISOString();
      await db.query('UPDATE devices SET last_seen=$1 WHERE device_id=$2',[now,devId]);
      onlineCache.set(devId,{...(onlineCache.get(devId)||{}),online:true,last_seen:now});
    }
    // firmware v2 sends the UNO's own state in headers (see reconcile)
    try {
      const report=parseReport({door:req.get('X-Door-State'),secs:req.get('X-Door-Secs'),controller:req.get('X-Controller'),queue:req.get('X-Queue')});
      await noteController(devId,report.controller);
      await reconcile(devId,report);
    } catch (err) { console.error('State report:',err.message); }
    const c=[...commands.values()].find(x=>cmdStatus(x)==='pending');
    if(!c) return res.status(204).end();
    c.status='sent'; c.delivered=true;
    broadcast('command', publicCmd(c));
    const line=c.kind==='lock'?`${c.id}:L:${c.name}`:`${c.id}:U:${c.pin}:${c.name}`;
    c.pin=null;
    res.type('text/plain').send(line);
  } catch (_) { res.status(500).end(); }
});
app.post('/api/commands/result',requireKey,async(req,res)=>{
  const m=/^RES:(\d+):(OK|DENIED|LOCKED|CLOSED)(?::(\d+))?$/.exec(String(req.body?.line||'').trim());
  if(!m) return res.status(400).json({error:'Bad result line'});
  const c=commands.get(Number(m[1]));
  const devId=req.get('X-Device-Id')||'door-1';
  if(c){
    c.status={OK:'unlocked',DENIED:'denied',LOCKED:'locked_out',CLOSED:'locked'}[m[2]];c.attempt=m[3]?Number(m[3]):null;
    broadcast('command', publicCmd(c));
    // The UNO answers right after moving the servo, before its event line is sent, so update the
    // state now. The matching UNLOCK_SUCCESS / DOOR_LOCKED event follows and is logged as usual.
    try {
      let patch=null;
      if(m[2]==='OK') patch={lock_state:'UNLOCKED',method:'APP',lockout:false,lockout_until:null,source:'COMMAND_ACK',
        auto_lock_at:new Date(Date.now()+durationOf(devId)*1000)};
      if(m[2]==='CLOSED') patch={lock_state:'LOCKED',method:'APP',auto_lock_at:null,source:'COMMAND_ACK'};
      if(patch){
        if(doorOf(devId).lock_state!==patch.lock_state) patch.changed_at=new Date();
        doorCache.set(devId,await saveDoor(db,devId,patch));
        broadcastState(devId);
      }
    } catch (err) { console.error('Command result:',err.message); }
  }
  res.json({ok:true});
});
app.get('/api/status',(req,res)=>res.json(statusFor(primaryId())));

app.get('/api/events',async(req,res)=>{
  try {
    const {view,type,method,q,from,to}=req.query;
    const limit=Math.max(1,Math.min(Number(req.query.limit)||200,2000));
    const where=[],params=[];
    if(view==='access') where.push(`type = ANY($${params.push(ACCESS_TYPES)}::text[])`);
    if(view==='security') where.push(`type = ANY($${params.push(SECURITY_TYPES)}::text[])`);
    if(type) where.push(`type = $${params.push(type)}`);
    if(method) where.push(`method = $${params.push(method)}`);
    if(from) where.push(`received_at >= $${params.push(from)}::timestamptz`);
    if(to) where.push(`received_at <= $${params.push(to)}::timestamptz`);
    if(req.query.before&&Number.isInteger(Number(req.query.before))) where.push(`id < $${params.push(Number(req.query.before))}`);
    if(q) { const p=`%${q}%`; where.push(`(user_name ILIKE $${params.push(p)} OR uid ILIKE $${params.push(p)} OR message ILIKE $${params.push(p)})`); }
    params.push(limit);
    const sql=`SELECT * FROM events ${where.length?'WHERE '+where.join(' AND '):''} ORDER BY id DESC LIMIT $${params.length}`;
    res.json((await db.query(sql,params)).rows);
  } catch (_) { res.status(500).json({error:'Could not load events'}); }
});
app.get('/api/diagnostics',async(req,res)=>{
  try {
    const dev=(await db.query('SELECT * FROM devices ORDER BY last_seen DESC LIMIT 1')).rows[0]||null;
    if(!dev) return res.json({serial:'unknown',reason:'Device has never connected'});
    const d=diagnostics.get(dev.device_id)||null;
    // Events other than ONLINE/OFFLINE originate from a line the UNO sent over serial.
    const lastUno=(await db.query("SELECT received_at,type FROM events WHERE device_id=$1 AND type NOT IN ('DEVICE_ONLINE','DEVICE_OFFLINE') ORDER BY id DESC LIMIT 1",[dev.device_id])).rows[0]||null;
    const lastEventAt=lastUno?new Date(lastUno.received_at).toISOString():null;
    const lastLineAt=[d?.last_line_at,lastEventAt].filter(Boolean).sort().pop()||null;
    const ageSec=lastLineAt?Math.round((Date.now()-new Date(lastLineAt))/1000):null;
    let serial,reason;
    if(!dev.online){serial='unknown';reason='Device is offline';}
    else if(d&&d.uno_lines===0){serial='none';reason='The NodeMCU has not received a single line from the UNO since it booted';}
    else if(ageSec!=null&&ageSec<=SERIAL_SILENT_SEC){serial='ok';reason='UNO is talking to the NodeMCU';}
    else if(d||lastEventAt){serial='silent';reason=`No line from the UNO for more than ${Math.round(SERIAL_SILENT_SEC/60)} min`;}
    else {serial='unknown';reason='Firmware does not report serial statistics yet';}
    res.json({
      serial,reason,device_id:dev.device_id,online:dev.online,last_seen:dev.last_seen,rssi:dev.rssi,
      heap:d?.heap??null,uno_lines:d?.uno_lines??null,last_line:d?.last_line??null,
      last_line_at:lastLineAt,last_line_age_sec:ageSec,reported_at:d?.reported_at??null,
      silent_after_sec:SERIAL_SILENT_SEC
    });
  } catch (_) { res.status(500).json({error:'Could not load diagnostics'}); }
});
app.get('/api/stats',async(req,res)=>{
  try {
    const since=new Date(); since.setHours(0,0,0,0);
    const count=async(type)=>(await db.query('SELECT COUNT(*)::int AS c FROM events WHERE type=$1 AND received_at >= $2',[type,since.toISOString()])).rows[0].c;
    const [lastAccess,lastLock,lockout,devices]=await Promise.all([
      db.query("SELECT * FROM events WHERE type='UNLOCK_SUCCESS' ORDER BY id DESC LIMIT 1"),
      db.query("SELECT type,received_at FROM events WHERE type IN ('UNLOCK_SUCCESS','DOOR_LOCKED') ORDER BY id DESC LIMIT 1"),
      db.query("SELECT type,received_at FROM events WHERE type IN ('LOCKOUT','LOCKOUT_END') ORDER BY id DESC LIMIT 1"),
      db.query('SELECT * FROM devices')
    ]);
    const week=[];
    for(let i=6;i>=0;i--){
      const d0=new Date();d0.setHours(0,0,0,0);d0.setDate(d0.getDate()-i);
      const d1=new Date(d0);d1.setDate(d1.getDate()+1);
      const q=await db.query(`SELECT type,COUNT(*)::int AS c FROM events WHERE received_at >= $1 AND received_at < $2 AND type=ANY($3::text[]) GROUP BY type`,[d0.toISOString(),d1.toISOString(),['UNLOCK_SUCCESS','ACCESS_DENIED','LOCKOUT']]);
      const counts=Object.fromEntries(q.rows.map(r=>[r.type,r.c]));
      week.push({date:d0.toISOString(),unlocks:counts.UNLOCK_SUCCESS||0,failed:counts.ACCESS_DENIED||0,lockouts:counts.LOCKOUT||0});
    }
    const status=statusFor(primaryId());
    res.json({
      unlocksToday:await count('UNLOCK_SUCCESS'),failedToday:await count('ACCESS_DENIED'),lockoutsToday:await count('LOCKOUT'),
      lastAccess:lastAccess.rows[0]||null,
      // kept for unlock.html; "status" has the full picture from the door_state table
      doorState:status.door.state==='UNLOCKED'?'UNLOCKED':'LOCKED',
      autoLockAt:status.door.autoLockAt,
      autoLockSec:status.autoLockSec,lockedOut:status.door.lockout,
      devices:devices.rows,telegram:telegramEnabled(),week,status
    });
  } catch (_) { res.status(500).json({error:'Could not load statistics'}); }
});
// Generic, non-identifying details text (kept in step with details() in public/index.html).
function genericDetails(e) {
  switch (e.type) {
    case 'UNLOCK_SUCCESS': return 'Door unlocked';
    case 'ACCESS_DENIED': return e.attempt != null ? `Access denied (attempt ${e.attempt}/3)` : 'Access denied';
    case 'DOOR_LOCKED': return 'Door locked';
    case 'LOCKOUT': return 'Lockout: too many failed attempts';
    case 'LOCKOUT_END': return 'Lockout ended';
    case 'DEVICE_BOOT': return 'Door lock started';
    case 'DEVICE_ONLINE': return 'Door lock is online';
    case 'DEVICE_OFFLINE': return 'Door lock stopped responding';
    case 'REMOTE_TIMEOUT': return 'Remote command not confirmed by the lock';
    case 'STATE_RESYNC': return 'Door status updated from the lock';
    case 'CONTROLLER_LOST': return 'Lock controller stopped responding';
    case 'CONTROLLER_OK': return 'Lock controller responding again';
    default: return e.type;
  }
}
// Export leaves out user_name, uid, method and message on purpose.
app.get('/api/export.csv',async(req,res)=>{
  try {
    const rows=(await db.query('SELECT id,type,attempt,device_time,received_at FROM events ORDER BY id DESC')).rows;
    const esc=v=>v==null?'':`"${String(v).replace(/"/g,'""')}"`;
    const time=r=>r.device_time||(r.received_at?new Date(r.received_at).toISOString():null);
    const csv=[['id','time','type','details'].join(','),...rows.map(r=>[r.id,time(r),r.type,genericDetails(r)].map(esc).join(','))].join('\n');
    res.set({'Content-Type':'text/csv','Content-Disposition':'attachment; filename="door-events.csv"'});res.send(csv);
  } catch (_) { res.status(500).send('Export failed'); }
});
app.get('/api/users',async(req,res)=>{
  try{res.json((await db.query('SELECT * FROM users ORDER BY name')).rows);}
  catch(_){res.status(500).json({error:'Could not load users'});}
});
app.post('/api/users',async(req,res)=>{
  const {name,rfid_uid,note}=req.body||{};
  if(!name||!String(name).trim()) return res.status(400).json({error:'Name is required'});
  try{
    const r=await db.query('INSERT INTO users(name,rfid_uid,note,created_at) VALUES($1,$2,$3,$4) RETURNING id',[String(name).trim(),cleanUid(rfid_uid),note||null,new Date().toISOString()]);
    res.json({ok:true,id:r.rows[0].id});
  }catch(err){res.status(400).json({error:err.code==='23505'?'That card UID is already registered':'Could not save user'});}
});
app.delete('/api/users/:id',async(req,res)=>{
  try{await db.query('DELETE FROM users WHERE id=$1',[req.params.id]);res.json({ok:true});}
  catch(_){res.status(400).json({error:'Could not delete user'});}
});
app.get('/api/settings',async(req,res)=>{
  try{const rows=(await db.query('SELECT * FROM settings')).rows;res.json(Object.fromEntries(rows.map(r=>[r.key,r.value])));}
  catch(_){res.status(500).json({error:'Could not load settings'});}
});
app.put('/api/settings',async(req,res)=>{
  const allowed=new Set(['notify_unlock','notify_denied','notify_lockout','notify_offline']);
  try{
    for(const [k,v] of Object.entries(req.body||{})) if(allowed.has(k))
      await db.query('INSERT INTO settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value',[k,v?'1':'0']);
    res.json({ok:true});
  }catch(_){res.status(500).json({error:'Could not save settings'});}
});
app.post('/api/test-notify',async(req,res)=>{
  try{res.json(await sendTelegram('✅ Test notification from your Smart Door Lock dashboard.'));}
  catch(_){res.status(500).json({error:'Notification failed'});}
});
app.delete('/api/events',async(req,res)=>{
  try{await db.query('DELETE FROM events');broadcast('reset',{});res.json({ok:true});}
  catch(_){res.status(500).json({error:'Could not clear events'});}
});

setInterval(async()=>{
  try{
    const limit=new Date(Date.now()-OFFLINE_AFTER_SEC*1000).toISOString();
    const stale=(await db.query('SELECT * FROM devices WHERE online=TRUE AND last_seen < $1',[limit])).rows;
    for(const d of stale){
      await db.query('UPDATE devices SET online=FALSE WHERE device_id=$1',[d.device_id]);
      onlineCache.set(d.device_id,{...(onlineCache.get(d.device_id)||{}),online:false,last_seen:d.last_seen});
      liveReport.delete(d.device_id);
      controller.delete(d.device_id);
      await storeEvent({type:'DEVICE_OFFLINE'},d.device_id,{source:'server'});
      broadcast('device',{...d,online:false});
    }
  }catch(err){console.error('Offline watchdog:',err.message);}
  // phone commands the lock never answered: log it, never assume the door moved
  for(const c of commands.values()){
    if(cmdStatus(c)!=='timeout'||c.logged) continue;
    c.logged=true;
    broadcast('command', publicCmd(c));
    const what=c.kind==='lock'?'lock':'unlock';
    await storeEvent({type:'REMOTE_TIMEOUT',method:'APP',
      message:c.delivered?`Remote ${what} reached the lock but was not confirmed within ${COMMAND_TIMEOUT_MS/1000}s`
        :`Remote ${what} timed out: the lock never picked up the command`},primaryId(),{source:'server'})
      .catch((err)=>console.error('Timeout log:',err.message));
  }
},5000);

ensureSchema().then(()=>app.listen(PORT,'0.0.0.0',()=>{
  const ips=Object.values(os.networkInterfaces()).flat().filter(i=>i&&i.family==='IPv4'&&!i.internal).map(i=>i.address);
  console.log('Smart Door Lock server running');
  console.log(`Dashboard: http://localhost:${PORT}`);
  ips.forEach(ip=>console.log(`LAN: http://${ip}:${PORT}`));
  console.log(`Telegram alerts: ${telegramEnabled()?'ON':'off'}`);
})).catch((err)=>{console.error('Could not start:',err.message);process.exit(1);});
