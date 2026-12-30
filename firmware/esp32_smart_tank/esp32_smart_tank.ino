/*
 * 太陽能 AIoT 自動滴灌與遠端監控系統 - ESP32 韌體 (1.28" 圓形全彩螢幕 GC9A01A 版)
 *
 * 螢幕接線 (GC9A01 240x240 SPI):
 *   GND -> GND | VCC -> 3V3 | SCL -> GPIO 18 | SDA -> GPIO 23
 *   RES -> GPIO 4 | DC -> GPIO 16 | CS -> GPIO 5 | BLK -> 3V3
 *
 * 感測器接線 (對齊計畫書):
 *   土壤濕度 -> GPIO 34 | 水位 -> GPIO 35 | 光敏 -> GPIO 32
 *   DHT11 -> GPIO 27 | 水泵繼電器 -> GPIO 26 | 板載藍燈 -> GPIO 2
 */

#include <WiFi.h>
#include <WiFiManager.h>
#include <HTTPClient.h>
#include <WiFiClientSecure.h>
#include <ArduinoJson.h>
#include <SPI.h>
#include <Wire.h>
#include <Adafruit_GFX.h>
#include <Adafruit_GC9A01A.h>
#include <Adafruit_AHTX0.h>
#include "zh_glyphs.h"

// ==================== 1. 雲端 API 與模式設定 ====================
const char* TELEMETRY_URL = "https://plant-iot-api.bqcgnbp9m4.workers.dev/api/telemetry";

// false = 尚未接環境感測器（純主控連線 ＋ 圓形螢幕 ＋ 亮燈測試，不上報假數據）
// true  = 已接上所有感測器（讀取真實土壤/DHT11/水位/光照）
#define HAS_SENSORS true

// true  = 無實體水位感測器，改由雲端「軟體估算剩餘水量」並同步鎖定保護
// false = 使用 GPIO 35 實體水位感測器
#define USE_VIRTUAL_WATER_LEVEL true

// ==================== 2. 腳位定義 ====================
#define PIN_STATUS_LED  2    // ESP32 板載藍燈
#define PIN_SOIL_ADC    34   // 電容式土壤濕度
#define PIN_WATER_ADC   35   // 水位感測器
#define PIN_LDR_ADC     32   // 光敏電阻
#define PIN_DHT         27   // DHT11 溫濕度 (對齊計畫書)
#define PIN_PUMP_RELAY  26   // 水泵繼電器

// 1.28" 圓形全彩螢幕 GC9A01 SPI 腳位
#define TFT_CS   5
#define TFT_DC   16
#define TFT_RST  4
// 使用硬體 VSPI (SCL=18, SDA=23)
Adafruit_GC9A01A tft(TFT_CS, TFT_DC, TFT_RST);

Adafruit_AHTX0 aht;
bool ahtReady = false;

// ==================== 3. 校正與避險門檻 ====================
const int SOIL_DRY_ADC = 3200;          // 空氣極乾讀值 (對齊計畫書)
const int SOIL_WET_ADC = 1400;          // 純水極濕讀值 (對齊計畫書)
const int WATER_LOW_ADC = 400;
float soilAutoThreshold = 35.0;          // 可由網頁設定動態更新
const float TEMP_GUARD_C = 32.0;
unsigned long pumpDurationMs = 3000;     // 可由網頁設定動態更新 (3s / 5s / 10s)
const unsigned long SYNC_INTERVAL_MS = 1000; // 每 1 秒回報一次感測器數值

unsigned long lastSyncTime = 0;
unsigned long lastAutoWaterTime = 0;
const unsigned long AUTO_WATER_COOLDOWN_MS = 30000; // 自動澆水後至少冷卻 30 秒
bool isFirstBootSync = true;
bool lastForceWaterOk = false;
bool lastVirtualWaterOk = true;
bool autoWaterTriggeredThisLoop = false;
bool isSleepMode = false;
int lastSimSoil = -1;
String lastFaceDrawn = "";
String lastLabelDrawn = "";
uint16_t lastColorDrawn = 0;

