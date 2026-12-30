/*
  Smart Door Lock — ESP8266 WiFi bridge (Railway / HTTPS version)
  ----------------------------------------------------------------
  Board: NodeMCU 1.0 (ESP-12E), esp8266 core 3.x

  WHY THIS VERSION
  The NodeMCU's own RX pin (GPIO3) is wired to its USB-serial chip through a
  ~470 ohm resistor. While the NodeMCU is plugged into USB, that chip holds RX
  high, and the UNO's signal (coming through the 1k/2k divider) can't pull it
  low. Result: ESP -> UNO works, heartbeat works, but nothing the UNO sends
  ever arrives. So this sketch talks to the UNO on two spare pins instead:

    UNO D1 (TX) --1k--+-- NodeMCU D5 (GPIO14)      (divider: 1k top,
                      |                              2k = 1k+1k to GND)
                     2k
                      |
                     GND
    NodeMCU D6 (GPIO12) ---------- UNO D0 (RX)
    NodeMCU GND ------------------ UNO GND

  The NodeMCU's USB port is then free for the Serial Monitor,
  where every line from the UNO and every HTTP result is printed
  (Serial Monitor speed: 9600, same as the UNO link).

  Set USE_SOFT_SERIAL to 0 only if you keep the old wiring on RX/TX AND power
  the NodeMCU without its USB cable.
*/

#include <ESP8266WiFi.h>
#include <ESP8266HTTPClient.h>
#include <WiFiClientSecure.h>
#include <SoftwareSerial.h>
#include <time.h>

// ======================= SETTINGS — edit these =======================
// WiFi name/password and API key live in secrets.h (git-ignored).
// First time: copy secrets.example.h to secrets.h and fill it in.
#include "secrets.h"
const char* WIFI_SSID   = SECRET_WIFI_SSID;
const char* WIFI_PASS   = SECRET_WIFI_PASS;
const char* SERVER_URL  = "https://smart-door-lock-production.up.railway.app";  // your laptop's IP — shown when you run "npm start"
const char* API_KEY     = SECRET_API_KEY;             // must match DEVICE_API_KEY on the server
const char* DEVICE_ID   = "door-1";
const long  TZ_OFFSET   = 7 * 3600;                    // WIB = UTC+7 (WITA = 8, WIT = 9)


#define USE_SOFT_SERIAL 1

const unsigned long HEARTBEAT_MS = 60000;
const unsigned long RETRY_MS     = 5000;
const unsigned long POLL_MS      = 1500;
const unsigned long TIMESYNC_MS  = 6UL * 3600 * 1000;

// ======================= UNO LINK =======================
#if USE_SOFT_SERIAL
SoftwareSerial unoSerial;
Stream& uno = unoSerial;
#else
Stream& uno = Serial;
#endif

#define LOG(...) Serial.printf(__VA_ARGS__)

// ======================= QUEUE =======================
const byte QUEUE_SIZE = 20;
String queue[QUEUE_SIZE];
byte qHead = 0, qCount = 0;

void enqueue(const String& s) {
  if (qCount == QUEUE_SIZE) { qHead = (qHead + 1) % QUEUE_SIZE; qCount--; LOG("[esp] queue full, dropped oldest\n"); }
  queue[(qHead + qCount) % QUEUE_SIZE] = s;
  qCount++;
}

// ======================= STATE =======================
WiFiClientSecure tls;
String line;
bool lastWifi = false;
unsigned long lastHeartbeat = 0, lastTry = 0, lastTimeSync = 0, lastPoll = 0;
String pendingResult = "";
// Serial-link diagnostics, reported in every heartbeat (shown by the dashboard's Serial pill).
unsigned long unoLines = 0, lastUnoLineAt = 0;
String lastUnoLine = "";
bool timeSent = false;

// Last state reported by the UNO ("STATE:LOCKED", "STATE:UNLOCKED:24", "STATE:LOCKOUT:12").
// Sent to the server with every poll and heartbeat so it can correct a missed event
// and notice when the UNO stops talking.
String unoState = "";
long unoSecs = -1;
unsigned long unoStateAt = 0;                    // 0 = no STATE line since this board started
const unsigned long UNO_SILENT_MS = 15000;       // UNO reports every 5 s; 15 s of silence = not responding
bool unoKnown() { return unoStateAt != 0; }
bool unoAlive() { return unoKnown() && millis() - unoStateAt < UNO_SILENT_MS; }
long unoSecsNow() {
  if (unoSecs < 0) return -1;
  long left = unoSecs - (long)((millis() - unoStateAt) / 1000);
  return left < 0 ? 0 : left;
}
void parseState(const String& st) {              // "UNLOCKED:24" / "LOCKED" / "LOCKOUT:12"
  int colon = st.indexOf(':');
  unoState = colon < 0 ? st : st.substring(0, colon);
  unoSecs = colon < 0 ? -1 : st.substring(colon + 1).toInt();
  unoStateAt = millis();
  if (unoStateAt == 0) unoStateAt = 1;
}
void addStateHeaders(HTTPClient& http) {
  http.addHeader("X-Queue", String(qCount));
  if (!unoKnown()) return;                       // old UNO firmware: report nothing
  http.addHeader("X-Controller", unoAlive() ? "1" : "0");
  if (unoAlive()) {
    http.addHeader("X-Door-State", unoState);
    if (unoSecs >= 0) http.addHeader("X-Door-Secs", String(unoSecsNow()));
  }
}

