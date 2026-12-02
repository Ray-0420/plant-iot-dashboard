/*
 * 太陽能 AIoT 自動滴灌與遠端監控系統 - ESP32 韌體 (含板載 LED 連線/指令確認)
 *
 * 測試說明：
 * - BENCH_TEST_MODE = true：裸板測試用（未接感測器時固定回報正常水量，避免空接腳位誤判缺水鎖死）
 * - 收到 LINE / 網頁「強制澆水」指令時：ESP32 板載藍燈 (GPIO 2) 與水泵同步亮起 3 秒，並回報完成！
 */

#include <WiFi.h>
#include <HTTPClient.h>
#include <WiFiClientSecure.h>
#include <ArduinoJson.h>
#include <Wire.h>
#include <Adafruit_GFX.h>
#include <Adafruit_SSD1306.h>
#include <DHT.h>

// ==================== 1. Wi-Fi 與測試模式設定 ====================
const char* WIFI_SSID = "你的WiFi名稱";
const char* WIFI_PASS = "你的WiFi密碼";
const char* TELEMETRY_URL = "https://plant-iot-api.bqcgnbp9m4.workers.dev/api/telemetry";

// ⚠️ 裸板測試 LED 時保持 true；實際接上所有感測器後請改為 false
#define BENCH_TEST_MODE true

// ==================== 2. 腳位定義 ====================
#define PIN_STATUS_LED  2    // ESP32 板載藍燈 (收到指令亮燈確認)
#define PIN_SOIL_ADC    34   // 電容式土壤濕度
#define PIN_WATER_ADC   35   // 水位感測器
#define PIN_LDR_ADC     32   // 光敏電阻
#define PIN_DHT         4    // DHT22 溫濕度
#define PIN_PUMP_RELAY  26   // 水泵繼電器

#define DHTTYPE DHT22
DHT dht(PIN_DHT, DHTTYPE);

#define SCREEN_WIDTH 128
#define SCREEN_HEIGHT 64
Adafruit_SSD1306 display(SCREEN_WIDTH, SCREEN_HEIGHT, &Wire, -1);

// ==================== 3. 參數設定 ====================
const int SOIL_DRY_ADC = 3100;
const int SOIL_WET_ADC = 1300;
const int WATER_LOW_ADC = 400;
const float SOIL_AUTO_THRESHOLD = 35.0;
const float TEMP_GUARD_C = 32.0;
const unsigned long PUMP_DURATION_MS = 3000;
const unsigned long SYNC_INTERVAL_MS = 3000;

unsigned long lastSyncTime = 0;

void blinkLed(int times, int ms) {
  for (int i = 0; i < times; i++) {
    digitalWrite(PIN_STATUS_LED, HIGH);
    delay(ms);
    digitalWrite(PIN_STATUS_LED, LOW);
    delay(ms);
  }
}

void runPumpAndLed3Seconds() {
  Serial.println("💡 [確認] 收到指令！GPIO 2 亮燈 ＋ 水泵啟動 3 秒");
  digitalWrite(PIN_STATUS_LED, HIGH);
  digitalWrite(PIN_PUMP_RELAY, HIGH);
  delay(PUMP_DURATION_MS);
  digitalWrite(PIN_PUMP_RELAY, LOW);
  digitalWrite(PIN_STATUS_LED, LOW);
  Serial.println("✅ 執行完成，已熄燈");
}

float readSoilMoisture() {
  if (BENCH_TEST_MODE) return 52.0;
  int raw = analogRead(PIN_SOIL_ADC);
  return constrain(map(raw, SOIL_DRY_ADC, SOIL_WET_ADC, 0, 100), 0.0, 100.0);
}

String readLightLevel() {
  if (BENCH_TEST_MODE) return "正常日照";
  int raw = analogRead(PIN_LDR_ADC);
  if (raw > 2800) return "強烈日照";
  if (raw > 1200) return "正常日照";
  return "陰天微光";
}

