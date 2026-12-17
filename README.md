# Smart Door Lock: Dashboard, Database & Firmware

```
[Keypad 4x4] [RFID RC522] [RTC DS3231] [LCD I2C] [Servo]
                    │
              Arduino UNO  ── checks PIN/card, 3-attempt lockout, moves the servo
                    │  (serial, one JSON line per event)
                ESP8266   ── WiFi; forwards events, heartbeat, internet time for the RTC
                    │  (HTTP POST + API key)
         Node.js server + SQLite database   ── stores everything, sends Telegram alerts
                    │  (live updates)
              Web dashboard (browser)
```

The UNO decides whether to open the door **by itself**. If the WiFi or the laptop is off, the lock still works. Events wait in the ESP8266 queue (up to 20) and are sent once the connection is back.

---

## 1. Run the server and dashboard

You need **Node.js 18 or newer** (https://nodejs.org).

```bash
cd server
npm install
cp .env.example .env        # Windows: copy .env.example .env
npm start
```

Open **http://localhost:3000**. The terminal also prints the address the ESP8266 must use, for example `http://192.168.1.10:3000`.

**Test without the hardware.** In a second terminal, run:

```bash
npm run simulate             # random unlocks + one lockout
node simulate.js lockout     # 3 wrong PINs -> lockout alert
node simulate.js unlock      # a single RFID unlock
```

### What the dashboard has
- **Status bar:** door locked/unlocked, device online/offline, live connection
- **Today's stats:** unlocks, failed attempts, lockouts, and who opened the door last
- **7-day chart and live activity feed**
- **Access history:** every unlock, denied attempt and re-lock, with RTC time, user, method and card UID. You can search, filter, and export to CSV.
- **Security events:** failed attempts, lockouts, device offline/online and reboots, with a severity level
- **Users & cards:** gives names to RFID UIDs. An unknown card in the history has a **register** button next to it.
- **Notifications:** browser pop-ups, Telegram, and switches for which events notify you

The database is `server/data/doorlock.db` (SQLite). You can open it with *DB Browser for SQLite*.

---

## 1b. Unlock from your phone

Open **http://<laptop-IP>:3000/unlock.html** on your phone. The phone must be on the same WiFi, and the IP is printed by `npm start`. You can also tap **📱 Unlock from phone** on the dashboard. To make it work like an app, choose **Add to Home Screen** in the browser menu.

How it works:
```
Phone ──PIN──► server (keeps it in memory only, max 15 s) ──► ESP8266 (checks every 1.5 s)
   ▲                                                           │ "CMD:<id>:<pin>:<name>"
   └──── result: unlocked / wrong PIN / locked out ◄── UNO checks the PIN like the keypad
```
- **Unlock:** enter the **6-digit PIN** (the same one as the keypad). The PIN is checked on the UNO, never on the server.
- **While unlocked:** the app shows a 1-minute countdown ring and a **🔒 Lock now** button. Locking needs no PIN.
- The door locks itself after **1 minute**. Unlocking again while it's open restarts the minute.
- The page updates live, so if someone opens the door with a card it switches to the unlocked screen.
- Wrong PINs from the phone count toward the **same 3-attempt lockout**.
- History shows **who unlocked and who locked**: method **📱 Phone** with the name typed on the phone page, `KEYPAD` (A key), or `AUTO` (1-minute timer).
- It takes about 1–3 s, because the ESP8266 checks for requests every 1.5 s.
- Test it without hardware: `node simulate.js device` runs a fake lock with PIN 123456.

**Security trade-offs:**
- Anyone on your WiFi can open this page. They still need the PIN, and the lockout limits guessing.
- The PIN travels over plain HTTP inside your home network.
- **Don't put this on the internet as it is.** To use it from outside, you'd need a login and HTTPS. A VPN like Tailscale is the safest easy option.

---

## 2. Telegram notifications (phone alerts)

1. In Telegram, message **@BotFather** and send `/newbot`. Copy the **token** it gives you.
2. Send any message to your new bot.
3. Open `https://api.telegram.org/bot<TOKEN>/getUpdates` in a browser and copy `"chat":{"id": ...}`.
4. Put both values in `server/.env`:
   ```
   TELEGRAM_BOT_TOKEN=123456:ABC...
   TELEGRAM_CHAT_ID=987654321
   ```
5. Restart `npm start`. In the dashboard, open **Notifications → Send test**.

Default alerts: door unlocked, lockout (3 failed attempts) and device offline. You can also turn on "every failed attempt".

---

## 3. Wiring (Arduino UNO)

| Part | Pin | Arduino UNO |
|---|---|---|
| **RFID RC522** | SDA (SS) | D10 |
| | SCK | D13 |
| | MOSI | D11 |
| | MISO | D12 |
| | RST | D9 |
| | 3.3V | **3.3V (not 5V!)** |
| | GND | GND |
| **Keypad 4x4** (left → right) | R1 R2 R3 R4 | D8 D7 D6 D5 |
| | C1 C2 C3 C4 | D4 D3 D2 A0 |
| **LCD 16x2 I2C** | SDA / SCL | A4 / A5 |
| **RTC DS3231** | SDA / SCL | A4 / A5 (shared with the LCD) |
| **Servo** | signal (orange) | A1 |
| | power (red) | **external 5V** (share GND with the UNO) |
| **ESP8266** | TX | A2 |
| | RX | A3 **through a voltage divider** (A3 → 1kΩ → ESP RX → 2kΩ → GND) |
| | 3.3V / GND | 3.3V regulator (AMS1117) / GND |

**Power tips.** These cause most "it randomly resets" problems:
- The ESP8266 needs about 300 mA at peak. The UNO's 3.3V pin can't supply that, so use an AMS1117-3.3 module or a NodeMCU powered over its own USB.
- The servo can reset the UNO when it moves. Power it from a separate 5V supply and **connect all the GNDs together**.

---

## 4. Upload the firmware

### Arduino UNO: `firmware/arduino_door_lock/arduino_door_lock.ino`
Install these from Library Manager: **MFRC522**, **Keypad** (Mark Stanley), **LiquidCrystal I2C** (Frank de Brabander) and **RTClib** (Adafruit).

At the top of the sketch, edit:
- `CORRECT_PIN`: default `123456` (must be exactly 6 digits)
- `CARDS[]`: your card UIDs and names. To find a card's UID, scan it and read the Serial Monitor (9600 baud), which prints `Card UID: XXXXXXXX`.
- `LOCKOUT_MS` (30 s) and `UNLOCK_MS` (60 s). If you change `UNLOCK_MS`, also set `AUTO_LOCK_SEC` in `server/.env` so the app countdown matches.
- Servo angles, if your latch moves the wrong way

Keypad keys: type the **6-digit PIN**, which is checked automatically after the 6th digit. **\*** clears, **D** deletes the last digit, and **A** locks the door right away while it is unlocked.

### ESP8266: `firmware/esp8266_bridge/esp8266_bridge.ino`
1. Add the board URL in **File → Preferences**: `http://arduino.esp8266.com/stable/package_esp8266com_index.json`
2. Install **esp8266** in Boards Manager. Choose *NodeMCU 1.0* or *Generic ESP8266 Module* (ESP-01).
3. Copy `secrets.example.h` to `secrets.h` in the same folder and fill in `SECRET_WIFI_SSID`, `SECRET_WIFI_PASS` and `SECRET_API_KEY` (same as `DEVICE_API_KEY`). `secrets.h` is git-ignored. Then set `SERVER_URL` in the sketch.
4. **Disconnect the TX/RX wires to the UNO while uploading.**

The laptop and the ESP8266 must be on the **same WiFi network**. If nothing arrives, allow Node.js through the Windows Firewall.

---

## 5. How the lock logic works

```
IDLE ──correct PIN / known card / app PIN──► UNLOCKED (servo 90°, LCD countdown)
                                               │ 60 s, or A on keypad, or "Lock now" in app
                                               ▼
                                          DOOR_LOCKED ─► IDLE
  │
  └─wrong PIN / unknown card──► ACCESS_DENIED (attempt 1/3, 2/3)
                                     │ 3rd failure
                                     ▼
                         LOCKOUT 30 s (input ignored, alert sent) ──► LOCKOUT_END ─► IDLE
```

- PIN and RFID failures share one counter. For example, 2 wrong PINs + 1 unknown card = lockout.
- A successful unlock resets the counter.
- The RTC DS3231 timestamps every event. The ESP8266 corrects the RTC from internet time every 6 h.

## Event types (database `events.type`)
`UNLOCK_SUCCESS`, `ACCESS_DENIED`, `DOOR_LOCKED`, `LOCKOUT`, `LOCKOUT_END`, `DEVICE_BOOT`, `DEVICE_ONLINE`, `DEVICE_OFFLINE`

## API (for your report)
| Method | URL | Used by |
|---|---|---|
| POST | `/api/events` (header `X-API-Key`) | ESP8266: send an event |
| POST | `/api/heartbeat` | ESP8266: "I'm alive" every 60 s |
| GET | `/api/events?view=access\|security&method=&type=&q=` | dashboard |
| GET | `/api/stats` | dashboard |
| GET | `/api/stream` | dashboard live updates (Server-Sent Events) |
| GET/POST/DELETE | `/api/users` | card owners |
| GET | `/api/export.csv` | download all history |
| POST | `/api/remote-unlock` `{pin, name}` (6 digits) | phone page: unlock |
| POST | `/api/remote-lock` `{name}` | phone page: lock now |
| GET | `/api/remote-unlock/:id` | phone page: wait for the result |
| GET | `/api/commands/next` (API key) | ESP8266: pick up a phone PIN |
| POST | `/api/commands/result` (API key) | ESP8266: report the UNO's answer |

## Ideas to extend
- Change the PIN or add cards from the dashboard. The ESP8266 would pull the list from the server.
- Give each phone user their own PIN, or add a login, so the history shows exactly who unlocked.
- Add a buzzer that beeps on a denied attempt and sounds an alarm during a lockout.
- Add a door reed switch to detect "door left open".
- Add a login page before putting the dashboard on the internet. It currently has **no password**, so keep it on your home network.
