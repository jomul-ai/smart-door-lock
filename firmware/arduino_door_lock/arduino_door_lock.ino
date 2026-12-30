/*
  SMART DOOR LOCK — Arduino UNO main controller
  Adapted from the user's working prototype to communicate with the
  ESP8266 bridge supplied in smart-door-lock-4(1).zip.

  PRESERVED USER WIRING:
    RC522 SS/SDA = D10, RST = A2, SCK = D13, MOSI = D11, MISO = D12
    Servo signal = A0
    Buzzer = A1
    Keypad rows = D2,D3,D4,D5; columns = D6,D7,D8,D9
    LCD + DS3231 share I2C: SDA=A4, SCL=A5
    ESP8266 TX -> UNO D0 (RX)
    UNO D1 (TX) -> NodeMCU RX through the 1k + 2k voltage divider

  SERIAL PROTOCOL (9600 baud) matches esp8266_bridge.ino:
    UNO -> ESP: one JSON event per line
    ESP -> UNO: WIFI:1, WIFI:0, TIME:<unix>, CMD:<id>:U:<pin>:<name>
                or CMD:<id>:L:<name>
    UNO -> ESP: RES:<id>:OK / DENIED:<attempt> / LOCKED / CLOSED

  IMPORTANT:
    - Disconnect UNO D0/D1 from NodeMCU while uploading this sketch.
    - Disconnect NodeMCU TX/RX from UNO while uploading the ESP8266 sketch.
    - RC522 VCC must be 3.3V, not 5V. UNO-to-RC522 signal level shifting
      is required unless you already have a suitable level shifter.
*/

#include <SPI.h>
#include <MFRC522.h>
#include <Keypad.h>
#include <Servo.h>
#include <Wire.h>
#include <LiquidCrystal_I2C.h>
#include <RTClib.h>
#include <string.h>
#include <stdlib.h>

// ===================== PIN CONFIGURATION =====================
#define RFID_SS       10
#define RFID_RST      A2
#define SERVO_PIN     A0
#define BUZZER_PIN    A1

// ===================== PROJECT SETTINGS =====================
const char CORRECT_PIN[] = "123456";  // Change to your own 6-digit PIN
const byte PIN_LENGTH = 6;
const byte MAX_ATTEMPTS = 3;
const unsigned long LOCKOUT_MS = 30000UL;  // 30 seconds
const unsigned long UNLOCK_DURATION = 30000UL; // Keep prototype's original 30 seconds
const int LOCKED_POSITION = 0;
const int UNLOCKED_POSITION = 120;

// Add your own RFID UID(s), uppercase hexadecimal, no spaces.
// This default UID is the one in the working code you supplied.
struct AuthorizedCard { const char* uid; const char* name; };
const AuthorizedCard AUTHORIZED_CARDS[] = {
  { "CB746353", "User 1" },
  { "XXXXXXXX", "User 2" }   // <-- replace with your second card's UID
};
const byte CARD_COUNT = sizeof(AUTHORIZED_CARDS) / sizeof(AUTHORIZED_CARDS[0]);

// ===================== COMPONENTS =====================
MFRC522 rfid(RFID_SS, RFID_RST);
Servo doorServo;
LiquidCrystal_I2C lcd(0x27, 16, 2);
RTC_DS3231 rtc;
bool rtcAvailable = false;
bool wifiConnected = false;

// ===================== KEYPAD =====================
const byte ROWS = 4;
const byte COLS = 4;
char keys[ROWS][COLS] = {
  {'1', '2', '3', 'A'},
  {'4', '5', '6', 'B'},
  {'7', '8', '9', 'C'},
  {'*', '0', '#', 'D'}
};
byte rowPins[ROWS] = {2, 3, 4, 5};
byte colPins[COLS] = {6, 7, 8, 9};
Keypad keypad = Keypad(makeKeymap(keys), rowPins, colPins, ROWS, COLS);

// ===================== STATE =====================
enum DoorState { DOOR_IDLE, UNLOCKED, LOCKED_OUT };
DoorState doorState = DOOR_IDLE;
unsigned long stateStarted = 0;
unsigned long lastScreenUpdate = 0;
unsigned long lastStateReport = 0;
const unsigned long STATE_REPORT_MS = 5000UL;
byte failedAttempts = 0;
char enteredPIN[PIN_LENGTH + 1] = "";
byte pinLength = 0;
char serialLine[100];
byte serialLength = 0;