void drawZhCentered(const String& utf8Str, int y, uint16_t color, int spacing = 2) {
  // 計算字數 (支援 3-byte UTF-8 中文)
  int count = 0;
  int len = utf8Str.length();
  for (int i = 0; i < len; ) {
    uint8_t c = (uint8_t)utf8Str[i];
    if ((c & 0xF0) == 0xE0) i += 3;
    else if ((c & 0xE0) == 0xC0) i += 2;
    else i += 1;
    count++;
  }
  int totalW = count * ZH_GLYPH_SIZE + max(0, count - 1) * spacing;
  int x = (240 - totalW) / 2;

  for (int i = 0; i < len; ) {
    uint8_t c = (uint8_t)utf8Str[i];
    int step = ((c & 0xF0) == 0xE0) ? 3 : (((c & 0xE0) == 0xC0) ? 2 : 1);
    String ch = utf8Str.substring(i, i + step);
    i += step;

    for (int g = 0; g < ZH_GLYPH_COUNT; g++) {
      const char* glyphUtf8 = (const char*)pgm_read_ptr(&ZH_GLYPHS[g].utf8);
      if (ch == glyphUtf8) {
        tft.drawBitmap(x, y, ZH_GLYPHS[g].bitmap, ZH_GLYPH_SIZE, ZH_GLYPH_SIZE, color);
        break;
      }
    }
    x += ZH_GLYPH_SIZE + spacing;
  }
}

void blinkLed(int times, int ms) {
  for (int i = 0; i < times; i++) {
    digitalWrite(PIN_STATUS_LED, HIGH);
    delay(ms);
    digitalWrite(PIN_STATUS_LED, LOW);
    delay(ms);
  }
}

void drawRoundScreen(const String& face, const String& label, uint16_t ringColor, const String& infoLine) {
  if (face == lastFaceDrawn && label == lastLabelDrawn && ringColor == lastColorDrawn) return;
  lastFaceDrawn = face;
  lastLabelDrawn = label;
  lastColorDrawn = ringColor;

  tft.fillScreen(GC9A01A_BLACK);

  // 外圈狀態光環
  tft.drawCircle(120, 120, 114, ringColor);
  tft.drawCircle(120, 120, 112, ringColor);

  // 頂部中文標題
  drawZhCentered("智慧水箱", 34, GC9A01A_LIGHTGREY, 4);

  // 中央機器人表情
  tft.setTextSize(3);
  tft.setTextColor(ringColor);
  tft.setCursor(26, 98);
  tft.print(face);

  // 下方中文狀態文字
  drawZhCentered(label, 148, GC9A01A_WHITE, 3);

  // 底部數值/連線資訊
  tft.setTextSize(1);
  tft.setTextColor(GC9A01A_CYAN);
  int infoX = max(30, 120 - (int)infoLine.length() * 3);
  tft.setCursor(infoX, 188);
  tft.print(infoLine);
}

void runPumpAndLed3Seconds() {
  int sec = max(1, (int)(pumpDurationMs / 1000));
  Serial.printf("💡 [確認] 啟動澆水！GPIO 2 亮燈 ＋ 水泵啟動 %d 秒\n", sec);
  drawRoundScreen("( ^ o ^ )", "澆水中", GC9A01A_CYAN, "Pump Active " + String(sec) + "s");
  digitalWrite(PIN_STATUS_LED, HIGH);
  digitalWrite(PIN_PUMP_RELAY, HIGH);
  delay(pumpDurationMs);
  digitalWrite(PIN_PUMP_RELAY, LOW);
  digitalWrite(PIN_STATUS_LED, LOW);
  lastFaceDrawn = ""; // 強制下次重繪恢復表情
  Serial.println("✅ 執行完成，已熄燈");
}