// Explains a negative HTTP code: DNS, TLS or plain connection problem.
void logNetError(const char* path, int code, HTTPClient& http) {
  char sslErr[96] = "";
  int sslCode = tls.getLastSSLError(sslErr, sizeof(sslErr));
  IPAddress ip;
  String host = String(SERVER_URL);
  host.replace("https://", ""); host.replace("http://", "");
  int slash = host.indexOf('/'); if (slash >= 0) host = host.substring(0, slash);
  bool dns = WiFi.hostByName(host.c_str(), ip);
  LOG("[esp] %s failed: %d %s | host '%s' dns=%s %s | ssl=%d %s | heap=%u\n",
      path, code, http.errorToString(code).c_str(), host.c_str(),
      dns ? "ok" : "FAIL", dns ? ip.toString().c_str() : "",
      sslCode, sslErr, ESP.getFreeHeap());
}

String serverHost() {
  String host = String(SERVER_URL);
  host.replace("https://", ""); host.replace("http://", "");
  int slash = host.indexOf('/'); if (slash >= 0) host = host.substring(0, slash);
  return host;
}

// HTTPS normally needs ~22 KB of RAM. If the server supports smaller TLS
// records, use 1 KB buffers instead (saves ~15 KB).
bool tlsSetupDone = false;
void setupTlsBuffers() {
  if (tlsSetupDone) return;
  tlsSetupDone = true;
  bool small = tls.probeMaxFragmentLength(serverHost().c_str(), 443, 1024);
  if (small) tls.setBufferSizes(1024, 1024);
  LOG("[esp] TLS small buffers: %s, free heap %u\n", small ? "yes" : "no", ESP.getFreeHeap());
}

String jsonEscape(const String& in) {
  String out; out.reserve(in.length() + 8);
  for (unsigned int i = 0; i < in.length(); i++) {
    char c = in[i];
    if (c == '"' || c == '\\') { out += '\\'; out += c; }
    else if ((unsigned char)c < 0x20) out += ' ';
    else out += c;
  }
  return out;
}

String heartbeatJson() {
  String b = "{\"rssi\":" + String(WiFi.RSSI()) +
             ",\"heap\":" + String(ESP.getFreeHeap()) +
             ",\"uno_lines\":" + String(unoLines);
  if (unoLines > 0) {
    b += ",\"last_line\":\"" + jsonEscape(lastUnoLine) + "\"";
    b += ",\"last_line_age_ms\":" + String(millis() - lastUnoLineAt);
  }
  b += ",\"queue\":" + String(qCount);
  if (unoKnown()) {
    b += ",\"controller\":" + String(unoAlive() ? 1 : 0);
    if (unoAlive()) {
      b += ",\"door\":\"" + unoState + "\"";
      if (unoSecs >= 0) b += ",\"secs\":" + String(unoSecsNow());
    }
  }
  return b + "}";
}

int postJson(const char* path, const String& body, String* response = nullptr) {
  HTTPClient http;
  if (!http.begin(tls, String(SERVER_URL) + path)) { LOG("[esp] http.begin failed for %s\n", path); return -1; }
  http.addHeader("Content-Type", "application/json");
  http.addHeader("X-API-Key", API_KEY);
  http.addHeader("X-Device-Id", DEVICE_ID);
  http.setTimeout(8000);
  int code = http.POST(body);
  if (response) *response = (code > 0) ? http.getString() : http.errorToString(code);
  if (code < 0) logNetError(path, code, http);
  http.end();
  return code;
}

void readUno() {
  while (uno.available()) {
    char c = uno.read();
    if (c == '\r') continue;
    if (c == '\n') {
      line.trim();
      if (line.length()) {
        LOG("[esp] from UNO: %s\n", line.c_str());
        unoLines++;
        lastUnoLine = line.substring(0, 120);
        lastUnoLineAt = millis();
      }
      if (line.startsWith("{")) enqueue(line);
      else if (line.startsWith("RES:")) pendingResult = line;
      else if (line.startsWith("STATE:")) parseState(line.substring(6));
      line = "";
    } else if (line.length() < 200) {
      line += c;
    }
  }
}

