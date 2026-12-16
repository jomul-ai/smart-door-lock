/*
  Smart Door Lock — ESP8266 WiFi bridge
  -------------------------------------
  Works on NodeMCU / Wemos D1 mini / ESP-01.
  Board in Arduino IDE: install "esp8266" core (Boards Manager URL:
  http://arduino.esp8266.com/stable/package_esp8266com_index.json)

  What it does:
    - Reads JSON lines from the Arduino UNO (Serial, 9600 baud)
    - POSTs each one to the server:  SERVER_URL/api/events
    - Keeps up to 20 events in a queue if WiFi/server is down, sends them later
    - Sends a heartbeat every 60 s so the dashboard knows the lock is online
    - Checks the server every 1.5 s for unlock/lock requests from the phone app and passes it to the UNO
      ("CMD:<id>:U:<pin>:<name>" to unlock, "CMD:<id>:L:<name>" to lock), then reports the UNO's answer ("RES:...") back to the server
    - Tells the UNO "WIFI:1"/"WIFI:0" and sends internet time "TIME:<unix>" to keep the RTC accurate

  IMPORTANT: unplug the wires to the UNO while uploading to this board.
*/

#include <ESP8266WiFi.h>
#include <ESP8266HTTPClient.h>
#include <WiFiClient.h>
#include <time.h>

// ======================= SETTINGS — edit these =======================
const char* WIFI_SSID   = "YOUR_WIFI_NAME";
const char* WIFI_PASS   = "YOUR_WIFI_PASSWORD";
const char* SERVER_URL  = "http://192.168.1.10:3000";  // your laptop's IP — shown when you run "npm start"
const char* API_KEY     = "change-me-123";             // must match DEVICE_API_KEY in server/.env
const char* DEVICE_ID   = "door-1";
const long  TZ_OFFSET   = 7 * 3600;                    // WIB = UTC+7 (WITA = 8, WIT = 9)

const unsigned long HEARTBEAT_MS = 60000;
const unsigned long RETRY_MS     = 5000;
const unsigned long POLL_MS      = 1500;                // how often to check for phone unlock requests
const unsigned long TIMESYNC_MS  = 6UL * 3600 * 1000;  // every 6 h

// ======================= QUEUE =======================
const byte QUEUE_SIZE = 20;
String queue[QUEUE_SIZE];
byte qHead = 0, qCount = 0;

void enqueue(const String& s) {
  if (qCount == QUEUE_SIZE) { qHead = (qHead + 1) % QUEUE_SIZE; qCount--; }   // drop oldest
  queue[(qHead + qCount) % QUEUE_SIZE] = s;
  qCount++;
}

// ======================= STATE =======================
WiFiClient client;
String line;
bool lastWifi = false;
unsigned long lastHeartbeat = 0, lastTry = 0, lastTimeSync = 0, lastPoll = 0;
String pendingResult = "";   // answer from the UNO for a phone request
bool timeSent = false;

int postJson(const char* path, const String& body) {
  HTTPClient http;
  http.begin(client, String(SERVER_URL) + path);
  http.addHeader("Content-Type", "application/json");
  http.addHeader("X-API-Key", API_KEY);
  http.addHeader("X-Device-Id", DEVICE_ID);
  http.setTimeout(4000);
  int code = http.POST(body);
  http.end();
  return code;
}

void setup() {
  Serial.begin(9600);          // to/from Arduino UNO
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.begin(WIFI_SSID, WIFI_PASS);
  configTime(0, 0, "pool.ntp.org", "time.google.com");
  line.reserve(200);
}

void loop() {
  // 1) read lines from the UNO
  while (Serial.available()) {
    char c = Serial.read();
    if (c == '\r') continue;
    if (c == '\n') {
      line.trim();
      if (line.startsWith("{")) enqueue(line);
      else if (line.startsWith("RES:")) pendingResult = line;
      line = "";
    } else if (line.length() < 200) {
      line += c;
    }
  }

  bool wifi = WiFi.status() == WL_CONNECTED;

  // 2) tell the UNO about WiFi status changes (and every heartbeat)
  if (wifi != lastWifi) { Serial.println(wifi ? "WIFI:1" : "WIFI:0"); lastWifi = wifi; }

  if (!wifi) return;

  // 3) phone unlock: report the UNO's answer first (the phone is waiting for it)
  if (pendingResult.length()) {
    postJson("/api/commands/result", "{\"line\":\"" + pendingResult + "\"}");
    pendingResult = "";
  }

  // 4) phone unlock: ask the server if someone typed a PIN in the app
  if (millis() - lastPoll > POLL_MS) {
    lastPoll = millis();
    HTTPClient http;
    http.begin(client, String(SERVER_URL) + "/api/commands/next");
    http.addHeader("X-API-Key", API_KEY);
    http.addHeader("X-Device-Id", DEVICE_ID);
    http.setTimeout(3000);
    if (http.GET() == 200) {
      String cmd = http.getString();       // "<id>:U:<pin>:<name>" or "<id>:L:<name>"
      cmd.trim();
      Serial.print("CMD:");
      Serial.println(cmd);
    }
    http.end();
  }

  // 5) send queued events
  if (qCount > 0 && millis() - lastTry > (lastTry ? RETRY_MS : 0)) {
    int code = postJson("/api/events", queue[qHead]);
    if (code == 200 || code == 400 || code == 401) {   // 400/401 = bad data or key: drop it, don't retry forever
      queue[qHead] = "";
      qHead = (qHead + 1) % QUEUE_SIZE;
      qCount--;
      lastTry = 0;
    } else {
      lastTry = millis();                              // server unreachable -> retry later
    }
  }

  // 6) heartbeat
  if (millis() - lastHeartbeat > HEARTBEAT_MS || lastHeartbeat == 0) {
    lastHeartbeat = millis();
    postJson("/api/heartbeat", "{\"rssi\":" + String(WiFi.RSSI()) + "}");
    Serial.println("WIFI:1");
  }

  // 7) internet time -> UNO's RTC
  time_t now = time(nullptr);
  if (now > 1700000000 && (!timeSent || millis() - lastTimeSync > TIMESYNC_MS)) {
    Serial.print("TIME:");
    Serial.println((unsigned long)(now + TZ_OFFSET));
    timeSent = true;
    lastTimeSync = millis();
  }
}
