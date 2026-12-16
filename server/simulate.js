// simulate.js — pretend to be the door lock so you can test the dashboard without hardware.
// Usage:  npm run simulate            (random demo events)
//         node simulate.js lockout    (3 wrong PINs -> lockout)
//         node simulate.js unlock     (one RFID unlock)
//         node simulate.js device     (acts as a live lock: answers phone unlock/lock, PIN 123456)
require('dotenv').config();
const URL = `http://localhost:${process.env.PORT || 3000}`;
const KEY = process.env.DEVICE_API_KEY || 'change-me-123';

const users = [{ name: 'Rara', uid: 'A1B2C3D4' }, { name: 'Papa', uid: '73F0119A' }, { name: 'Mama', uid: '04C2AB11' }];
const ts = () => { const d = new Date(), p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function send(ev) {
  const res = await fetch(URL + '/api/events', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-API-Key': KEY, 'X-Device-Id': 'door-1' }, body: JSON.stringify({ ts: ts(), ...ev }) });
  console.log(ev.type.padEnd(15), ev.method || '', ev.user || ev.uid || '', '->', res.status);
}

async function unlock() {
  const u = users[Math.floor(Math.random() * users.length)];
  if (Math.random() < 0.6) await send({ type: 'UNLOCK_SUCCESS', method: 'RFID', uid: u.uid, user: u.name });
  else await send({ type: 'UNLOCK_SUCCESS', method: 'PIN', user: 'PIN user' });
  await sleep(1500);
  await send({ type: 'DOOR_LOCKED', method: 'AUTO' });
}

async function lockout() {
  for (let i = 1; i <= 3; i++) {
    const rfid = Math.random() < 0.5;
    await send(rfid ? { type: 'ACCESS_DENIED', method: 'RFID', uid: 'DEADBEEF', attempt: i } : { type: 'ACCESS_DENIED', method: 'PIN', attempt: i });
    await sleep(800);
  }
  await send({ type: 'LOCKOUT', method: 'PIN', attempt: 3, duration: 30 });
  await sleep(3000);
  await send({ type: 'LOCKOUT_END' });
}

// Fake door lock: same rules as the UNO (PIN 123456, 3 tries, 30 s lockout, auto-lock after 60 s)
async function device() {
  const H = { 'X-API-Key': KEY, 'X-Device-Id': 'door-1', 'Content-Type': 'application/json' };
  const AUTO = Number(process.env.AUTO_LOCK_SEC || 60) * 1000;
  let failed = 0, lockedUntil = 0, unlocked = false, autoTimer = null;
  const lock = async (method, user) => { clearTimeout(autoTimer); unlocked = false; await send({ type: 'DOOR_LOCKED', method, user }); };
  const unlock = async (user) => { unlocked = true; failed = 0; clearTimeout(autoTimer); autoTimer = setTimeout(() => lock('AUTO'), AUTO); };
  await send({ type: 'DEVICE_BOOT' });
  console.log('Fake lock running (PIN 123456). Open http://localhost:3000/unlock.html — Ctrl+C to stop.');
  setInterval(() => fetch(URL + '/api/heartbeat', { method: 'POST', headers: H, body: '{"rssi":-55}' }), 20000);
  for (;;) {
    await sleep(1000);
    if (lockedUntil && Date.now() > lockedUntil) { lockedUntil = 0; failed = 0; await send({ type: 'LOCKOUT_END' }); }
    const r = await fetch(URL + '/api/commands/next', { headers: H });
    if (r.status !== 200) continue;
    const [id, kind, a, b] = (await r.text()).split(':');
    const reply = (res) => fetch(URL + '/api/commands/result', { method: 'POST', headers: H, body: JSON.stringify({ line: `RES:${id}:${res}` }) });

    if (kind === 'L') { await reply('CLOSED'); if (unlocked) await lock('APP', a); continue; }

    const pin = a, name = b;
    if (lockedUntil) { await reply('LOCKED'); continue; }
    if (unlocked) { await reply('OK'); await unlock(name); continue; }      // restart the timer
    if (pin === '123456') { await reply('OK'); await send({ type: 'UNLOCK_SUCCESS', method: 'APP', user: name }); await unlock(name); continue; }
    failed++;
    await reply(failed >= 3 ? 'LOCKED' : `DENIED:${failed}`);
    await send({ type: 'ACCESS_DENIED', method: 'APP', attempt: failed });
    if (failed >= 3) { lockedUntil = Date.now() + 30000; await send({ type: 'LOCKOUT', method: 'APP', attempt: 3, duration: 30 }); }
  }
}

(async () => {
  const mode = process.argv[2];
  if (mode === 'device') return device();
  if (mode === 'lockout') return lockout();
  if (mode === 'unlock') return unlock();
  await send({ type: 'DEVICE_BOOT' });
  for (let i = 0; i < 6; i++) { await unlock(); await sleep(600); if (i === 2) { await send({ type: 'ACCESS_DENIED', method: 'PIN', attempt: 1 }); await sleep(500); } }
  await lockout();
  console.log('\nDone. Open http://localhost:3000 to see the results.');
})().catch((e) => console.error('Is the server running? (npm start)\n', e.message));
