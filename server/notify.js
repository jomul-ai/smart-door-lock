// notify.js — push notifications through a Telegram bot (optional)
// Set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in .env to turn it on.

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const CHAT_ID = process.env.TELEGRAM_CHAT_ID;

function enabled() {
  return Boolean(TOKEN && CHAT_ID);
}

async function sendTelegram(text) {
  if (!enabled()) return { ok: false, reason: 'Telegram not configured' };
  try {
    const res = await fetch(`https://api.telegram.org/bot${TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: CHAT_ID, text, parse_mode: 'HTML' }),
    });
    const data = await res.json();
    if (!data.ok) console.error('[telegram] error:', data.description);
    return { ok: data.ok, reason: data.description };
  } catch (err) {
    console.error('[telegram] failed:', err.message);
    return { ok: false, reason: err.message };
  }
}

module.exports = { sendTelegram, telegramEnabled: enabled };