float readSoilMoisture() {
  int raw = analogRead(PIN_SOIL_ADC);
  return constrain(map(raw, SOIL_DRY_ADC, SOIL_WET_ADC, 0, 100), 0.0, 100.0);
}

String readLightLevel() {
  int raw = analogRead(PIN_LDR_ADC);
  return String(raw);
}

void setup() {
  Serial.begin(115200);
  pinMode(PIN_STATUS_LED, OUTPUT);
  pinMode(PIN_PUMP_RELAY, OUTPUT);
  pinMode(17, OUTPUT);
  digitalWrite(17, HIGH); // 讓 D17 固定輸出 3.3V 供螢幕 BLK 背光使用
  digitalWrite(PIN_STATUS_LED, LOW);
  digitalWrite(PIN_PUMP_RELAY, LOW);

  Wire.begin(21, 22);
  ahtReady = aht.begin();
  Serial.println(ahtReady ? "✅ AHT2X 溫濕度初始化成功" : "⚠️ 未偵測到 AHT2X");

  // 初始化 1.28" 圓形全彩螢幕 (硬體 SPI 2MHz 超穩模式)
  SPI.begin(18, -1, 23, TFT_CS);
  tft.begin(2000000);
  tft.setRotation(3); // 旋轉 270 度 (逆時針 90 度)
  drawRoundScreen("( - _ - )", "連線中", GC9A01A_YELLOW, "WiFi Setup...");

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
  drawRoundScreen("( ^ v ^ )", "已上線", GC9A01A_GREEN, WiFi.localIP().toString());
}

