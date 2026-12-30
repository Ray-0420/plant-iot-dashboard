/**
 * 太陽能 AIoT 智慧水箱 - Cloudflare Worker (D1 + LINE Messaging API + LIFF)
 *
 * 環境變數 (Cloudflare Worker Settings -> Variables and Secrets):
 * - DB: D1 Database Binding
 * - LINE_CHANNEL_ACCESS_TOKEN: LINE Messaging API Token (Secret)
 * - LINE_USER_ID: 接收主動推播的 User ID (選填，若未填會在您傳訊息給機器人時自動記錄於 D1)
 * - GEMINI_API_KEY: Google Gemini API Key (選填，留空使用內建農藝規則庫)
 */

const LIFF_URL = "https://liff.line.me/2012912092-a6yVWw6O?v=5";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS_HEADERS },
  });
}

function getTaiwanTimeStr() {
  return new Date().toLocaleString("zh-TW", {
    timeZone: "Asia/Taipei",
    hour12: false,
  });
}

function getTaiwanDateStr() {
  return new Date().toLocaleDateString("zh-TW", {
    timeZone: "Asia/Taipei",
  });
}

// 光照 ADC (0~4095) 轉百分比 (0~100%)
function lightToPercent(lightRaw) {
  if (lightRaw === null || lightRaw === undefined) return null;
  const s = String(lightRaw).trim();
  if (!s || s === "等待硬體連線" || s === "純主控測試") return null;
  const n = Number(s);
  if (Number.isNaN(n)) return null;
  return Math.round(Math.min(100, Math.max(0, (n / 4095) * 100)));
}

function lightLabelFromPercent(pct) {
  if (pct === null || pct === undefined) return "--";
  if (pct >= 75) return "強烈";
  if (pct >= 45) return "充足";
  if (pct >= 20) return "適中";
  return "微弱";
}

// 計算五大數據洞察 (健康評分、乾燥預測、水箱續航、日照累積、多感測器聯動、閉環驗證)
function computeInsights(row, historyRows = []) {
  const capMl = Math.max(1, Number(row.tank_capacity_ml) || 500);
  const remMl = Math.max(0, Math.min(capMl, Number(row.tank_remaining_ml ?? capMl)));
  const lowMl = Math.max(0, Number(row.water_low_threshold_ml) || 50);
  const usableMl = Math.max(0, remMl - lowMl);
  const flowMlPerSec = Math.max(0.1, Number(row.pump_flow_ml_per_sec) || 10);
  const pumpDuration = Math.max(1, Number(row.pump_duration) || 3);
  const usedPerWaterMl = Math.round(pumpDuration * flowMlPerSec);
  const autoThreshold = Number(row.auto_threshold) || 35;

  const soil = row.soil_moisture !== null && row.soil_moisture !== undefined ? Number(row.soil_moisture) : null;
  const temp = row.temperature !== null && row.temperature !== undefined ? Number(row.temperature) : null;
  const humi = row.air_humidity !== null && row.air_humidity !== undefined ? Number(row.air_humidity) : null;
  const lightPct = lightToPercent(row.light_level);

  // 1. 植物健康評分 (0~100)
  let healthScore = null;
  let healthGrade = "尚無數據";
  if (soil !== null || temp !== null || humi !== null || lightPct !== null) {
    let score = 0;
    let weight = 0;
    if (soil !== null) {
      weight += 40;
      if (soil >= autoThreshold + 5 && soil <= 75) score += 40;
      else if (soil >= autoThreshold && soil <= 85) score += 30;
      else if (soil >= 15 && soil <= 90) score += 18;
      else score += 6;
    }
    if (temp !== null) {
      weight += 25;
      if (temp >= 18 && temp <= 28) score += 25;
      else if (temp >= 14 && temp <= 32) score += 18;
      else score += 8;
    }
    if (humi !== null) {
      weight += 15;
      if (humi >= 45 && humi <= 75) score += 15;
      else if (humi >= 30 && humi <= 85) score += 10;
      else score += 5;
    }
    if (lightPct !== null) {
      weight += 20;
      if (lightPct >= 25 && lightPct <= 85) score += 20;
      else if (lightPct >= 10) score += 13;
      else score += 7;
    }
    healthScore = weight > 0 ? Math.round((score / weight) * 100) : null;
    if (healthScore >= 85) healthGrade = "優良";
    else if (healthScore >= 70) healthGrade = "良好";
    else if (healthScore >= 50) healthGrade = "需留意";
    else healthGrade = "偏弱";
  }

  // 2. 乾燥時間預測與水箱續航
  let hoursUntilDry = null;
  let dryPredictionText = "資料累積中";
  let tankDaysLeft = null;
  let tankDaysText = `約 ${Math.floor(usableMl / Math.max(1, usedPerWaterMl))} 次`;

  const validPoints = historyRows
    .map((h) => ({
      soil: h.soil_moisture !== null && h.soil_moisture !== undefined ? Number(h.soil_moisture) : null,
      ts: h.ts ? Number(h.ts) : null,
    }))
    .filter((p) => p.soil !== null && p.ts !== null && p.ts > 0);

  if (validPoints.length >= 2) {
    const first = validPoints[0];
    const last = validPoints[validPoints.length - 1];
    const elapsedHours = (last.ts - first.ts) / 3600;
    if (elapsedHours >= 0.05) {
      const slopePerHour = (last.soil - first.soil) / elapsedHours; // %/hour
      if (slopePerHour < -0.15 && soil !== null) {
        if (soil <= autoThreshold) {
          hoursUntilDry = 0;
          dryPredictionText = "已達補水門檻";
        } else {
          hoursUntilDry = Math.round(((soil - autoThreshold) / Math.abs(slopePerHour)) * 10) / 10;
          dryPredictionText = hoursUntilDry < 1
            ? `約 ${Math.max(1, Math.round(hoursUntilDry * 60))} 分後`
            : `約 ${hoursUntilDry.toFixed(1)} 小時後`;
        }
        // 假設每次澆水回補約 20% 土壤濕度
        const dailyDropPct = Math.abs(slopePerHour) * 24;
        const dailyWaterings = Math.max(0.2, dailyDropPct / 20);
        const dailyMl = dailyWaterings * usedPerWaterMl;
        tankDaysLeft = Math.round((usableMl / Math.max(1, dailyMl)) * 10) / 10;
        tankDaysText = `約 ${tankDaysLeft.toFixed(1)} 天`;
      } else {
        dryPredictionText = "濕度穩定";
      }
    }
  }

  // 3. 累積今日日照時數
  const todayStr = getTaiwanDateStr();
  let effectiveLightHours = 0;
  const todayLightPoints = historyRows
    .filter((h) => h.created_at && String(h.created_at).startsWith(todayStr) && h.ts)
    .map((h) => ({ pct: lightToPercent(h.light_level), ts: Number(h.ts) }))
    .filter((p) => p.pct !== null && p.ts > 0);

  if (todayLightPoints.length >= 2) {
    for (let i = 1; i < todayLightPoints.length; i++) {
      const dtHours = Math.min(0.5, Math.max(0, (todayLightPoints[i].ts - todayLightPoints[i - 1].ts) / 3600));
      if (todayLightPoints[i].pct >= 30) {
        effectiveLightHours += dtHours;
      }
    }
  }
  effectiveLightHours = Math.round(effectiveLightHours * 10) / 10;
  let lightSuitability = "累積中";
  if (effectiveLightHours >= 4) lightSuitability = "喜陽植物";
  else if (effectiveLightHours >= 1.5) lightSuitability = "半日照";
  else if (todayLightPoints.length >= 2) lightSuitability = "耐陰植物";

  // 4. 多感測器聯動決策建議
  let advisory = "環境條件穩定，維持目前養護即可";
  let advisoryLevel = "normal"; // normal | warn
  if (row.sleep_mode) {
    advisory = "裝置目前處於休眠待機模式";
  } else if (!row.water_ok && !row.force_water_ok) {
    advisory = "估算水量不足，請儘快補水以恢復自動灌溉";
    advisoryLevel = "warn";
  } else if (temp !== null && temp > 32 && lightPct !== null && lightPct >= 60) {
    advisory = "高溫強光，建議移至陰涼處並延緩至傍晚給水";
    advisoryLevel = "warn";
  } else if (lightPct !== null && lightPct < 20 && soil !== null && soil > 65) {
    advisory = "光照偏弱且土壤偏濕，請注意通風排水避免爛根";
    advisoryLevel = "warn";
  } else if (temp !== null && temp > 30 && humi !== null && humi < 45) {
    advisory = "環境乾燥炎熱，水分蒸散快，請留意土壤變化";
    advisoryLevel = "warn";
  } else if (soil !== null && soil < autoThreshold && lightPct !== null && lightPct >= 70) {
    advisory = "土壤偏乾但光照強烈，建議傍晚降溫後補水";
    advisoryLevel = "warn";
  } else if (soil !== null && soil < autoThreshold) {
    advisory = "土壤偏乾，建議立即補水或等待自動滴灌";
    advisoryLevel = "warn";
  }

  // 5. 澆水效果閉環驗證
  const checkStatus = row.watering_check_status || "none";
  let checkText = "尚未執行澆水驗證";
  if (checkStatus === "pending") checkText = "澆水驗證中（2 分鐘後比對）";
  else if (checkStatus === "verified") checkText = "正常（澆水後濕度已上升）";
  else if (checkStatus === "anomaly") checkText = "異常（澆水後濕度未上升）";

  const summaryParts = [];
  if (healthScore !== null) summaryParts.push(`健康 ${healthScore} 分（${healthGrade}）`);
  if (lightPct !== null) summaryParts.push(`光照 ${lightPct}%（${lightLabelFromPercent(lightPct)}）`);
  summaryParts.push(`乾燥預測：${dryPredictionText}`);
  summaryParts.push(`水箱剩餘 ${Math.round(remMl)} ml（${tankDaysText}）`);

  return {
    health_score: healthScore,
    health_grade: healthGrade,
    light_percent: lightPct,
    light_label: lightLabelFromPercent(lightPct),
    hours_until_dry: hoursUntilDry,
    dry_prediction_text: dryPredictionText,
    tank_days_left: tankDaysLeft,
    tank_days_text: tankDaysText,
    effective_light_hours: effectiveLightHours,
    light_suitability: lightSuitability,
    advisory,
    advisory_level: advisoryLevel,
    watering_check_status: checkStatus,
    watering_check_text: checkText,
    watering_before_soil: row.last_watering_soil !== null && row.last_watering_soil !== undefined ? Number(row.last_watering_soil) : null,
    daily_summary: `🌿【植物每日健康報告】\n• ${summaryParts.join("\n• ")}\n• 建議：${advisory}`,
  };
}

