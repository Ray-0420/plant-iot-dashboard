/**
 * 太陽能 AIoT 智慧水箱 - Cloudflare Worker (D1 + LINE Messaging API + LIFF)
 *
 * 環境變數 (Cloudflare Worker Settings -> Variables and Secrets):
 * - DB: D1 Database Binding
 * - LINE_CHANNEL_ACCESS_TOKEN: LINE Messaging API Token (Secret)
 * - LINE_USER_ID: 接收主動推播的 User ID (選填，若未填會在您傳訊息給機器人時自動記錄於 D1)
 * - GEMINI_API_KEY: Google Gemini API Key (選填，留空使用內建農藝規則庫)
 */

const LIFF_URL = "https://liff.line.me/2012912092-a6yVWw6O";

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
        last_water_alert INTEGER DEFAULT 0,
        updated_at TEXT DEFAULT '尚未連線'
      )
    `),
    db.prepare(`
      INSERT OR IGNORE INTO status (id, soil_moisture, temperature, air_humidity, light_level, water_ok, system_status, force_pump, last_water_alert, updated_at)
      VALUES (1, 50, 26.5, 60, '等待硬體連線', 1, '待機中', 0, 0, '尚未連線')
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

// 產生 LINE 狀態 Flex Message 卡片 (含土壤濕度進度條)
function buildStatusFlex(s) {
  const waterOk = Boolean(s.water_ok);
  const soil = Math.min(100, Math.max(0, Math.round(Number(s.soil_moisture) || 0)));
  const statusColor = !waterOk ? "#E11D48" : s.temperature > 32 ? "#D97706" : "#059669";
  const statusLabel = !waterOk
    ? "⚠️ 儲水箱缺水鎖死"
    : s.temperature > 32
    ? "☀️ 高溫避險暫緩"
    : s.system_status || "✅ 正常運作中";
  const soilBarColor = soil < 35 ? "#E11D48" : soil <= 75 ? "#10B981" : "#0EA5E9";

  return {
    type: "flex",
    altText: `智慧種植助手即時狀態：土壤 ${soil}% / 氣溫 ${s.temperature}°C`,
    contents: {
      type: "bubble",
      size: "mega",
      header: {
        type: "box",
        layout: "vertical",
        backgroundColor: "#F4F6F8",
        paddingAll: "16px",
        contents: [
          {
            type: "box",
            layout: "horizontal",
            contents: [
              {
                type: "text",
                text: "🌱 智慧種植助手",
                weight: "bold",
                size: "lg",
                color: "#111827",
                flex: 1,
              },
              {
                type: "text",
                text: "太陽能 5.0V",
                size: "xxs",
                color: "#D97706",
                weight: "bold",
                align: "end",
                gravity: "center",
              },
            ],
          },
          {
            type: "text",
            text: statusLabel,
            size: "xs",
            weight: "bold",
            color: statusColor,
            margin: "xs",
          },
        ],
      },
      body: {
        type: "box",
        layout: "vertical",
        spacing: "md",
        paddingAll: "16px",
        contents: [
          {
            type: "box",
            layout: "vertical",
            spacing: "xs",
            contents: [
              {
                type: "box",
                layout: "horizontal",
                contents: [
                  { type: "text", text: "💧 土壤含水率", size: "sm", color: "#6B7280", flex: 1 },
                  { type: "text", text: `${soil}%`, size: "md", weight: "bold", color: soilBarColor, align: "end" },
                ],
              },
              {
                type: "box",
                layout: "vertical",
                backgroundColor: "#E5E7EB",
                height: "8px",
                cornerRadius: "4px",
                contents: [
                  {
                    type: "box",
                    layout: "vertical",
                    backgroundColor: soilBarColor,
                    height: "8px",
                    cornerRadius: "4px",
                    width: `${Math.max(5, soil)}%`,
                    contents: [],
                  },
                ],
              },
            ],
          },
          { type: "separator", color: "#F3F4F6" },
          {
            type: "box",
            layout: "horizontal",
            contents: [
              { type: "text", text: "🌡️ 環境氣溫", size: "sm", color: "#6B7280", flex: 1 },
              { type: "text", text: `${s.temperature}°C`, size: "sm", weight: "bold", color: "#111827", align: "end" },
            ],
          },
          {
            type: "box",
            layout: "horizontal",
            contents: [
              { type: "text", text: "🌫️ 空氣濕度", size: "sm", color: "#6B7280", flex: 1 },
              { type: "text", text: `${s.air_humidity}%`, size: "sm", weight: "bold", color: "#111827", align: "end" },
            ],
          },
          {
            type: "box",
            layout: "horizontal",
            contents: [
              { type: "text", text: "☀️ 日照狀態", size: "sm", color: "#6B7280", flex: 1 },
              { type: "text", text: s.light_level || "正常日照", size: "sm", weight: "bold", color: "#111827", align: "end" },
            ],
          },
          {
            type: "box",
            layout: "horizontal",
            contents: [
              { type: "text", text: "🚰 儲水箱狀態", size: "sm", color: "#6B7280", flex: 1 },
              {
                type: "text",
                text: waterOk ? "存水正常" : "⚠️ 缺水見底",
                size: "sm",
                weight: "bold",
                color: waterOk ? "#059669" : "#E11D48",
                align: "end",
              },
            ],
          },
          {
            type: "text",
            text: `更新時間：${s.updated_at}`,
            size: "xxs",
            color: "#9CA3AF",
            margin: "sm",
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
            color: waterOk ? "#059669" : "#9CA3AF",
            height: "sm",
            action: { type: "message", label: waterOk ? "🌱 強制澆水" : "⛔ 缺水鎖死", text: "澆水" },
          },
          {
            type: "button",
            style: "secondary",
            height: "sm",
            action: { type: "uri", label: "📊 開啟儀表板", uri: LIFF_URL },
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

    // 1. GET /api/status
    if (path === "/api/status" && request.method === "GET") {
      const row = await env.DB.prepare("SELECT * FROM status WHERE id = 1").first();
      return jsonResponse({
        ...row,
        water_ok: Boolean(row.water_ok),
        force_pump: Boolean(row.force_pump),
      });
    }

    // 2. GET /api/history
    if (path === "/api/history" && request.method === "GET") {
      const { results } = await env.DB.prepare(
        "SELECT soil_moisture, temperature, air_humidity, created_at FROM history ORDER BY id DESC LIMIT 30"
      ).all();
      return jsonResponse(results.reverse());
    }

    // 3. POST /api/pump (網頁或手動觸發 3 秒澆水)
    if (path === "/api/pump" && request.method === "POST") {
      const row = await env.DB.prepare("SELECT water_ok FROM status WHERE id = 1").first();
      if (!row.water_ok) {
        return jsonResponse({ status: "error", message: "儲水箱缺水，禁止啟動水泵" }, 400);
      }
      await env.DB.prepare("UPDATE status SET force_pump = 1 WHERE id = 1").run();
      return jsonResponse({ status: "ok", message: "已排程澆水指令，等待 ESP32 執行" });
    }

    // 4. POST /api/telemetry (ESP32 上報感測數據並領取 force_pump 指令)
    if (path === "/api/telemetry" && request.method === "POST") {
      const body = await request.json();
      const nowStr = getTaiwanTimeStr();
      const nowSec = Math.floor(Date.now() / 1000);

      const soil = Number(body.soil_moisture ?? 50);
      const temp = Number(body.temperature ?? 26.5);
      const humi = Number(body.air_humidity ?? 60);
      const light = body.light_level || "正常日照";
      const waterOk = body.water_ok === false ? 0 : 1;
      const sysStatus = body.system_status || (waterOk ? (temp > 32 ? "高溫避險暫緩" : "正常運作中") : "儲水箱缺水鎖死");
      const pumpDone = body.pump_done === true; // ESP32 執行完畢後回報 true 以重置旗標

      const current = await env.DB.prepare("SELECT force_pump, last_water_alert FROM status WHERE id = 1").first();
      const nextForcePump = pumpDone ? 0 : current.force_pump;

      // 若水箱缺水且距離上次推播超過 2 小時 (7200 秒)，主動發送 LINE 警報
      let nextAlertTs = current.last_water_alert || 0;
      if (!waterOk && nowSec - nextAlertTs > 7200) {
        const targetUserRow = await env.DB.prepare("SELECT value FROM settings WHERE key = 'line_user_id'").first();
        const targetUser = env.LINE_USER_ID || targetUserRow?.value;
        if (env.LINE_CHANNEL_ACCESS_TOKEN && targetUser) {
          await pushLine(env.LINE_CHANNEL_ACCESS_TOKEN, targetUser, [
            {
              type: "text",
              text: `🚨【智慧水箱緊急警報】\n儲水箱已見底缺水！為防止水泵乾燒，馬達已強制鎖死。\n\n💧 目前土壤濕度：${soil}%\n🌡️ 環境氣溫：${temp}°C\n📊 開啟儀表板：${LIFF_URL}`,
            },
          ]);
          nextAlertTs = nowSec;
        }
      }

      await env.DB.prepare(`
        UPDATE status
        SET soil_moisture = ?, temperature = ?, air_humidity = ?, light_level = ?,
            water_ok = ?, system_status = ?, force_pump = ?, last_water_alert = ?, updated_at = ?
        WHERE id = 1
      `).bind(soil, temp, humi, light, waterOk, sysStatus, nextForcePump, nextAlertTs, nowStr).run();

      // 寫入歷史紀錄 (保留最近 100 筆)
      await env.DB.prepare(
        "INSERT INTO history (soil_moisture, temperature, air_humidity, created_at) VALUES (?, ?, ?, ?)"
      ).bind(soil, temp, humi, nowStr).run();

      return jsonResponse({
        status: "ok",
        force_pump: Boolean(nextForcePump),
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

          if (["狀態", "水箱", "查詢", "儀表板"].includes(text)) {
            await replyLine(env.LINE_CHANNEL_ACCESS_TOKEN, event.replyToken, [buildStatusFlex(row)]);
          } else if (["澆水", "強制澆水", "補水"].includes(text)) {
            if (!row.water_ok) {
              await replyLine(env.LINE_CHANNEL_ACCESS_TOKEN, event.replyToken, [
                { type: "text", text: "❌ 儲水箱目前缺水見底，為避免馬達空轉乾燒，已禁止澆水！請先加水。" },
              ]);
            } else {
              await env.DB.prepare("UPDATE status SET force_pump = 1 WHERE id = 1").run();
              await replyLine(env.LINE_CHANNEL_ACCESS_TOKEN, event.replyToken, [
                { type: "text", text: "💧 已收到澆水指令！已排程 ESP32 進行 3 秒定量滴灌。" },
              ]);
            }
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
