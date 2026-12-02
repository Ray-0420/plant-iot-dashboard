/*
 * 太陽能 AIoT 自動滴灌與遠端監控系統 - ESP32 韌體
 * 功能：
 * 1. 讀取電容式土壤濕度、DHT22 溫濕度、水位感測器、光敏電阻
 * 2. 0.96 吋 SSD1306 OLED 即時顯示 4 款表情狀態機
 * 3. 雙重避險防護：水箱缺水強制鎖死馬達、>32°C 高溫暫緩自動澆水
 * 4. 每 3 秒透過 HTTPS 與 Cloudflare Worker 同步數據並領取 LINE/網頁的強制澆水指令
 *
 * 所需 Arduino 函式庫：
 * - ArduinoJson (v6/v7)
 * - DHT sensor library (by Adafruit)
 * - Adafruit SSD1306 & Adafruit GFX Library
 */

#include <WiFi.h>
#include <HTTPClient.h>
#include <WiFiClientSecure.h>
#include <ArduinoJson.h>
#include <Wire.h>
#include <Adafruit_GFX.h>
#include <Adafruit_SSD1306.h>
#include <DHT.h>

// ==================== 1. Wi-Fi 與 API 設定 ====================
const char* WIFI_SSID = "你的WiFi名稱";
const char* WIFI_PASS = "你的WiFi密碼";
const char* TELEMETRY_URL = "https://plant-iot-api.bqcgnbp9m4.workers.dev/api/telemetry";

// ==================== 2. 腳位定義 ====================
#define PIN_SOIL_ADC    34   // 電容式土壤濕度 (ADC1)
#define PIN_WATER_ADC   35   // 水位感測器 (ADC1)
#define PIN_LDR_ADC     32   // 光敏電阻 (ADC1)
#define PIN_DHT         4    // DHT22 溫濕度
#define PIN_PUMP_RELAY  26   // 水泵繼電器 (HIGH 啟動，若為低電位觸發請對調)

#define DHTTYPE DHT22
DHT dht(PIN_DHT, DHTTYPE);

// OLED 0.96" I2C (預設 SDA=21, SCL=22)
#define SCREEN_WIDTH 128
#define SCREEN_HEIGHT 64
Adafruit_SSD1306 display(SCREEN_WIDTH, SCREEN_HEIGHT, &Wire, -1);

// ==================== 3. 校正與避險門檻 ====================
const int SOIL_DRY_ADC = 3100;       // 空氣中乾燥讀值 (依實測微調)
const int SOIL_WET_ADC = 1300;       // 水中濕潤讀值 (依實測微調)
const int WATER_LOW_ADC = 400;       // 低於此值判定為水箱缺水
const float SOIL_AUTO_THRESHOLD = 35.0; // 低於 35% 自動補水
const float TEMP_GUARD_C = 32.0;        // 高於 32°C 暫緩自動澆水
const unsigned long PUMP_DURATION_MS = 3000; // 單次滴灌 3 秒
const unsigned long SYNC_INTERVAL_MS = 3000; // 每 3 秒同步一次雲端

unsigned long lastSyncTime = 0;

// ==================== 4. 輔助函式 ====================
float readSoilMoisture() {
  int raw = analogRead(PIN_SOIL_ADC);
  float pct = map(raw, SOIL_DRY_ADC, SOIL_WET_ADC, 0, 100);
  return constrain(pct, 0.0, 100.0);
}

String readLightLevel() {
  int raw = analogRead(PIN_LDR_ADC);
  if (raw > 2800) return "強烈日照";
  if (raw > 1200) return "正常日照";
  return "陰天微光";
}

void runPump3Seconds() {
  Serial.println("💧 啟動水泵滴灌 3 秒...");
  digitalWrite(PIN_PUMP_RELAY, HIGH);
  delay(PUMP_DURATION_MS);
  digitalWrite(PIN_PUMP_RELAY, LOW);
  Serial.println("✅ 滴灌完成");
}