// 確保資料表存在 (首次請求自動初始化)
async function ensureTables(db) {
  await db.batch([
    db.prepare(`
      CREATE TABLE IF NOT EXISTS status (
        id INTEGER PRIMARY KEY,
        soil_moisture REAL DEFAULT 50,
        temperature REAL DEFAULT 26.5,
        air_humidity REAL DEFAULT 60,
        light_level TEXT DEFAULT '正常日照',
        water_ok INTEGER DEFAULT 1,
        system_status TEXT DEFAULT '待機中',
        force_pump INTEGER DEFAULT 0,
        test_led INTEGER DEFAULT 0,
        last_water_alert INTEGER DEFAULT 0,
        updated_at TEXT DEFAULT '尚未連線'
      )
    `),
    db.prepare(`
      INSERT OR IGNORE INTO status (id, soil_moisture, temperature, air_humidity, light_level, water_ok, system_status, force_pump, last_water_alert, updated_at)
      VALUES (1, NULL, NULL, NULL, '等待硬體連線', 1, '等待硬體連線', 0, 0, '尚未連線')
    `),
    db.prepare(`
      CREATE TABLE IF NOT EXISTS history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        soil_moisture REAL,
        temperature REAL,
        air_humidity REAL,
        created_at TEXT
      )
    `),
    db.prepare(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT
      )
    `),
  ]);
  // 舊資料表自動補齊 test_led 與 last_ack 欄位
  try {
    await db.prepare("ALTER TABLE status ADD COLUMN test_led INTEGER DEFAULT 0").run();
  } catch (_) {}
  try {
    await db.prepare("ALTER TABLE status ADD COLUMN last_ack TEXT DEFAULT ''").run();
  } catch (_) {}
  try {
    await db.prepare("ALTER TABLE status ADD COLUMN screen_mode TEXT DEFAULT 'auto'").run();
  } catch (_) {}
  try {
    await db.prepare("ALTER TABLE status ADD COLUMN last_heartbeat INTEGER DEFAULT 0").run();
  } catch (_) {}
  try {
    await db.prepare("ALTER TABLE status ADD COLUMN force_water_ok INTEGER DEFAULT 0").run();
  } catch (_) {}
  try {
    await db.prepare("ALTER TABLE status ADD COLUMN sim_soil INTEGER DEFAULT -1").run();
  } catch (_) {}
  try {
    await db.prepare("ALTER TABLE status ADD COLUMN pump_duration INTEGER DEFAULT 3").run();
  } catch (_) {}
  try {
    await db.prepare("ALTER TABLE status ADD COLUMN auto_threshold INTEGER DEFAULT 35").run();
  } catch (_) {}
  try {
    await db.prepare("ALTER TABLE status ADD COLUMN tank_capacity_ml INTEGER DEFAULT 500").run();
  } catch (_) {}
  try {
    await db.prepare("ALTER TABLE status ADD COLUMN tank_remaining_ml INTEGER DEFAULT 500").run();
  } catch (_) {}
  try {
    await db.prepare("ALTER TABLE status ADD COLUMN pump_flow_ml_per_sec REAL DEFAULT 10").run();
  } catch (_) {}
  try {
    await db.prepare("ALTER TABLE status ADD COLUMN water_low_threshold_ml INTEGER DEFAULT 50").run();
  } catch (_) {}
  try {
    await db.prepare("ALTER TABLE status ADD COLUMN sleep_mode INTEGER DEFAULT 0").run();
  } catch (_) {}
  try {
    await db.prepare("ALTER TABLE status ADD COLUMN last_watering_at INTEGER DEFAULT 0").run();
  } catch (_) {}
  try {
    await db.prepare("ALTER TABLE status ADD COLUMN last_watering_soil REAL DEFAULT NULL").run();
  } catch (_) {}
  try {
    await db.prepare("ALTER TABLE status ADD COLUMN watering_check_status TEXT DEFAULT 'none'").run();
  } catch (_) {}
  try {
    await db.prepare("ALTER TABLE status ADD COLUMN last_history_ts INTEGER DEFAULT 0").run();
  } catch (_) {}
  try {
    await db.prepare("ALTER TABLE history ADD COLUMN light_level TEXT DEFAULT NULL").run();
  } catch (_) {}
  try {
    await db.prepare("ALTER TABLE history ADD COLUMN ts INTEGER DEFAULT 0").run();
  } catch (_) {}
}

// 發送 LINE Reply 訊息
async function replyLine(token, replyToken, messages) {
  if (!token || !replyToken) return;
  await fetch("https://api.line.me/v2/bot/message/reply", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ replyToken, messages }),
  });
}

// 發送 LINE Push 主動推播
async function pushLine(token, userId, messages) {
  if (!token || !userId) return;
  await fetch("https://api.line.me/v2/bot/message/push", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ to: userId, messages }),
  });
}

// 產生 LINE 狀態 Flex Message 卡片 (極簡無截斷、無 Emoji)
function buildStatusFlex(s, isOnline = false) {
  const waterOk = Boolean(s.water_ok);
  const hasSoil = isOnline && s.soil_moisture !== null && s.soil_moisture !== undefined;
  const hasTemp = isOnline && s.temperature !== null && s.temperature !== undefined;
  const hasHumi = isOnline && s.air_humidity !== null && s.air_humidity !== undefined;

  const soilText = hasSoil ? `${Math.round(Number(s.soil_moisture))} %` : "-- %";
  const tempText = hasTemp ? `${s.temperature} °C` : "-- °C";
  const humiText = hasHumi ? `${s.air_humidity} %` : "-- %";
  const lightPct = isOnline ? lightToPercent(s.light_level) : null;
  const lightText = lightPct !== null
    ? `${lightPct} % (${lightLabelFromPercent(lightPct)})`
    : (isOnline && s.light_level && s.light_level !== "等待硬體連線" && s.light_level !== "純主控測試"
      ? s.light_level
      : "--");

  const timeMatch = (s.updated_at || "").match(/(\d{1,2}:\d{2})/);
  const shortTime = timeMatch ? timeMatch[1] : "--:--";
  const connText = isOnline ? "● 已連線" : "○ 離線";
  const connColor = isOnline ? "#10B981" : "#6B7280";

  return {
    type: "flex",
    altText: `植物即時狀態（${isOnline ? "已連線" : "離線"}）`,
    contents: {
      type: "bubble",
      size: "mega",
      header: {
        type: "box",
        layout: "horizontal",
        backgroundColor: "#F7F8FA",
        paddingAll: "16px",
        contents: [
          {
            type: "text",
            text: "植物即時狀態",
            weight: "bold",
            size: "md",
            color: "#111827",
            flex: 1,
          },
          {
            type: "text",
            text: connText,
            size: "xs",
            weight: "bold",
            color: connColor,
            align: "end",
            gravity: "center",
          },
        ],
      },
      body: {
        type: "box",
        layout: "vertical",
        spacing: "sm",
        paddingAll: "16px",
        contents: [
          {
            type: "box",
            layout: "horizontal",
            contents: [
              { type: "text", text: "土壤濕度", size: "sm", color: "#6B7280", flex: 1 },
              { type: "text", text: soilText, size: "sm", weight: "bold", color: "#111827", align: "end" },
            ],
          },
          {
            type: "box",
            layout: "horizontal",
            contents: [
              { type: "text", text: "環境溫濕度", size: "sm", color: "#6B7280", flex: 1 },
              { type: "text", text: `${tempText} / ${humiText}`, size: "sm", weight: "bold", color: "#111827", align: "end" },
            ],
          },
          {
            type: "box",
            layout: "horizontal",
            contents: [
              { type: "text", text: "環境光照", size: "sm", color: "#6B7280", flex: 1 },
              { type: "text", text: lightText, size: "sm", weight: "bold", color: "#111827", align: "end" },
            ],
          },
          {
            type: "box",
            layout: "horizontal",
            contents: [
              { type: "text", text: "儲水箱", size: "sm", color: "#6B7280", flex: 1 },
              {
                type: "text",
                text: waterOk
                  ? `約 ${Math.round(Number(s.tank_remaining_ml ?? 500))} ml (${Math.round((Number(s.tank_remaining_ml ?? 500) / Math.max(1, Number(s.tank_capacity_ml ?? 500))) * 100)}%)`
                  : `缺水 (${Math.round(Number(s.tank_remaining_ml ?? 0))} ml)`,
                size: "sm",
                weight: "bold",
                color: waterOk ? "#111827" : "#D97706",
                align: "end",
              },
            ],
          },
          {
            type: "text",
            text: `更新於 ${shortTime}`,
            size: "xxs",
            color: "#9CA3AF",
            margin: "md",
          },
        ],
      },
      footer: {
        type: "box",
        layout: "horizontal",
        spacing: "sm",
        paddingAll: "12px",
        contents: [
          {
            type: "button",
            style: "primary",
            color: waterOk ? "#15803D" : "#9CA3AF",
            height: "sm",
            action: { type: "message", label: "立即澆水", text: "立即澆水" },
          },
          {
            type: "button",
            style: "secondary",
            height: "sm",
            action: { type: "uri", label: "查看面板", uri: LIFF_URL },
          },
        ],
      },
    },
  };
}

// 產生 AI 顧問快捷選單 (Quick Reply)
function buildAiPromptMessage() {
  return {
    type: "text",
    text: "🤖【AI 園藝顧問已就緒】\n請直接輸入植物名稱或問題（例如：「薄荷葉子黃了怎麼辦」），或點擊下方常見植物快速診斷：",
    quickReply: {
      items: [
        { type: "action", action: { type: "message", label: "🌿 薄荷", text: "薄荷" } },
        { type: "action", action: { type: "message", label: "🪴 多肉植物", text: "多肉植物" } },
        { type: "action", action: { type: "message", label: "🍃 迷迭香", text: "迷迭香" } },
        { type: "action", action: { type: "message", label: "🌱 龜背芋", text: "龜背芋" } },
        { type: "action", action: { type: "message", label: "📊 看即時狀態", text: "狀態" } },
      ],
    },
  };
}

// 內建或 Gemini 園藝建議
async function getPlantAdvice(env, userMsg, status) {
  if (env.GEMINI_API_KEY) {
    try {
      const prompt = `你是專業園藝顧問，請根據以下即時感測數據簡短回覆使用者問題（150字內）：
使用者訊息：${userMsg}
土壤濕度：${status.soil_moisture}%、氣溫：${status.temperature}°C、空氣濕度：${status.air_humidity}%、日照：${status.light_level}、水箱：${status.water_ok ? "正常" : "缺水"}`;
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent?key=${env.GEMINI_API_KEY}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
        }
      );
      const data = await res.json();
      const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (text) return text.trim();
    } catch (_) {}
  }

  const m = Number(status.soil_moisture);
  const t = Number(status.temperature);
  const moistTip =
    m < 35
      ? `土壤偏乾 (${m}%)，建議傳送「澆水」進行補水。`
      : m > 75
      ? `土壤含水量高 (${m}%)，請暫停澆水並注意排水通風。`
      : `土壤濕度適中 (${m}%)，維持現狀即可。`;
  const tempTip =
    t > 32
      ? `目前氣溫 ${t}°C 偏高，已啟動高溫避險，建議移至陰涼處。`
      : `目前氣溫 ${t}°C 適合大多數植物生長。`;

  return `🌿【AI 園藝建議】針對「${userMsg}」：\n• ${moistTip}\n• ${tempTip}\n• 詳細趨勢可開啟儀表板：${LIFF_URL}`;
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const path = url.pathname;
    await ensureTables(env.DB);

    // 1. GET /api/status (超過 15 秒未收到 ESP32 心跳自動判定離線)
    if (path === "/api/status" && request.method === "GET") {
      const row = await env.DB.prepare("SELECT * FROM status WHERE id = 1").first();
      const nowSec = Math.floor(Date.now() / 1000);
      const isOnline = Boolean(row.last_heartbeat && (nowSec - row.last_heartbeat <= 15));
      const actualStatus = !row.last_heartbeat
        ? "等待硬體連線"
        : isOnline
        ? row.system_status
        : "ESP32 離線";

      const capMl = Math.max(1, Number(row.tank_capacity_ml) || 500);
      const remMl = Math.max(0, Math.min(capMl, Number(row.tank_remaining_ml ?? capMl)));
      const lowMl = Math.max(0, Number(row.water_low_threshold_ml) || 50);
      const flowMlPerSec = Math.max(0.1, Number(row.pump_flow_ml_per_sec) || 10);
      const tankPercent = Math.round((remMl / capMl) * 100);
      const effectiveWaterOk = Boolean(row.force_water_ok) || remMl > lowMl;

      return jsonResponse({
        ...row,
        online: isOnline,
        system_status: actualStatus,
        water_ok: effectiveWaterOk,
        light_percent: lightToPercent(row.light_level),
        light_label: lightLabelFromPercent(lightToPercent(row.light_level)),
        tank_capacity_ml: capMl,
        tank_remaining_ml: Math.round(remMl),
        tank_percent: tankPercent,
        pump_flow_ml_per_sec: flowMlPerSec,
        water_low_threshold_ml: lowMl,
        force_pump: Boolean(row.force_pump),
        test_led: Boolean(row.test_led),
        force_water_ok: Boolean(row.force_water_ok),
        sleep_mode: Boolean(row.sleep_mode),
        pump_duration: Number(row.pump_duration) || 3,
        auto_threshold: Number(row.auto_threshold) || 35,
      });
    }

    // 2. GET /api/history
    if (path === "/api/history" && request.method === "GET") {
      const { results } = await env.DB.prepare(
        "SELECT soil_moisture, temperature, air_humidity, light_level, created_at, ts FROM history ORDER BY id DESC LIMIT 30"
      ).all();
      return jsonResponse(results.reverse());
    }

    // 2.5 GET /api/insights (健康評分、乾燥預測、水箱續航、日照累積、聯動建議、閉環驗證)
    if (path === "/api/insights" && request.method === "GET") {
      const row = await env.DB.prepare("SELECT * FROM status WHERE id = 1").first();
      const { results } = await env.DB.prepare(
        "SELECT soil_moisture, temperature, air_humidity, light_level, created_at, ts FROM history ORDER BY id DESC LIMIT 200"
      ).all();
      return jsonResponse(computeInsights(row, results.reverse()));
    }

    // 2.6 POST /api/line/daily-report (手動或排程推播每日健康報告到 LINE)
    if (path === "/api/line/daily-report" && request.method === "POST") {
      const targetUserRow = await env.DB.prepare("SELECT value FROM settings WHERE key = 'line_user_id'").first();
      const targetUser = env.LINE_USER_ID || targetUserRow?.value;
      if (!env.LINE_CHANNEL_ACCESS_TOKEN || !targetUser) {
        return jsonResponse({ status: "error", message: "尚未綁定 LINE User ID（請先在 LINE 傳一次訊息給機器人）" }, 400);
      }
      const row = await env.DB.prepare("SELECT * FROM status WHERE id = 1").first();
      const { results } = await env.DB.prepare(
        "SELECT soil_moisture, temperature, air_humidity, light_level, created_at, ts FROM history ORDER BY id DESC LIMIT 200"
      ).all();
      const insights = computeInsights(row, results.reverse());
      await pushLine(env.LINE_CHANNEL_ACCESS_TOKEN, targetUser, [
        { type: "text", text: `${insights.daily_summary}\n📊 儀表板：${LIFF_URL}` },
      ]);
      return jsonResponse({ status: "ok", message: "已推播今日植物健康日報至 LINE", insights });
    }

    // 3. POST /api/pump (網頁或手動觸發 3 秒澆水；開發模式帶 force=true 可強制測試)
    if (path === "/api/pump" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const row = await env.DB.prepare("SELECT water_ok FROM status WHERE id = 1").first();
      if (!row.water_ok && !body.force) {
        return jsonResponse({ status: "error", message: "儲水箱缺水，禁止啟動水泵" }, 400);
      }
      await env.DB.prepare("UPDATE status SET force_pump = 1 WHERE id = 1").run();
      return jsonResponse({ status: "ok", message: "已排程澆水指令，等待 ESP32 執行" });
    }

    // 3.5 POST /api/led (儀表板亮燈測試)
    if (path === "/api/led" && request.method === "POST") {
      await env.DB.prepare("UPDATE status SET test_led = 1 WHERE id = 1").run();
      return jsonResponse({ status: "ok", message: "已排程亮燈測試" });
    }

    // 3.6 POST /api/line/test-alert (開發模式：測試 LINE 主動推播)
    if (path === "/api/line/test-alert" && request.method === "POST") {
      const targetUserRow = await env.DB.prepare("SELECT value FROM settings WHERE key = 'line_user_id'").first();
      const targetUser = env.LINE_USER_ID || targetUserRow?.value;
      if (!env.LINE_CHANNEL_ACCESS_TOKEN || !targetUser) {
        return jsonResponse({ status: "error", message: "尚未綁定 LINE User ID（請先在 LINE 傳一次訊息給機器人）" }, 400);
      }
      await pushLine(env.LINE_CHANNEL_ACCESS_TOKEN, targetUser, [
        { type: "text", text: `🔔【開發模式測試通知】\nLINE 主動推播連線正常！\n🕒 ${getTaiwanTimeStr()}` },
      ]);
      return jsonResponse({ status: "ok", message: "已發送 LINE 測試通知" });
    }

    // 3.7 POST /api/screen (開發模式：遠端切換圓形螢幕表情)
    if (path === "/api/screen" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const mode = ["auto", "happy", "thirsty", "hot", "nowater"].includes(body.mode) ? body.mode : "auto";
      await env.DB.prepare("UPDATE status SET screen_mode = ? WHERE id = 1").bind(mode).run();
      return jsonResponse({ status: "ok", screen_mode: mode });
    }

    // 3.8 POST /api/water-override (開發模式：強制讓系統以為水箱有水)
    if (path === "/api/water-override" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const val = body.enabled ? 1 : 0;
      await env.DB.prepare("UPDATE status SET force_water_ok = ?, water_ok = CASE WHEN ? = 1 THEN 1 ELSE water_ok END WHERE id = 1")
        .bind(val, val)
        .run();
      return jsonResponse({ status: "ok", force_water_ok: Boolean(val) });
    }

    // 3.9 POST /api/sim-soil (開發模式：模擬土壤濕度 0~100，-1 代表關閉並恢復真實感測)
    if (path === "/api/sim-soil" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const raw = body.soil;
      const val = (raw === null || raw === undefined || Number(raw) < 0)
        ? -1
        : Math.min(100, Math.max(0, Math.round(Number(raw))));
      await env.DB.prepare("UPDATE status SET sim_soil = ? WHERE id = 1").bind(val).run();
      return jsonResponse({ status: "ok", sim_soil: val });
    }

    // 3.95 POST /api/settings (網頁設定：單次澆水秒數與自動澆水門檻同步至 ESP32)
    if (path === "/api/settings" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const current = await env.DB.prepare("SELECT pump_duration, auto_threshold FROM status WHERE id = 1").first();
      const nextDuration = body.pump_duration !== undefined
        ? Math.min(30, Math.max(1, Math.round(Number(body.pump_duration) || 3)))
        : (Number(current.pump_duration) || 3);
      const nextThreshold = body.auto_threshold !== undefined
        ? Math.min(80, Math.max(10, Math.round(Number(body.auto_threshold) || 35)))
        : (Number(current.auto_threshold) || 35);
      await env.DB.prepare("UPDATE status SET pump_duration = ?, auto_threshold = ? WHERE id = 1")
        .bind(nextDuration, nextThreshold)
        .run();
      return jsonResponse({ status: "ok", pump_duration: nextDuration, auto_threshold: nextThreshold });
    }

    // 3.96 POST /api/tank/refill (補滿水箱，重置軟體估算剩餘水量)
    if (path === "/api/tank/refill" && request.method === "POST") {
      const current = await env.DB.prepare("SELECT tank_capacity_ml FROM status WHERE id = 1").first();
      const capMl = Math.max(1, Number(current.tank_capacity_ml) || 500);
      await env.DB.prepare(
        "UPDATE status SET tank_remaining_ml = ?, water_ok = 1, last_water_alert = 0 WHERE id = 1"
      ).bind(capMl).run();
      return jsonResponse({
        status: "ok",
        tank_capacity_ml: capMl,
        tank_remaining_ml: capMl,
        tank_percent: 100,
        water_ok: true,
      });
    }

    // 3.97 POST /api/tank/config (設定水箱容量、流速與低水位門檻)
    if (path === "/api/tank/config" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const current = await env.DB.prepare(
        "SELECT tank_capacity_ml, tank_remaining_ml, pump_flow_ml_per_sec, water_low_threshold_ml FROM status WHERE id = 1"
      ).first();
      const capMl = body.tank_capacity_ml !== undefined
        ? Math.min(10000, Math.max(50, Math.round(Number(body.tank_capacity_ml) || 500)))
        : (Number(current.tank_capacity_ml) || 500);
      const flowMl = body.pump_flow_ml_per_sec !== undefined
        ? Math.min(200, Math.max(1, Number(body.pump_flow_ml_per_sec) || 10))
        : (Number(current.pump_flow_ml_per_sec) || 10);
      const lowMl = body.water_low_threshold_ml !== undefined
        ? Math.min(Math.round(capMl * 0.5), Math.max(0, Math.round(Number(body.water_low_threshold_ml) || 50)))
        : Math.min(Math.round(capMl * 0.5), Math.max(0, Number(current.water_low_threshold_ml) || 50));
      const remMl = Math.min(capMl, Math.max(0, Number(current.tank_remaining_ml ?? capMl)));
      const waterOk = remMl > lowMl ? 1 : 0;

      await env.DB.prepare(
        "UPDATE status SET tank_capacity_ml = ?, tank_remaining_ml = ?, pump_flow_ml_per_sec = ?, water_low_threshold_ml = ?, water_ok = ? WHERE id = 1"
      ).bind(capMl, remMl, flowMl, lowMl, waterOk).run();

      return jsonResponse({
        status: "ok",
        tank_capacity_ml: capMl,
        tank_remaining_ml: Math.round(remMl),
        tank_percent: Math.round((remMl / capMl) * 100),
        pump_flow_ml_per_sec: flowMl,
        water_low_threshold_ml: lowMl,
        water_ok: Boolean(waterOk),
      });
    }

    // 3.98 POST /api/sleep (遠端休眠 / 喚醒：關閉螢幕背光並暫停自動澆水)
    if (path === "/api/sleep" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const enabled = body.enabled ? 1 : 0;
      await env.DB.prepare(
        "UPDATE status SET sleep_mode = ?, force_pump = 0, system_status = ? WHERE id = 1"
      ).bind(enabled, enabled ? "休眠待機中" : "正常運作中").run();
      return jsonResponse({ status: "ok", sleep_mode: Boolean(enabled) });
    }

    // 重置資料庫為未連線空狀態
    if (path === "/api/reset" && request.method === "POST") {
      await env.DB.batch([
        env.DB.prepare(`
          UPDATE status
          SET soil_moisture = NULL, temperature = NULL, air_humidity = NULL,
              light_level = '等待硬體連線', water_ok = 1, system_status = '等待硬體連線',
              force_pump = 0, force_water_ok = 0, sim_soil = -1, last_water_alert = 0, updated_at = '尚未連線'
          WHERE id = 1
        `),
        env.DB.prepare("DELETE FROM history"),
      ]);
      return jsonResponse({ status: "ok", message: "已清空為等待硬體連線狀態" });
    }

    // 4. POST /api/telemetry (ESP32 上報感測數據或純主控心跳，並領取 force_pump 指令)
    if (path === "/api/telemetry" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const nowStr = getTaiwanTimeStr();
      const nowSec = Math.floor(Date.now() / 1000);
      const pumpDone = body.pump_done === true;
      const ledDone = body.led_done === true;
      const isBoot = body.boot === true;

      const current = await env.DB.prepare("SELECT force_pump, test_led, last_water_alert, last_ack, screen_mode, force_water_ok, sim_soil, pump_duration, auto_threshold, tank_capacity_ml, tank_remaining_ml, pump_flow_ml_per_sec, water_low_threshold_ml, sleep_mode, last_watering_at, last_watering_soil, watering_check_status, last_history_ts FROM status WHERE id = 1").first();
      const nextForcePump = (pumpDone || current.sleep_mode) ? 0 : current.force_pump;
      const sleepMode = Boolean(current.sleep_mode);
      const nextTestLed = ledDone ? 0 : current.test_led;
      const screenMode = isBoot ? "auto" : (current.screen_mode || "auto");
      const pumpDuration = Number(current.pump_duration) || 3;
      const autoThreshold = Number(current.auto_threshold) || 35;
      const tankCapMl = Math.max(1, Number(current.tank_capacity_ml) || 500);
      const flowMlPerSec = Math.max(0.1, Number(current.pump_flow_ml_per_sec) || 10);
      const lowThresholdMl = Math.max(0, Number(current.water_low_threshold_ml) || 50);
      let nextTankRemMl = Math.max(0, Math.min(tankCapMl, Number(current.tank_remaining_ml ?? tankCapMl)));

      // 每次澆水完成 (pump_done=true) 自動依秒數 × 流速扣除估算水量
      if (pumpDone) {
        const usedSec = Number(body.pump_used_sec) > 0 ? Number(body.pump_used_sec) : pumpDuration;
        const usedMl = Math.round(usedSec * flowMlPerSec);
        nextTankRemMl = Math.max(0, nextTankRemMl - usedMl);
      }
      const virtualWaterOk = nextTankRemMl > lowThresholdMl;
      const tankPercent = Math.round((nextTankRemMl / tankCapMl) * 100);

      // 每次 ESP32 重啟/重刷 (boot=true) 自動關閉工程模式「強制有水」、「模擬土壤濕度」與「螢幕測試表情」
      const overrideWaterOk = isBoot ? false : Boolean(current.force_water_ok);
      const simSoil = isBoot ? -1 : (current.sim_soil !== null && current.sim_soil !== undefined ? Number(current.sim_soil) : -1);
      if (isBoot) {
        await env.DB.prepare("UPDATE status SET force_water_ok = 0, sim_soil = -1, screen_mode = 'auto' WHERE id = 1").run();
      }
      let nextLastAck = current.last_ack || "";

      // ESP32 回報執行完成時，更新確認訊息並主動透過 LINE 通知使用者
      if (ledDone || pumpDone) {
        const targetUserRow = await env.DB.prepare("SELECT value FROM settings WHERE key = 'line_user_id'").first();
        const targetUser = env.LINE_USER_ID || targetUserRow?.value;
        if (ledDone) {
          nextLastAck = `✅ ESP32 已收到亮燈指令並執行 (${nowStr})`;
          if (env.LINE_CHANNEL_ACCESS_TOKEN && targetUser) {
            await pushLine(env.LINE_CHANNEL_ACCESS_TOKEN, targetUser, [
              { type: "text", text: `💡【ESP32 接收確認】\nESP32 已收到「亮燈測試」並亮燈完成！\n🕒 ${nowStr}` },
            ]);
          }
        }
        if (pumpDone) {
          const usedSec = Number(body.pump_used_sec) > 0 ? Number(body.pump_used_sec) : pumpDuration;
          nextLastAck = `✅ 澆水 ${usedSec}s 完成，剩餘約 ${Math.round(nextTankRemMl)} ml (${nowStr})`;
          if (env.LINE_CHANNEL_ACCESS_TOKEN && targetUser) {
            await pushLine(env.LINE_CHANNEL_ACCESS_TOKEN, targetUser, [
              { type: "text", text: `💧【ESP32 澆水完成】\n已完成 ${usedSec} 秒滴灌，估算剩餘水量約 ${Math.round(nextTankRemMl)} ml (${tankPercent}%)。\n🕒 ${nowStr}` },
            ]);
          }
        }
      }

      // 純主控測試模式 (ESP32 尚未接感測器)：不寫入假數據，只更新連線狀態與回傳指令
      if (body.no_sensors === true) {
        await env.DB.prepare(`
          UPDATE status
          SET soil_moisture = NULL, temperature = NULL, air_humidity = NULL,
              light_level = '純主控測試', water_ok = 1, system_status = 'ESP32 已連線 (測試中)',
              force_pump = ?, test_led = ?, last_ack = ?, last_heartbeat = ?, updated_at = ?
          WHERE id = 1
        `).bind(nextForcePump, nextTestLed, nextLastAck, nowSec, nowStr).run();

        return jsonResponse({
          status: "ok",
          force_pump: Boolean(nextForcePump),
          test_led: Boolean(nextTestLed),
          screen_mode: screenMode,
          water_ok: true,
        });
      }

      const soil = body.soil_moisture !== undefined && body.soil_moisture !== null ? Number(body.soil_moisture) : null;
      const temp = body.temperature !== undefined && body.temperature !== null ? Number(body.temperature) : null;
      const humi = body.air_humidity !== undefined && body.air_humidity !== null ? Number(body.air_humidity) : null;
      const light = body.light_level || "正常日照";
      const isVirtualWater = body.water_mode === "virtual";
      const waterOk = overrideWaterOk ? 1 : (isVirtualWater ? (virtualWaterOk ? 1 : 0) : (body.water_ok === false ? 0 : 1));
      const sysStatus = sleepMode
        ? "休眠待機中"
        : (overrideWaterOk
          ? "正常運作中 (測試有水)"
          : (!waterOk
            ? "儲水箱缺水鎖死"
            : (body.system_status || (temp !== null && temp > 32 ? "高溫避險暫緩" : "正常運作中"))));

      // 若水箱缺水且距離上次推播超過 2 小時 (7200 秒)，主動發送 LINE 警報
      let nextAlertTs = current.last_water_alert || 0;
      if (!waterOk && nowSec - nextAlertTs > 7200) {
        const targetUserRow = await env.DB.prepare("SELECT value FROM settings WHERE key = 'line_user_id'").first();
        const targetUser = env.LINE_USER_ID || targetUserRow?.value;
        if (env.LINE_CHANNEL_ACCESS_TOKEN && targetUser) {
          await pushLine(env.LINE_CHANNEL_ACCESS_TOKEN, targetUser, [
            {
              type: "text",
              text: `🚨【智慧水箱低水位警報】\n估算剩餘水量僅約 ${Math.round(nextTankRemMl)} ml (${tankPercent}%)，馬達已暫停保護！\n\n💧 目前土壤濕度：${soil ?? "--"}%\n🌡️ 環境氣溫：${temp ?? "--"}°C\n✅ 補水後請傳送「已補水」或至面板點擊「補滿水箱」：${LIFF_URL}`,
            },
          ]);
          nextAlertTs = nowSec;
        }
      }

      // 澆水效果閉環驗證狀態追蹤
      let nextWateringAt = Number(current.last_watering_at) || 0;
      let nextWateringSoil = current.last_watering_soil !== null && current.last_watering_soil !== undefined ? Number(current.last_watering_soil) : null;
      let nextWateringCheck = current.watering_check_status || "none";
      if (pumpDone) {
        nextWateringAt = nowSec;
        nextWateringSoil = soil;
        nextWateringCheck = "pending";
      } else if (nextWateringCheck === "pending" && nextWateringAt > 0 && nowSec - nextWateringAt >= 120) {
        if (soil !== null && nextWateringSoil !== null) {
          if (soil >= nextWateringSoil + 2) {
            nextWateringCheck = "verified";
          } else {
            nextWateringCheck = "anomaly";
            const targetUserRow = await env.DB.prepare("SELECT value FROM settings WHERE key = 'line_user_id'").first();
            const targetUser = env.LINE_USER_ID || targetUserRow?.value;
            if (env.LINE_CHANNEL_ACCESS_TOKEN && targetUser) {
              await pushLine(env.LINE_CHANNEL_ACCESS_TOKEN, targetUser, [
                {
                  type: "text",
                  text: `⚠️【澆水效果異常警報】\n2 分鐘前已啟動澆水，但土壤濕度未明顯上升（${nextWateringSoil}% → ${soil}%）。\n請檢查水管是否脫落、水泵堵住或感測器鬆脫！`,
                },
              ]);
            }
          }
        }
      }

      // 每 30 秒才寫入一筆 history，避免 1 秒輪詢塞爆資料表並提升預測斜率準確度
      let nextHistoryTs = Number(current.last_history_ts) || 0;
      const shouldInsertHistory = soil !== null && temp !== null && humi !== null && (nowSec - nextHistoryTs >= 30);
      if (shouldInsertHistory) {
        nextHistoryTs = nowSec;
      }

      await env.DB.prepare(`
        UPDATE status
        SET soil_moisture = ?, temperature = ?, air_humidity = ?, light_level = ?,
            water_ok = ?, tank_remaining_ml = ?, system_status = ?, force_pump = ?, test_led = ?,
            last_ack = ?, last_water_alert = ?, last_heartbeat = ?, updated_at = ?,
            last_watering_at = ?, last_watering_soil = ?, watering_check_status = ?, last_history_ts = ?
        WHERE id = 1
      `).bind(
        soil, temp, humi, light, waterOk, nextTankRemMl, sysStatus, nextForcePump, nextTestLed,
        nextLastAck, nextAlertTs, nowSec, nowStr,
        nextWateringAt, nextWateringSoil, nextWateringCheck, nextHistoryTs
      ).run();

      if (shouldInsertHistory) {
        await env.DB.prepare(
          "INSERT INTO history (soil_moisture, temperature, air_humidity, light_level, created_at, ts) VALUES (?, ?, ?, ?, ?, ?)"
        ).bind(soil, temp, humi, light, nowStr, nowSec).run();
      }

      return jsonResponse({
        status: "ok",
        force_pump: Boolean(nextForcePump),
        test_led: Boolean(nextTestLed),
        force_water_ok: overrideWaterOk,
        sim_soil: simSoil,
        pump_duration: pumpDuration,
        auto_threshold: autoThreshold,
        tank_capacity_ml: tankCapMl,
        tank_remaining_ml: Math.round(nextTankRemMl),
        tank_percent: tankPercent,
        screen_mode: screenMode,
        sleep_mode: sleepMode,
        water_ok: Boolean(waterOk),
      });
    }

    // 5. POST /api/line/webhook (LINE 官方帳號對話機器人)
    if (path === "/api/line/webhook" && request.method === "POST") {
      const data = await request.json().catch(() => ({}));
      const events = data.events || [];

      for (const event of events) {
        const userId = event?.source?.userId;
        if (userId) {
          // 自動記住最後互動的使用者 ID，方便缺水時主動推播
          await env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('line_user_id', ?)")
            .bind(userId)
            .run();
        }

        if (event.type === "message" && event.message?.type === "text") {
          const text = event.message.text.trim();
          const row = await env.DB.prepare("SELECT * FROM status WHERE id = 1").first();
          const nowSec = Math.floor(Date.now() / 1000);
          const isOnline = Boolean(row.last_heartbeat && (nowSec - row.last_heartbeat <= 15));

          if (["狀態", "即時狀態", "水箱", "查詢", "儀表板"].includes(text)) {
            await replyLine(env.LINE_CHANNEL_ACCESS_TOKEN, event.replyToken, [buildStatusFlex(row, isOnline)]);
          } else if (["已補水", "補滿水", "補水完成", "已加水", "加水完成"].includes(text)) {
            const capMl = Math.max(1, Number(row.tank_capacity_ml) || 500);
            await env.DB.prepare(
              "UPDATE status SET tank_remaining_ml = ?, water_ok = 1, last_water_alert = 0 WHERE id = 1"
            ).bind(capMl).run();
            await replyLine(env.LINE_CHANNEL_ACCESS_TOKEN, event.replyToken, [
              { type: "text", text: `✅ 已重置水箱水量！目前估算剩餘 ${capMl} ml (100%)。` },
            ]);
          } else if (["澆水", "立即澆水", "強制澆水", "補水"].includes(text)) {
            if (!row.water_ok && !row.force_water_ok) {
              await replyLine(env.LINE_CHANNEL_ACCESS_TOKEN, event.replyToken, [
                { type: "text", text: "❌ 儲水箱估算水量不足，為避免馬達空轉乾燒，已禁止澆水！補水後請傳送「已補水」。" },
              ]);
            } else {
              const dur = Number(row.pump_duration) || 3;
              await env.DB.prepare("UPDATE status SET force_pump = 1 WHERE id = 1").run();
              await replyLine(env.LINE_CHANNEL_ACCESS_TOKEN, event.replyToken, [
                { type: "text", text: `💧 已收到澆水指令！已排程 ESP32 進行 ${dur} 秒定量滴灌。` },
              ]);
            }
          } else if (["休眠", "關機", "待機", "sleep"].includes(text.toLowerCase())) {
            await env.DB.prepare("UPDATE status SET sleep_mode = 1, force_pump = 0, system_status = '休眠待機中' WHERE id = 1").run();
            await replyLine(env.LINE_CHANNEL_ACCESS_TOKEN, event.replyToken, [
              { type: "text", text: "🌙 已切換為「休眠待機」模式：螢幕關閉、暫停自動澆水。\n傳送「喚醒」即可恢復運作。" },
            ]);
          } else if (["喚醒", "開機", "恢復", "wake"].includes(text.toLowerCase())) {
            await env.DB.prepare("UPDATE status SET sleep_mode = 0, system_status = '正常運作中' WHERE id = 1").run();
            await replyLine(env.LINE_CHANNEL_ACCESS_TOKEN, event.replyToken, [
              { type: "text", text: "☀️ 已喚醒裝置！螢幕與自動灌溉功能即將恢復。" },
            ]);
          } else if (["日報", "報告", "健康", "分析", "預測"].includes(text)) {
            const { results } = await env.DB.prepare(
              "SELECT soil_moisture, temperature, air_humidity, light_level, created_at, ts FROM history ORDER BY id DESC LIMIT 200"
            ).all();
            const insights = computeInsights(row, results.reverse());
            await replyLine(env.LINE_CHANNEL_ACCESS_TOKEN, event.replyToken, [
              { type: "text", text: `${insights.daily_summary}\n• 建議：${insights.advisory}\n• 閉環驗證：${insights.watering_check_text}` },
            ]);
          } else if (["AI顧問", "AI 顧問", "顧問", "ai"].includes(text)) {
            await replyLine(env.LINE_CHANNEL_ACCESS_TOKEN, event.replyToken, [buildAiPromptMessage()]);
          } else if (["說明", "幫助", "help", "功能"].includes(text.toLowerCase())) {
            await replyLine(env.LINE_CHANNEL_ACCESS_TOKEN, event.replyToken, [
              {
                type: "text",
                text: `📖【智慧種植助手指令】\n• 傳送「狀態」：查看感測數據卡片\n• 傳送「澆水」：遠端滴灌 3 秒\n• 傳送植物名稱（如：薄荷）：取得 AI 照護建議\n• 開啟完整儀表板：${LIFF_URL}`,
              },
            ]);
          } else {
            const advice = await getPlantAdvice(env, text, row);
            await replyLine(env.LINE_CHANNEL_ACCESS_TOKEN, event.replyToken, [{ type: "text", text: advice }]);
          }
        }
      }

      return jsonResponse({ status: "ok" });
    }

    return new Response("Plant AIoT D1 API 運作正常", {
      headers: { "Content-Type": "text/plain; charset=utf-8", ...CORS_HEADERS },
    });
  },
};