// ===================== SMALL HELPERS =====================
void clearPIN() {
  pinLength = 0;
  enteredPIN[0] = '\0';
}

void makeTimestamp(char* output, size_t outputSize) {
  if (!rtcAvailable) { output[0] = '\0'; return; }
  DateTime now = rtc.now();
  snprintf(output, outputSize, "%04d-%02d-%02dT%02d:%02d:%02d",
           now.year(), now.month(), now.day(),
           now.hour(), now.minute(), now.second());
}

void sendEvent(const char* type, const char* method = "", const char* uid = "",
               const char* user = "", int attempt = 0, int duration = 0) {
  char ts[24];
  makeTimestamp(ts, sizeof(ts));

  // The ESP8266 bridge forwards each JSON line to POST /api/events.
  Serial.print(F("{\"type\":\"")); Serial.print(type); Serial.print(F("\""));
  if (ts[0]) { Serial.print(F(",\"ts\":\"")); Serial.print(ts); Serial.print('"'); }
  if (method[0]) { Serial.print(F(",\"method\":\"")); Serial.print(method); Serial.print('"'); }
  if (uid[0]) { Serial.print(F(",\"uid\":\"")); Serial.print(uid); Serial.print('"'); }
  if (user[0]) { Serial.print(F(",\"user\":\"")); Serial.print(user); Serial.print('"'); }
  if (attempt > 0) { Serial.print(F(",\"attempt\":"); Serial.print(attempt); }
  if (duration > 0) { Serial.print(F(",\"duration\":"); Serial.print(duration); }
  Serial.println('}');
}

void lcdLine(byte row, const char* message) {
  lcd.setCursor(0, row);
  char padded[17];
  snprintf(padded, sizeof(padded), "%-16.16s", message);
  lcd.print(padded);
}

void showHomeScreen() {
  if (doorState == LOCKED_OUT) return;
  if (rtcAvailable) {
    DateTime now = rtc.now();
    char top[17];
    snprintf(top, sizeof(top), "%02d:%02d:%02d %02d/%02d",
             now.hour(), now.minute(), now.second(), now.day(), now.month());
    lcdLine(0, top);
  } else {
    lcdLine(0, "Scan RFID or PIN");
  }

  char bottom[17] = "PIN: ";
  for (byte i = 0; i < pinLength; i++) bottom[5 + i] = '*';
  bottom[5 + pinLength] = '\0';
  lcdLine(1, bottom);
  lcd.setCursor(15, 0);
  lcd.print(wifiConnected ? 'W' : '!');
}

void sendCommandResult(unsigned long id, const char* result, int attempt = 0) {
  Serial.print(F("RES:"));
  Serial.print(id);
  Serial.print(':');
  Serial.print(result);
  if (attempt > 0) { Serial.print(':'); Serial.print(attempt); }
  Serial.println();
}

// Tells the NodeMCU what the lock is doing right now, e.g. "STATE:UNLOCKED:24"
// (state + seconds left). Sent after every change and every 5 s, so the server can
// correct the dashboard if an event was lost, and can tell this board is alive.
// It reports the servo command, not a sensor reading.
void reportState() {
  unsigned long elapsed = millis() - stateStarted;
  Serial.print(F("STATE:"));
  if (doorState == UNLOCKED) {
    Serial.print(F("UNLOCKED:"));
    Serial.println(elapsed >= UNLOCK_DURATION ? 0UL : (UNLOCK_DURATION - elapsed + 999) / 1000);
  } else if (doorState == LOCKED_OUT) {
    Serial.print(F("LOCKOUT:"));
    Serial.println(elapsed >= LOCKOUT_MS ? 0UL : (LOCKOUT_MS - elapsed + 999) / 1000);
  } else {
    Serial.println(F("LOCKED"));
  }
  lastStateReport = millis();
}

// ===================== DOOR ACTIONS =====================
void lockDoor(const char* method, const char* user = "") {
  doorServo.write(LOCKED_POSITION);
  doorState = DOOR_IDLE;
  clearPIN();
  sendEvent("DOOR_LOCKED", method, "", user, 0, 0);
  reportState();
  lcdLine(0, "Door locked");
  lcdLine(1, "Access secured");
  delay(700);
  showHomeScreen();
}

void grantAccess(const char* method, const char* uid, const char* user) {
  failedAttempts = 0;
  clearPIN();
  doorServo.write(UNLOCKED_POSITION);
  doorState = UNLOCKED;
  stateStarted = millis();
  lastScreenUpdate = 0;
  tone(BUZZER_PIN, 1500, 150);
  lcdLine(0, "ACCESS GRANTED");
  char welcome[17];
  snprintf(welcome, sizeof(welcome), "Welcome %.9s", user[0] ? user : "User");
  lcdLine(1, welcome);
  sendEvent("UNLOCK_SUCCESS", method, uid, user, 0, UNLOCK_DURATION / 1000);
  reportState();
}

void denyAccess(const char* method, const char* uid = "") {
  failedAttempts++;
  clearPIN();
  sendEvent("ACCESS_DENIED", method, uid, "", failedAttempts, 0);
  tone(BUZZER_PIN, 1000, 200);

  if (failedAttempts >= MAX_ATTEMPTS) {
    doorState = LOCKED_OUT;
    stateStarted = millis();
    lastScreenUpdate = 0;
    sendEvent("LOCKOUT", method, uid, "", failedAttempts, LOCKOUT_MS / 1000);
    reportState();
    lcdLine(0, "!! LOCKED OUT !!");
    lcdLine(1, "Wait 30 seconds");
  } else {
    lcdLine(0, "ACCESS DENIED");
    char message[17];
    snprintf(message, sizeof(message), "Tries left: %d", MAX_ATTEMPTS - failedAttempts);
    lcdLine(1, message);
    delay(1200);
    showHomeScreen();
  }
}

// ===================== RFID =====================
void checkRFID() {
  char uid[21] = "";
  for (byte i = 0; i < rfid.uid.size && i < 10; i++) {
    char byteText[3];
    snprintf(byteText, sizeof(byteText), "%02X", rfid.uid.uidByte[i]);
    strcat(uid, byteText);
  }
  rfid.PICC_HaltA();
  rfid.PCD_StopCrypto1();

  if (doorState != DOOR_IDLE) return;

  for (byte i = 0; i < CARD_COUNT; i++) {
    if (strcasecmp(uid, AUTHORIZED_CARDS[i].uid) == 0) {
      grantAccess("RFID", uid, AUTHORIZED_CARDS[i].name);
      return;
    }
  }
  denyAccess("RFID", uid);
}

// ===================== KEYPAD =====================
void checkPIN() {
  if (strcmp(enteredPIN, CORRECT_PIN) == 0) {
    grantAccess("PIN", "", "PIN user");
  } else {
    denyAccess("PIN", "");
  }
}

void handleKeypad(char key) {
  if (key == '*') {
    clearPIN();
    showHomeScreen();
    return;
  }

  // D deletes the last digit; A locks the door while it is unlocked.
  if (key == 'D') {
    if (pinLength > 0) enteredPIN[--pinLength] = '\0';
    showHomeScreen();
    return;
  }

  if (key == 'A' && doorState == UNLOCKED) {
    lockDoor("KEYPAD", "");
    return;
  }

  if (key == '#') {
    if (pinLength == PIN_LENGTH) checkPIN();
    else {
      lcdLine(0, "Enter 6 digits");
      delay(800);
      clearPIN();
      showHomeScreen();
    }
    return;
  }

  if (key >= '0' && key <= '9' && pinLength < PIN_LENGTH) {
    enteredPIN[pinLength++] = key;
    enteredPIN[pinLength] = '\0';
    if (pinLength == PIN_LENGTH) {
      // Preserve the original prototype behavior: press # to submit.
      showHomeScreen();
    } else {
      showHomeScreen();
    }
  }
}

// ===================== REMOTE COMMANDS FROM ESP8266 =====================
void handleRemoteCommand(char* command) {
  // command is: <id>:U:<pin>:<name> or <id>:L:<name>
  char* idText = strtok(command, ":");
  char* action = strtok(NULL, ":");
  if (!idText || !action) return;
  unsigned long id = strtoul(idText, NULL, 10);

  if (action[0] == 'L') {
    char* name = strtok(NULL, ":");
    if (!name || !*name) name = (char*)"Phone";
    if (doorState == UNLOCKED) lockDoor("APP", name);
    sendCommandResult(id, "CLOSED");
    return;
  }

  if (action[0] == 'U') {
    char* pin = strtok(NULL, ":");
    char* name = strtok(NULL, ":");
    if (!pin) { sendCommandResult(id, "DENIED", failedAttempts); return; }
    if (!name || !*name) name = (char*)"Phone";

    if (doorState == LOCKED_OUT) {
      sendCommandResult(id, "LOCKED");
      return;
    }
    if (doorState == UNLOCKED) {
      stateStarted = millis();
      reportState();
      sendCommandResult(id, "OK");
      return;
    }
    if (strcmp(pin, CORRECT_PIN) == 0) {
      grantAccess("APP", "", name);
      sendCommandResult(id, "OK");
    } else {
      byte nextAttempt = failedAttempts + 1;
      denyAccess("APP", "");
      if (doorState == LOCKED_OUT) sendCommandResult(id, "LOCKED");
      else sendCommandResult(id, "DENIED", nextAttempt);
    }
  }
}

void processIncomingLine(char* input) {
  if (strncmp(input, "WIFI:", 5) == 0) {
    wifiConnected = (input[5] == '1');
  } else if (strncmp(input, "CMD:", 4) == 0) {
    handleRemoteCommand(input + 4);
  } else if (strncmp(input, "TIME:", 5) == 0 && rtcAvailable) {
    unsigned long unixTime = strtoul(input + 5, NULL, 10);
    if (unixTime > 1700000000UL) {
      long difference = (long)(unixTime - rtc.now().unixtime());
      if (abs(difference) > 5) rtc.adjust(DateTime((uint32_t)unixTime));
    }
  }
}

void readESP() {
  while (Serial.available() > 0) {
    char c = (char)Serial.read();
    if (c == '\r') continue;
    if (c == '\n') {
      serialLine[serialLength] = '\0';
      if (serialLength > 0) processIncomingLine(serialLine);
      serialLength = 0;
    } else if (serialLength < sizeof(serialLine) - 1) {
      serialLine[serialLength++] = c;
    } else {
      serialLength = 0; // discard an overlong line safely
    }
  }
}

// ===================== SETUP =====================
void setup() {
  Serial.begin(9600); // shared serial link with NodeMCU on D0/D1
  SPI.begin();
  rfid.PCD_Init();
  Wire.begin();
  lcd.init();
  lcd.backlight();
  pinMode(BUZZER_PIN, OUTPUT);

  doorServo.attach(SERVO_PIN);
  doorServo.write(LOCKED_POSITION);

  lcdLine(0, "SMART DOOR LOCK");
  lcdLine(1, "Starting...");

  if (rtc.begin()) {
    rtcAvailable = true;
    if (rtc.lostPower()) rtc.adjust(DateTime(F(__DATE__), F(__TIME__)));
  } else {
    rtcAvailable = false;
    lcdLine(1, "RTC not detected");
    delay(1000);
  }

  delay(500);
  sendEvent("DEVICE_BOOT");
  reportState();
  showHomeScreen();
}

// ===================== MAIN LOOP =====================
void loop() {
  readESP();
  if (millis() - lastStateReport >= STATE_REPORT_MS) reportState();

  if (doorState == UNLOCKED) {
    if (millis() - stateStarted >= UNLOCK_DURATION) {
      lockDoor("AUTO", "");
    } else if (millis() - lastScreenUpdate >= 1000) {
      unsigned long secondsLeft = (UNLOCK_DURATION - (millis() - stateStarted) + 999) / 1000;
      char line[17];
      snprintf(line, sizeof(line), "Lock in %lu sec", secondsLeft);
      lcdLine(1, line);
      lastScreenUpdate = millis();
    }
  } else if (doorState == LOCKED_OUT) {
    unsigned long elapsed = millis() - stateStarted;
    if (elapsed >= LOCKOUT_MS) {
      failedAttempts = 0;
      doorState = DOOR_IDLE;
      sendEvent("LOCKOUT_END");
      reportState();
      showHomeScreen();
    } else if (millis() - lastScreenUpdate >= 500) {
      unsigned long secondsLeft = (LOCKOUT_MS - elapsed + 999) / 1000;
      char line[17];
      snprintf(line, sizeof(line), "Wait %lu seconds", secondsLeft);
      lcdLine(1, line);
      lastScreenUpdate = millis();
    }
  }

  if (doorState == DOOR_IDLE) {
    char key = keypad.getKey();
    if (key) handleKeypad(key);

    if (rfid.PICC_IsNewCardPresent() && rfid.PICC_ReadCardSerial()) {
      checkRFID();
    }

    if (millis() - lastScreenUpdate >= 1000) {
      showHomeScreen();
      lastScreenUpdate = millis();
    }
  } else if (doorState == UNLOCKED) {
    char key = keypad.getKey();
    if (key == 'A') lockDoor("KEYPAD", "");
    // Ignore RFID while the door is already unlocked.
  }
}
