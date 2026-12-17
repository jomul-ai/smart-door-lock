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
const OFFLINE_AFTER_SEC = Number(process.env.OFFLINE_AFTER_SEC || 180);
const AUTO_LOCK_SEC = Number(process.env.AUTO_LOCK_SEC || 60);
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
};
const ACCESS_TYPES = ['UNLOCK_SUCCESS', 'ACCESS_DENIED', 'DOOR_LOCKED'];
const SECURITY_TYPES = ['ACCESS_DENIED', 'LOCKOUT', 'LOCKOUT_END', 'DEVICE_BOOT', 'DEVICE_ONLINE', 'DEVICE_OFFLINE'];
const clients = new Set();
function broadcast(kind, payload) {
  const msg = `event: ${kind}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of clients) res.write(msg);
}
app.get('/health', (req, res) => res.json({ ok: true }));
app.get('/api/stream', (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.flushHeaders();
  res.write('retry: 3000\n\n');
  clients.add(res);
  const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => { clearInterval(ping); clients.delete(res); });
});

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
  if (e.type === 'DEVICE_OFFLINE' && await getSetting('notify_offline') === '1')
    message = `📡 <b>Door lock offline</b>\nNo signal for ${OFFLINE_AFTER_SEC}s. Check power / WiFi.`;
  if (message) await sendTelegram(message);
}
async function storeEvent(raw, deviceId) {
  const type = String(raw.type || '').toUpperCase();
  const rule = EVENT_RULES[type];
  if (!rule) throw new Error(`Unknown event type: ${raw.type}`);
  const uid = cleanUid(raw.uid);
  let userName = raw.user || null;
  if (uid) {
    const result = await db.query('SELECT name FROM users WHERE rfid_uid = $1', [uid]);
    if (result.rows[0]) userName = result.rows[0].name;
    else if (type === 'ACCESS_DENIED') userName = 'Unknown card';
  }
  if (!userName && type === 'ACCESS_DENIED' && ['PIN', 'APP'].includes(String(raw.method).toUpperCase())) userName = 'Wrong PIN';
  const row = {
    type, category: rule.category, severity: rule.severity,
    method: raw.method ? String(raw.method).toUpperCase() : null,
    uid, user_name: userName,
    attempt: raw.attempt != null ? Number(raw.attempt) : null,
    message: raw.message || defaultMessage(type, raw, userName),
    device_id: deviceId || raw.device || 'door-1',
    device_time: raw.ts || null,
    received_at: new Date().toISOString(),
  };
  const result = await db.query(
    `INSERT INTO events (type, category, severity, method, uid, user_name, attempt, message, device_id, device_time, received_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
    [row.type,row.category,row.severity,row.method,row.uid,row.user_name,row.attempt,row.message,row.device_id,row.device_time,row.received_at]
  );
  const saved = { id: result.rows[0].id, ...row };
  broadcast('door-event', saved);
  await maybeNotify(saved);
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
  if (before.rows[0] && before.rows[0].online === false) await storeEvent({ type: 'DEVICE_ONLINE' }, deviceId);
  broadcast('device', { device_id: deviceId, last_seen: now, online: true, rssi });
}
function requireKey(req, res, next) {
  if (!safeEqual(req.get('X-API-Key') || '', API_KEY)) return res.status(401).json({ error: 'Invalid API key' });
  next();
}

app.post('/api/events', requireKey, async (req, res) => {
  const deviceId = req.get('X-Device-Id') || 'door-1';
  const list = Array.isArray(req.body) ? req.body : [req.body];
  try {
    await touchDevice(deviceId, req.ip, req.body?.rssi);
    const saved = [];
    for (const event of list) if (String(event.type).toUpperCase() !== 'HEARTBEAT') saved.push(await storeEvent(event, deviceId));
    res.json({ ok: true, saved: saved.length });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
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
    recordDiagnostics(req.get('X-Device-Id') || 'door-1', req.body);
    await touchDevice(req.get('X-Device-Id') || 'door-1', req.ip, req.body?.rssi);
    res.json({ ok: true, serverTime: new Date().toISOString() });
  } catch (err) { res.status(500).json({ error: 'Database operation failed' }); }
});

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
async function canQueue() {
  const result = await db.query('SELECT online FROM devices ORDER BY last_seen DESC LIMIT 1');
  if (!result.rows[0] || !result.rows[0].online) return [503, 'The door lock is offline'];
  for (const c of commands.values()) if (['pending','sent'].includes(cmdStatus(c))) return [429, 'Another request is still running, try again in a moment'];
  for (const [k,c] of commands) if (Date.now() - c.created > 5*60000) commands.delete(k);
  return null;
}
app.post('/api/remote-lock', async (req,res) => {
  try {
    const err = await canQueue(); if (err) return res.status(err[0]).json({ error: err[1] });
    const id = nextCmdId++;
    commands.set(id,{id,kind:'lock',name:cleanName(req.body?.name),status:'pending',created:Date.now(),attempt:null});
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
    else await db.query('UPDATE devices SET last_seen=$1 WHERE device_id=$2',[new Date().toISOString(),devId]);
    const c=[...commands.values()].find(x=>cmdStatus(x)==='pending');
    if(!c) return res.status(204).end();
    c.status='sent';
    const line=c.kind==='lock'?`${c.id}:L:${c.name}`:`${c.id}:U:${c.pin}:${c.name}`;
    c.pin=null;
    res.type('text/plain').send(line);
  } catch (_) { res.status(500).end(); }
});
app.post('/api/commands/result',requireKey,(req,res)=>{
  const m=/^RES:(\d+):(OK|DENIED|LOCKED|CLOSED)(?::(\d+))?$/.exec(String(req.body?.line||'').trim());
  if(!m) return res.status(400).json({error:'Bad result line'});
  const c=commands.get(Number(m[1]));
  if(c){c.status={OK:'unlocked',DENIED:'denied',LOCKED:'locked_out',CLOSED:'locked'}[m[2]];c.attempt=m[3]?Number(m[3]):null;}
  res.json({ok:true});
});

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
    const ll=lastLock.rows[0], lo=lockout.rows[0];
    res.json({
      unlocksToday:await count('UNLOCK_SUCCESS'),failedToday:await count('ACCESS_DENIED'),lockoutsToday:await count('LOCKOUT'),
      lastAccess:lastAccess.rows[0]||null,
      doorState:ll?.type==='UNLOCK_SUCCESS'?'UNLOCKED':'LOCKED',
      autoLockAt:ll?.type==='UNLOCK_SUCCESS'?new Date(new Date(ll.received_at).getTime()+AUTO_LOCK_SEC*1000).toISOString():null,
      autoLockSec:AUTO_LOCK_SEC,lockedOut:lo?.type==='LOCKOUT',
      devices:devices.rows,telegram:telegramEnabled(),week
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
      await storeEvent({type:'DEVICE_OFFLINE'},d.device_id);
      broadcast('device',{...d,online:false});
    }
  }catch(err){console.error('Offline watchdog:',err.message);}
},15000);

app.listen(PORT,'0.0.0.0',()=>{
  const ips=Object.values(os.networkInterfaces()).flat().filter(i=>i&&i.family==='IPv4'&&!i.internal).map(i=>i.address);
  console.log('Smart Door Lock server running');
  console.log(`Dashboard: http://localhost:${PORT}`);
  ips.forEach(ip=>console.log(`LAN: http://${ip}:${PORT}`));
  console.log(`Telegram alerts: ${telegramEnabled()?'ON':'off'}`);
});