void loop() {
  unsigned long now = millis();
  if (now - lastSyncTime < SYNC_INTERVAL_MS) return;
  lastSyncTime = now;

  StaticJsonDocument<256> doc;
  bool waterOk = true;

  if (!HAS_SENSORS) {
    doc["no_sensors"] = true;
    Serial.println("[純主控測試] ESP32 已連線，等待手機指令...");
    drawRoundScreen("( ^ v ^ )", "狀態良好", GC9A01A_GREEN, "WiFi Connected");
  } else {
    int soilRaw = analogRead(PIN_SOIL_ADC);
    bool soilFault = (soilRaw < 200 || soilRaw > 4000);
    float soil = soilFault ? 0.0 : constrain(map(soilRaw, SOIL_DRY_ADC, SOIL_WET_ADC, 0, 100), 0.0, 100.0);

    // 工程模式模擬土壤濕度覆寫 (sim_soil: 0~100)
    if (lastSimSoil >= 0) {
      soil = lastSimSoil;
      soilFault = false;
    }

    int waterAdc = analogRead(PIN_WATER_ADC);
    bool rawWaterOk = USE_VIRTUAL_WATER_LEVEL ? lastVirtualWaterOk : (waterAdc >= WATER_LOW_ADC);
    waterOk = rawWaterOk || lastForceWaterOk;
    float temp = 0.0;
    float humi = 0.0;
    if (ahtReady || aht.begin()) {
      ahtReady = true;
      sensors_event_t humidityEvent, tempEvent;
      aht.getEvent(&humidityEvent, &tempEvent);
      temp = tempEvent.temperature;
      humi = humidityEvent.relative_humidity;
    }
    String lightLevel = readLightLevel();

    Serial.printf("[感測] 土壤RAW:%d(%.1f%%%s) 水位:%s(%s) 氣溫:%.1fC 濕度:%.1f%% 光照:%s\n",
                  soilRaw, soil, soilFault ? ",異常" : "",
                  USE_VIRTUAL_WATER_LEVEL ? "軟體估算" : String(waterAdc).c_str(),
                  waterOk ? "正常" : "缺水", temp, humi, lightLevel.c_str());

    String sysStatus = "正常運作中";
    String infoStr = soilFault
      ? ("Soil:ERR Temp:" + String(temp, 1) + "C")
      : ("Soil:" + String((int)soil) + "% Temp:" + String(temp, 1) + "C");
    autoWaterTriggeredThisLoop = false;

    if (isSleepMode) {
      sysStatus = "休眠待機中";
      digitalWrite(PIN_PUMP_RELAY, LOW);
      digitalWrite(PIN_STATUS_LED, LOW);
    } else if (!waterOk) {
      sysStatus = "儲水箱缺水鎖死";
      digitalWrite(PIN_PUMP_RELAY, LOW);
      drawRoundScreen("( X _ X )", "缺水警報", GC9A01A_RED, infoStr);
    } else if (soilFault) {
      sysStatus = "土壤感測異常";
      digitalWrite(PIN_PUMP_RELAY, LOW);
      drawRoundScreen("( ? _ ? )", "感測異常", GC9A01A_ORANGE, infoStr);
    } else if (temp > TEMP_GUARD_C) {
      sysStatus = "高溫避險暫緩";
      drawRoundScreen("( ;' 0 ')", "環境偏熱", GC9A01A_ORANGE, infoStr);
    } else if (soil < soilAutoThreshold && (now - lastAutoWaterTime > AUTO_WATER_COOLDOWN_MS)) {
      sysStatus = "自動滴灌補水";
      drawRoundScreen("( > _ < )", "土壤偏乾", GC9A01A_BLUE, infoStr);
      runPumpAndLed3Seconds();
      lastAutoWaterTime = millis();
      autoWaterTriggeredThisLoop = true;
    } else {
      drawRoundScreen("( ^ v ^ )", "狀態良好", GC9A01A_GREEN, infoStr);
    }

    if (soilFault) doc["soil_moisture"] = nullptr;
    else doc["soil_moisture"] = round(soil * 10) / 10.0;
    doc["temperature"] = round(temp * 10) / 10.0;
    doc["air_humidity"] = round(humi * 10) / 10.0;
    doc["light_level"] = lightLevel;
    doc["water_ok"] = waterOk;
    if (USE_VIRTUAL_WATER_LEVEL) doc["water_mode"] = "virtual";
    if (autoWaterTriggeredThisLoop) {
      doc["pump_done"] = true;
      doc["pump_used_sec"] = max(1, (int)(pumpDurationMs / 1000UL));
    }
    doc["system_status"] = sysStatus;
  }

  if (WiFi.status() == WL_CONNECTED) {
    WiFiClientSecure client;
    client.setInsecure();
    HTTPClient http;

    if (http.begin(client, TELEMETRY_URL)) {
      http.addHeader("Content-Type", "application/json");
      if (isFirstBootSync) {
        doc["boot"] = true;
        isFirstBootSync = false;
      }
      String payload;
      serializeJson(doc, payload);
      int code = http.POST(payload);

      if (code == 200) {
        StaticJsonDocument<256> resDoc;
        if (!deserializeJson(resDoc, http.getString())) {
          bool forcePump = resDoc["force_pump"] | false;
          bool testLed = resDoc["test_led"] | false;
          bool forceWaterOk = resDoc["force_water_ok"] | false;
          int simSoil = resDoc["sim_soil"] | -1;
          int srvDuration = resDoc["pump_duration"] | 0;
          int srvThreshold = resDoc["auto_threshold"] | 0;
          if (srvDuration >= 1 && srvDuration <= 30) {
            pumpDurationMs = (unsigned long)srvDuration * 1000UL;
          }
          if (srvThreshold >= 10 && srvThreshold <= 80) {
            soilAutoThreshold = (float)srvThreshold;
          }
          const char* screenMode = resDoc["screen_mode"] | "auto";
          if (forceWaterOk != lastForceWaterOk || simSoil != lastSimSoil) {
            lastForceWaterOk = forceWaterOk;
            lastSimSoil = simSoil;
            lastFaceDrawn = ""; // 立即觸發圓形螢幕重繪
          }
          if (USE_VIRTUAL_WATER_LEVEL && resDoc.containsKey("water_ok")) {
            lastVirtualWaterOk = resDoc["water_ok"] | true;
          }
          bool nextSleepMode = resDoc["sleep_mode"] | false;
          if (nextSleepMode != isSleepMode) {
            isSleepMode = nextSleepMode;
            if (isSleepMode) {
              Serial.println("🌙 [休眠模式] 關閉螢幕背光與馬達，進入待機...");
              digitalWrite(PIN_PUMP_RELAY, LOW);
              digitalWrite(PIN_STATUS_LED, LOW);
              digitalWrite(17, LOW); // 關閉 D17 背光電源
              tft.fillScreen(GC9A01A_BLACK);
            } else {
              Serial.println("☀️ [喚醒] 重新開啟螢幕背光並恢復運作");
              digitalWrite(17, HIGH);
              lastFaceDrawn = "";
              lastLabelDrawn = "";
            }
          }
          if (forceWaterOk) waterOk = true;
          else if (USE_VIRTUAL_WATER_LEVEL) waterOk = lastVirtualWaterOk;

          // 休眠模式下忽略自動澆水、螢幕表情測試與手動馬達指令
          if (isSleepMode) {
            http.end();
            return;
          }

          // 工程模式模擬乾燥：即時觸發自動澆水 (依網頁設定之秒數)
          if (simSoil >= 0 && simSoil < soilAutoThreshold && waterOk && (millis() - lastAutoWaterTime > AUTO_WATER_COOLDOWN_MS)) {
            Serial.printf("🧪 [模擬自動澆水] 模擬土壤 %d%% < %.0f%% -> 立即啟動 %lu 秒!\n", simSoil, soilAutoThreshold, pumpDurationMs / 1000UL);
            drawRoundScreen("( > _ < )", "土壤偏乾", GC9A01A_BLUE, "Sim Soil:" + String(simSoil) + "%");
            runPumpAndLed3Seconds();
            lastAutoWaterTime = millis();

            HTTPClient ackSim;
            if (ackSim.begin(client, TELEMETRY_URL)) {
              ackSim.addHeader("Content-Type", "application/json");
              doc["pump_done"] = true;
              doc["pump_used_sec"] = max(1, (int)(pumpDurationMs / 1000UL));
              String ackPayload;
              serializeJson(doc, ackPayload);
              ackSim.POST(ackPayload);
              ackSim.end();
              doc.remove("pump_done");
              doc.remove("pump_used_sec");
            }
          }

          if (strcmp(screenMode, "happy") == 0) {
            drawRoundScreen("( ^ v ^ )", "狀態良好", GC9A01A_GREEN, "Dev Test Mode");
          } else if (strcmp(screenMode, "thirsty") == 0) {
            drawRoundScreen("( > _ < )", "土壤偏乾", GC9A01A_BLUE, "Dev Test Mode");
          } else if (strcmp(screenMode, "hot") == 0) {
            drawRoundScreen("( ;' 0 ')", "環境偏熱", GC9A01A_ORANGE, "Dev Test Mode");
          } else if (strcmp(screenMode, "nowater") == 0) {
            drawRoundScreen("( X _ X )", "缺水警報", GC9A01A_RED, "Dev Test Mode");
          }

          if (testLed) {
            Serial.println("💡 [亮燈測試] 收到儀表板亮燈指令！GPIO 2 恆亮 2.5 秒");
            drawRoundScreen("( * v * )", "亮燈測試", GC9A01A_YELLOW, "Signal Received!");
            digitalWrite(PIN_STATUS_LED, HIGH);
            delay(2500);
            digitalWrite(PIN_STATUS_LED, LOW);
            lastFaceDrawn = "";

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

          if (forcePump) {
            runPumpAndLed3Seconds();

            HTTPClient ackHttp;
            if (ackHttp.begin(client, TELEMETRY_URL)) {
              ackHttp.addHeader("Content-Type", "application/json");
              doc["pump_done"] = true;
              doc["pump_used_sec"] = max(1, (int)(pumpDurationMs / 1000UL));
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
