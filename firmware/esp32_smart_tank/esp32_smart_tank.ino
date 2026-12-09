/*
 * 太陽能 AIoT 自動滴灌與遠端監控系統 - ESP32 實體感測韌體 (無假數據)
 *
 * 硬體接線：
 * - GPIO 34 : 電容式土壤濕度感測器 (AO)
 * - GPIO 35 : 水位感測器 (AO)
 * - GPIO 32 : 光敏電阻模組 (AO)
 * - GPIO 4  : DHT22 溫濕度感測器 (DATA)
 * - GPIO 26 : 5V 水泵繼電器 (IN)
 * - GPIO 21 / 22 : 0.96" SSD1306 OLED (SDA / SCL)
 * - GPIO 2  : ESP32 板載藍燈 (收到指令亮燈 3 秒確認)
 */

#include <WiFi.h>
#include <WiFiManager.h>
#include <HTTPClient.h>
#include <WiFiClientSecure.h>
#include <ArduinoJson.h>
#include <Wire.h>
#include <Adafruit_GFX.h>
#include <Adafruit_SSD1306.h>
#include <DHT.h>

// ==================== 1. 雲端 API 與模式設定 ====================
const char* TELEMETRY_URL = "https://plant-iot-api.bqcgnbp9m4.workers.dev/api/telemetry";

// false = 尚未接感測器（純主控連線 ＋ 手機按指令亮藍燈測試，不上報假數據）
// true  = 已接上感測器（開始讀取真實土壤/溫濕度/水位/光照）
#define HAS_SENSORS false

// ==================== 2. 腳位定義 ====================
#define PIN_STATUS_LED  2    // ESP32 板載藍燈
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

// ==================== 3. 校正與避險門檻 ====================
const int SOIL_DRY_ADC = 3100;          // 空氣中乾燥讀值 (依實測微調)
const int SOIL_WET_ADC = 1300;          // 水中濕潤讀值 (依實測微調)
const int WATER_LOW_ADC = 400;          // 低於此 ADC 判定為水箱缺水
const float SOIL_AUTO_THRESHOLD = 35.0; // 低於 35% 自動補水
const float TEMP_GUARD_C = 32.0;        // 高於 32°C 暫緩自動澆水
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
  int raw = analogRead(PIN_SOIL_ADC);
  return constrain(map(raw, SOIL_DRY_ADC, SOIL_WET_ADC, 0, 100), 0.0, 100.0);
}

String readLightLevel() {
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
  if (!display.begin(SSD1306_SWITCHCAPVCC, 0x3C)) {
    Serial.println("⚠️ 未偵測到 OLED 螢幕");
  }

  // 自動偵測已儲存的 Wi-Fi；若找不到則開啟熱點 "SmartTank-Setup" 供手機配網
  WiFiManager wm;
  wm.setConfigPortalTimeout(180);
  Serial.println("連線 WiFi 中（若無設定將開啟 SmartTank-Setup 熱點）...");
  if (!wm.autoConnect("SmartTank-Setup")) {
    Serial.println("⚠️ 配網逾時，重新啟動 ESP32...");
    delay(2000);
    ESP.restart();
  }

  Serial.println("\n✅ WiFi 已連線 IP: " + WiFi.localIP().toString());
  blinkLed(3, 80); // 開機連線快閃 3 下
}

void loop() {
  unsigned long now = millis();
  if (now - lastSyncTime < SYNC_INTERVAL_MS) return;
  lastSyncTime = now;

  StaticJsonDocument<256> doc;
  bool waterOk = true;

  if (!HAS_SENSORS) {
    // 尚未接感測器：不讀浮動雜訊也不傳假數據，僅回報 ESP32 在線並領取手機指令
    doc["no_sensors"] = true;
    Serial.println("[純主控測試] ESP32 已連線，等待手機指令...");
  } else {
    float soil = readSoilMoisture();
    int waterAdc = analogRead(PIN_WATER_ADC);
    waterOk = (waterAdc >= WATER_LOW_ADC);
    float temp = dht.readTemperature();
    float humi = dht.readHumidity();
    if (isnan(temp)) temp = 0.0;
    if (isnan(humi)) humi = 0.0;
    String lightLevel = readLightLevel();

    Serial.printf("[感測] 土壤:%.1f%% 水位ADC:%d(%s) 氣溫:%.1fC 濕度:%.1f%% 光照:%s\n",
                  soil, waterAdc, waterOk ? "正常" : "缺水", temp, humi, lightLevel.c_str());

    String sysStatus = "正常運作中";
    if (!waterOk) {
      sysStatus = "儲水箱缺水鎖死";
      digitalWrite(PIN_PUMP_RELAY, LOW);
    } else if (temp > TEMP_GUARD_C) {
      sysStatus = "高溫避險暫緩";
    } else if (soil < SOIL_AUTO_THRESHOLD) {
      sysStatus = "自動滴灌補水";
      runPumpAndLed3Seconds();
    }

    drawOled(soil, temp, waterOk, sysStatus);
    doc["soil_moisture"] = round(soil * 10) / 10.0;
    doc["temperature"] = round(temp * 10) / 10.0;
    doc["air_humidity"] = round(humi * 10) / 10.0;
    doc["light_level"] = lightLevel;
    doc["water_ok"] = waterOk;
    doc["system_status"] = sysStatus;
  }

  if (WiFi.status() == WL_CONNECTED) {
    WiFiClientSecure client;
    client.setInsecure();
    HTTPClient http;

    if (http.begin(client, TELEMETRY_URL)) {
      http.addHeader("Content-Type", "application/json");
      String payload;
      serializeJson(doc, payload);
      int code = http.POST(payload);

      if (code == 200) {
        StaticJsonDocument<256> resDoc;
        if (!deserializeJson(resDoc, http.getString())) {
          bool forcePump = resDoc["force_pump"] | false;
          bool testLed = resDoc["test_led"] | false;

          if (testLed) {
            Serial.println("💡 [亮燈測試] 收到儀表板亮燈指令！GPIO 2 恆亮 2.5 秒");
            digitalWrite(PIN_STATUS_LED, HIGH);
            delay(2500);
            digitalWrite(PIN_STATUS_LED, LOW);

            HTTPClient ackLed;
            if (ackLed.begin(client, TELEMETRY_URL)) {
              ackLed.addHeader("Content-Type", "application/json");
              doc["led_done"] = true;
              String ackPayload;
              serializeJson(doc, ackPayload);
              ackLed.POST(ackPayload);
              ackLed.end();
            }
            doc.remove("led_done");
          }

          if (forcePump && waterOk) {
            runPumpAndLed3Seconds(); // 💡 收到手機指令 -> GPIO 2 亮燈 3 秒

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
        Serial.printf("⚠️ 上報失敗 HTTP: %d\n", code);
      }
      http.end();
    }
  }
}