void drawOled(float soil, float temp, float humi, bool waterOk, const String& statusText) {
  display.clearDisplay();
  display.setTextColor(SSD1306_WHITE);

  // 頂部資訊列
  display.setTextSize(1);
  display.setCursor(0, 0);
  display.print(WiFi.status() == WL_CONNECTED ? "WiFi:OK" : "WiFi:--");
  display.setCursor(68, 0);
  display.printf("%.1fC %.0f%%", temp, soil);
  display.drawLine(0, 10, 127, 10, SSD1306_WHITE);

  // 中央機器人表情
  display.setTextSize(2);
  display.setCursor(10, 20);
  if (!waterOk) {
    display.print("( X _ X )");
  } else if (temp > TEMP_GUARD_C) {
    display.print("( ;' 0 ')");
  } else if (soil < SOIL_AUTO_THRESHOLD) {
    display.print("( > _ < )");
  } else {
    display.print("( ^ v ^ )");
  }

  // 底部狀態描述
  display.setTextSize(1);
  display.setCursor(0, 50);
  display.print(statusText);
  display.display();
}

// ==================== 5. 主程式 ====================
void setup() {
  Serial.begin(115200);
  pinMode(PIN_PUMP_RELAY, OUTPUT);
  digitalWrite(PIN_PUMP_RELAY, LOW);

  dht.begin();
  Wire.begin(21, 22);
  if (!display.begin(SSD1306_SWITCHCAPVCC, 0x3C)) {
    Serial.println("⚠️ OLED 初始化失敗");
  }
  display.clearDisplay();
  display.setTextSize(1);
  display.setTextColor(SSD1306_WHITE);
  display.setCursor(10, 28);
  display.println("AIoT Connecting...");
  display.display();

  WiFi.begin(WIFI_SSID, WIFI_PASS);
  Serial.print("連線 WiFi 中");
  while (WiFi.status() != WL_CONNECTED) {
    delay(500);
    Serial.print(".");
  }
  Serial.println("\n✅ WiFi 已連線: " + WiFi.localIP().toString());
}

void loop() {
  unsigned long now = millis();
  if (now - lastSyncTime < SYNC_INTERVAL_MS) return;
  lastSyncTime = now;

  // 1. 讀取感測器
  float soil = readSoilMoisture();
  int waterAdc = analogRead(PIN_WATER_ADC);
  bool waterOk = (waterAdc >= WATER_LOW_ADC);
  float temp = dht.readTemperature();
  float humi = dht.readHumidity();
  if (isnan(temp)) temp = 26.5;
  if (isnan(humi)) humi = 60.0;
  String lightLevel = readLightLevel();

  // 2. 判定狀態與自動避險
  String sysStatus = "正常運作中";
  if (!waterOk) {
    sysStatus = "儲水箱缺水鎖死";
    digitalWrite(PIN_PUMP_RELAY, LOW);
  } else if (temp > TEMP_GUARD_C) {
    sysStatus = "高溫避險暫緩";
  } else if (soil < SOIL_AUTO_THRESHOLD) {
    sysStatus = "自動滴灌補水";
    runPump3Seconds();
  }

  drawOled(soil, temp, humi, waterOk, sysStatus);

  // 3. 上報至 Cloudflare Worker 並領取遠端 force_pump 指令
  if (WiFi.status() == WL_CONNECTED) {
    WiFiClientSecure client;
    client.setInsecure(); // 跳過根憑證驗證以節省 ESP32 記憶體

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

      int httpCode = http.POST(payload);
      if (httpCode == 200) {
        String resp = http.getString();
        StaticJsonDocument<256> resDoc;
        if (!deserializeJson(resDoc, resp)) {
          bool forcePump = resDoc["force_pump"] | false;
          if (forcePump && waterOk) {
            runPump3Seconds();
            // 回報執行完成以清除 force_pump 旗標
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
        Serial.printf("HTTP 錯誤碼: %d\n", httpCode);
      }
      http.end();
    }
  }
}