void drawOled(float soil, float temp, bool waterOk, const String& statusText) {
  display.clearDisplay();
  display.setTextColor(SSD1306_WHITE);
  display.setTextSize(1);
  display.setCursor(0, 0);
  display.printf("WiFi:%s %.1fC %.0f%%", WiFi.status() == WL_CONNECTED ? "OK" : "--", temp, soil);
  display.drawLine(0, 10, 127, 10, SSD1306_WHITE);

  display.setTextSize(2);
  display.setCursor(10, 22);
  if (!waterOk) display.print("( X _ X )");
  else if (temp > TEMP_GUARD_C) display.print("( ;' 0 ')");
  else if (soil < SOIL_AUTO_THRESHOLD) display.print("( > _ < )");
  else display.print("( ^ v ^ )");

  display.setTextSize(1);
  display.setCursor(0, 52);
  display.print(statusText);
  display.display();
}

void setup() {
  Serial.begin(115200);
  pinMode(PIN_STATUS_LED, OUTPUT);
  pinMode(PIN_PUMP_RELAY, OUTPUT);
  digitalWrite(PIN_STATUS_LED, LOW);
  digitalWrite(PIN_PUMP_RELAY, LOW);

  dht.begin();
  Wire.begin(21, 22);
  display.begin(SSD1306_SWITCHCAPVCC, 0x3C);

  WiFi.begin(WIFI_SSID, WIFI_PASS);
  Serial.print("連線 WiFi 中");
  while (WiFi.status() != WL_CONNECTED) {
    delay(400);
    Serial.print(".");
  }
  Serial.println("\n✅ WiFi 已連線: " + WiFi.localIP().toString());
  blinkLed(3, 150); // 連線成功快閃 3 下確認
}

void loop() {
  unsigned long now = millis();
  if (now - lastSyncTime < SYNC_INTERVAL_MS) return;
  lastSyncTime = now;

  float soil = readSoilMoisture();
  bool waterOk = BENCH_TEST_MODE ? true : (analogRead(PIN_WATER_ADC) >= WATER_LOW_ADC);
  float temp = BENCH_TEST_MODE ? 26.5 : dht.readTemperature();
  float humi = BENCH_TEST_MODE ? 60.0 : dht.readHumidity();
  if (isnan(temp)) temp = 26.5;
  if (isnan(humi)) humi = 60.0;
  String lightLevel = readLightLevel();

  String sysStatus = "正常運作中";
  if (!waterOk) {
    sysStatus = "儲水箱缺水鎖死";
    digitalWrite(PIN_PUMP_RELAY, LOW);
  } else if (temp > TEMP_GUARD_C) {
    sysStatus = "高溫避險暫緩";
  } else if (!BENCH_TEST_MODE && soil < SOIL_AUTO_THRESHOLD) {
    sysStatus = "自動滴灌補水";
    runPumpAndLed3Seconds();
  }

  drawOled(soil, temp, waterOk, sysStatus);

  if (WiFi.status() == WL_CONNECTED) {
    WiFiClientSecure client;
    client.setInsecure();
    HTTPClient http;

    if (http.begin(client, TELEMETRY_URL)) {
      http.addHeader("Content-Type", "application/json");
      StaticJsonDocument<256> doc;
      doc["soil_moisture"] = round(soil * 10) / 10.0;
      doc["temperature"] = round(temp * 10) / 10.0;
      doc["air_humidity"] = round(humi * 10) / 10.0;
      doc["light_level"] = lightLevel;
      doc["water_ok"] = waterOk;
      doc["system_status"] = sysStatus;

      String payload;
      serializeJson(doc, payload);
      int code = http.POST(payload);

      if (code == 200) {
        StaticJsonDocument<256> resDoc;
        if (!deserializeJson(resDoc, http.getString())) {
          bool forcePump = resDoc["force_pump"] | false;
          if (forcePump && waterOk) {
            runPumpAndLed3Seconds(); // 💡 收到指令 -> GPIO 2 亮燈 3 秒

            // 回報執行完畢，清除 force_pump 旗標
            HTTPClient ackHttp;
            if (ackHttp.begin(client, TELEMETRY_URL)) {
              ackHttp.addHeader("Content-Type", "application/json");
              doc["pump_done"] = true;
              String ackPayload;
              serializeJson(doc, ackPayload);
              ackHttp.POST(ackPayload);
              ackHttp.end();
            }
          }
        }
      } else {
        Serial.printf("HTTP 錯誤: %d\n", code);
      }
      http.end();
    }
  }
}