void setup() {
#if USE_SOFT_SERIAL
  Serial.begin(9600);                                     // USB Serial Monitor (debug)
  // RX=D5, TX=D6. 256-byte receive buffer, 1024-entry bit buffer (~4 KB).
  // The library default would reserve ~20 KB and leave too little RAM for HTTPS.
  unoSerial.begin(9600, SWSERIAL_8N1, D5, D6, false, 256, 1024);
#else
  Serial.setRxBufferSize(1024);                           // survive slow HTTPS calls
  Serial.begin(9600);
#endif
  LOG("\n[esp] bridge starting\n");

  tls.setInsecure();   // skips certificate check; fine for a class project
  tls.setTimeout(15000);
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.begin(WIFI_SSID, WIFI_PASS);
  configTime(0, 0, "pool.ntp.org", "time.google.com");
  line.reserve(200);
}

void loop() {
  // 1) lines from the UNO (also read again between slow network calls)
  readUno();

  bool wifi = WiFi.status() == WL_CONNECTED;
  if (wifi != lastWifi) {
    uno.println(wifi ? "WIFI:1" : "WIFI:0");
    LOG("[esp] WiFi %s\n", wifi ? WiFi.localIP().toString().c_str() : "disconnected");
    lastWifi = wifi;
    if (wifi) setupTlsBuffers();
  }
  if (!wifi) {
    static unsigned long lastWifiLog = 0;
    if (millis() - lastWifiLog > 5000) {
      lastWifiLog = millis();
      wl_status_t st = WiFi.status();
      const char* why =
        st == WL_NO_SSID_AVAIL   ? "network name not found (wrong SSID, or it is 5 GHz)" :
        st == WL_CONNECT_FAILED  ? "connect failed" :
        st == WL_WRONG_PASSWORD  ? "WRONG PASSWORD" :
        st == WL_IDLE_STATUS     ? "idle" :
        st == WL_DISCONNECTED    ? "still trying..." : "other";
      LOG("[esp] WiFi not connected to '%s': status %d = %s\n", WIFI_SSID, (int)st, why);
    }
    return;
  }

  // 2) answer for a phone request
  if (pendingResult.length()) {
    int code = postJson("/api/commands/result", "{\"line\":\"" + pendingResult + "\"}");
    LOG("[esp] result %s -> %d\n", pendingResult.c_str(), code);
    pendingResult = "";
  }
  readUno();

  // 3) send ONE queued event (before polling, so events aren't starved)
  if (qCount > 0 && (lastTry == 0 || millis() - lastTry > RETRY_MS)) {
    String resp;
    int code = postJson("/api/events", queue[qHead], &resp);
    LOG("[esp] POST /api/events %s -> %d %s\n", queue[qHead].c_str(), code, resp.c_str());
    if (code == 200 || code == 400 || code == 401) {   // 400/401 won't succeed on retry; logged above
      queue[qHead] = "";
      qHead = (qHead + 1) % QUEUE_SIZE;
      qCount--;
      lastTry = 0;
    } else {
      lastTry = millis();
    }
  }
  readUno();

  // 4) phone unlock / lock requests
  if (millis() - lastPoll > POLL_MS) {
    lastPoll = millis();
    HTTPClient http;
    if (http.begin(tls, String(SERVER_URL) + "/api/commands/next")) {
      http.addHeader("X-API-Key", API_KEY);
      http.addHeader("X-Device-Id", DEVICE_ID);
      addStateHeaders(http);
      http.setTimeout(5000);
      int code = http.GET();
      if (code == 200) {
        String cmd = http.getString();
        cmd.trim();
        LOG("[esp] command: %s\n", cmd.c_str());
        uno.print("CMD:");
        uno.println(cmd);
      } else if (code < 0) {
        logNetError("/api/commands/next", code, http);
      } else if (code != 204) {
        LOG("[esp] GET /api/commands/next -> %d\n", code);
      }
      http.end();
    }
  }
  readUno();

  // 5) heartbeat
  if (lastHeartbeat == 0 || millis() - lastHeartbeat > HEARTBEAT_MS) {
    lastHeartbeat = millis();
    int code = postJson("/api/heartbeat", heartbeatJson());
    LOG("[esp] heartbeat -> %d (free heap %u)\n", code, ESP.getFreeHeap());
    uno.println("WIFI:1");
  }

  // 6) internet time -> UNO's RTC
  time_t now = time(nullptr);
  if (now > 1700000000 && (!timeSent || millis() - lastTimeSync > TIMESYNC_MS)) {
    uno.print("TIME:");
    uno.println((unsigned long)(now + TZ_OFFSET));
    timeSent = true;
    lastTimeSync = millis();
  }
}