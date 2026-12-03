// =====================================================================
// トマト自動散水監視システム - Durable Object 本体
// 仕様書 Ver.11.4 準拠
// =====================================================================

import { DurableObject } from "cloudflare:workers";
import {
  osakaHHMM,
  osakaDateStr,
  osakaFilenameTimestamp,
  nowUtcIso,
  inTimeRange,
  base64ToUint8Array,
  IMAGE_FILENAME_REGEX,
} from "./utils.js";
import { sendWebPush } from "./webpush.js";

const DEFAULT_SETTINGS = {
  default_water_sec: 30,
  // Ver.11.8: 時刻ごとに「撮影する/しない(センサーのみ)」を選べるようオブジェクト配列化
  // Ver.11.9: さらに時刻ごとに「その測定結果をPush通知するか」も選べるように拡張
  // { time: "07:00", capture: true, notify: true } の形式。
  // 旧形式(文字列配列・capture未指定)からの移行は normalizeSensorScheduleTimes() で吸収する。
  sensor_schedule_times: [
    { time: "07:00", capture: true, notify: true },
    { time: "12:00", capture: true, notify: true },
    { time: "15:00", capture: true, notify: true },
    { time: "18:00", capture: true, notify: true },
  ],
  moisture_threshold: 30.0,
  moisture_warning_threshold: 40.0, // 新設: これを下回ったら緊急散水の前段階として警告Push通知
  schedule_water_time: "07:00",
  schedule_water_sec: 45,
  emergency_cooldown_min: 60,
  warning_cooldown_min: 180, // 新設: 警告通知の連続発動防止（分）
  night_no_capture_start: "21:00",
  night_no_capture_end: "05:00",
  auto_watering_enabled: true,
  // 新設(Ver.11.11): CPU過熱通知のしきい値(℃)・クールダウン(分)
  cpu_temp_warning_threshold: 80.0,
  cpu_temp_warning_cooldown_min: 30,
  // 新設(Ver.11.11): Push通知を送らない時間帯（空文字列なら無効=常に通知する）
  // 例: "22:00"〜"06:00" のように夜間は通知を止めたい場合に設定する。
  notify_quiet_start: "",
  notify_quiet_end: "",
};

// 旧形式（文字列配列 ["07:00", ...]）・Ver.11.8形式（{time,capture}）・
// Ver.11.9形式（{time,capture,notify}）のいずれが保存されていても揃える。
// notifyの既定値はON（デフォルトは通知オン、との要望どおり）。
function normalizeSensorScheduleTimes(times) {
  if (!Array.isArray(times)) return DEFAULT_SETTINGS.sensor_schedule_times;
  return times
    .map((t) => {
      if (typeof t === "string") return { time: t, capture: true, notify: true };
      if (t && typeof t.time === "string") {
        return {
          time: t.time,
          capture: t.capture !== false,
          notify: t.notify !== false,
        };
      }
      return null;
    })
    .filter((t) => t && /^\d{2}:\d{2}$/.test(t.time));
}

const DEFAULT_RUNTIME_STATE = {
  watering_in_progress: false,
  watering_trigger: null, // 'manual' | 'sched' | 'emergency' | null
  last_emergency_water_at: null,
  last_warning_at: null, // 新設: 直近の乾燥警告通知時刻
  last_cpu_warning_at: null, // 新設(Ver.11.11): 直近のCPU過熱警告通知時刻
  current_step: null, // 'before' | 'water' | 'after' | null (タイムアウト管理用)
  step_deadline: null, // ms epoch
  pending_water_sec: null,
};

// 新設(Ver.11.8): ESP32の実接続状態（ダッシュボードの「稼働中」表示が
// ブラウザ自身のWebSocket接続状態と混同されていた問題を修正するため、
// ESP32側の接続を別途DO内で保持する）
const DEFAULT_ESP32_STATUS = {
  online: false,
  last_seen: null, // UTC ISO8601文字列 or null
};

// 新設(Ver.11.9): 「capture」「capture_sensor_only」コマンド送信時に、
// 対応するreport/report_sensor_only受信時にPush通知すべきかどうかを一時的に覚えておくための状態。
// （ESP32への指示送信〜応答受信の間はコマンドの発生元(定時/手動)としきい値設定の紐付けが
// 　DO側から失われるため、送信時点でここに記録しておき、受信時に消費する）
const DEFAULT_PENDING_NOTIFY = null; // null | { notify: boolean, source: 'scheduled' | 'manual' }

const STEP_TIMEOUT_MS = 30 * 1000; // 6-2-3節

export class TomatoDurableObject extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
  }

  // ===================================================================
  // 設定 / 実行時状態 の読み書き（DO内蔵ストレージのKV APIを使用）
  // ===================================================================
  async getSettings() {
    const s = await this.ctx.storage.get("settings");
    const merged = s ? { ...DEFAULT_SETTINGS, ...s } : { ...DEFAULT_SETTINGS };
    merged.sensor_schedule_times = normalizeSensorScheduleTimes(merged.sensor_schedule_times);
    return merged;
  }

  async saveSettings(settings) {
    await this.ctx.storage.put("settings", settings);
  }

  async getRuntimeState() {
    const rs = await this.ctx.storage.get("runtime_state");
    return rs ? { ...DEFAULT_RUNTIME_STATE, ...rs } : { ...DEFAULT_RUNTIME_STATE };
  }

  async saveRuntimeState(rs) {
    await this.ctx.storage.put("runtime_state", rs);
  }

  // 新設(Ver.11.8): ESP32の実接続状態
  async getEsp32Status() {
    const s = await this.ctx.storage.get("esp32_status");
    return s ? { ...DEFAULT_ESP32_STATUS, ...s } : { ...DEFAULT_ESP32_STATUS };
  }

  async setEsp32Online(online) {
    const prev = await this.getEsp32Status();
    const status = { online, last_seen: nowUtcIso() };
    await this.ctx.storage.put("esp32_status", status);
    this.broadcastToBrowsers({ type: "esp32_status", online: status.online, last_seen: status.last_seen });

    // 新設(Ver.11.9): 接続/切断が実際に切り替わったときだけPush通知する
    // （同じ状態への再書き込みで毎回通知が飛ばないようにするため）
    if (prev.online !== online) {
      await this.broadcastPush(
        online
          ? { title: "🟢 ESP32が接続しました", body: "トマト監視システムのESP32本体がサーバーに接続しました。" }
          : { title: "🔴 ESP32との通信が切断されました", body: "ESP32本体との接続が切れました。電源やWi-Fi環境を確認してください。" }
      );
    }
    return status;
  }

  // 定時データ受信のたびにlast_seenだけ更新（onlineフラグ自体は接続/切断イベントで管理）
  async touchEsp32LastSeen() {
    const status = await this.getEsp32Status();
    status.online = true;
    status.last_seen = nowUtcIso();
    await this.ctx.storage.put("esp32_status", status);
  }

  // 新設(Ver.11.9): capture/capture_sensor_onlyコマンド送信時に、対応するreport受信時の
  // 通知要否を記録する。次にreport/report_sensor_onlyを受信した時点で1回だけ消費する。
  async setPendingSensorNotify(notify, source) {
    await this.ctx.storage.put("pending_sensor_notify", { notify, source });
  }

  async consumePendingSensorNotify() {
    const pending = (await this.ctx.storage.get("pending_sensor_notify")) || DEFAULT_PENDING_NOTIFY;
    await this.ctx.storage.delete("pending_sensor_notify");
    return pending;
  }

  async insertLog(eventType, description, triggeredBy) {
    await this.env.DB.prepare(
      "INSERT INTO system_logs (event_type, description, triggered_by, created_at) VALUES (?, ?, ?, ?)"
    )
      .bind(eventType, description, triggeredBy, nowUtcIso())
      .run();
  }

  // ===================================================================
  // ESP32へのコマンド送信
  // ===================================================================
  sendToESP32(commandObj) {
    const sockets = this.ctx.getWebSockets("esp32");
    if (sockets.length === 0) {
      console.warn("[DO] ESP32未接続のためコマンド送信不可:", commandObj.command);
      this.ctx.waitUntil(
        this.insertLog(
          "error",
          `ESP32未接続のためコマンド送信不可: ${commandObj.command}`,
          "system"
        )
      );
      return false;
    }
    const payload = JSON.stringify(commandObj);
    for (const ws of sockets) {
      if (ws.readyState === WebSocket.OPEN) ws.send(payload);
    }
    return true;
  }

  // ===================================================================
  // Push通知（購読者全員へ配信、失効(410/404)は自動削除）
  // ===================================================================
  async broadcastPush(payloadObj) {
    // 新設(Ver.11.11): ユーザーが設定した時間帯はPush通知を送らない
    // （notify_quiet_start/end のどちらかが空文字列なら無効=常に送信）
    const settings = await this.getSettings();
    if (settings.notify_quiet_start && settings.notify_quiet_end) {
      const hhmm = osakaHHMM(new Date());
      if (inTimeRange(hhmm, settings.notify_quiet_start, settings.notify_quiet_end)) {
        console.log(`[Push] 通知静音時間帯(${settings.notify_quiet_start}-${settings.notify_quiet_end})のためスキップ:`, payloadObj.title);
        return;
      }
    }

    const { results } = await this.env.DB.prepare(
      "SELECT id, endpoint, p256dh, auth FROM push_subscriptions"
    ).all();

    for (const sub of results) {
      try {
        const result = await sendWebPush(sub, payloadObj, this.env);
        if (result.expired) {
          await this.env.DB.prepare("DELETE FROM push_subscriptions WHERE id = ?")
            .bind(sub.id)
            .run();
        }
      } catch (e) {
        console.error("[Push] 送信エラー:", e);
      }
    }
  }

  // ===================================================================
  // fetch: Workerからのリクエストをルーティング
  // ===================================================================
  async fetch(request) {
    const url = new URL(request.url);

    // 新設(Ver.11.8): ESP32が一度も接続していない状態でも定時Cron(Alarm)が
    // 必ず動き出すよう、あらゆるリクエストの入口でAlarmの存在を保証する。
    // （旧実装ではESP32のWS接続確立時にしかensureAlarmScheduled()を呼んでおらず、
    // 　ESP32が未接続のままだと定時撮影が永久に発火しないバグがあった）
    await this.ensureAlarmScheduled();

    if (url.pathname === "/ws") {
      return this.handleWebSocketUpgrade(request, url);
    }

    if (url.pathname === "/ws-dashboard") {
      return this.handleDashboardWebSocketUpgrade(request);
    }

    if (url.pathname.startsWith("/api/")) {
      return this.handleApi(request, url);
    }

    return new Response("Not found", { status: 404 });
  }

  // ===================================================================
  // ESP32 WebSocket接続（仕様書4-1節: keyクエリパラメータ認証）
  // ===================================================================
  async handleWebSocketUpgrade(request, url) {
    const key = url.searchParams.get("key");
    if (key !== this.env.ESP32_KEY) {
      return new Response("Unauthorized", { status: 401 });
    }
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected websocket", { status: 426 });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    // "esp32"タグを付けて後で取得できるようにする
    this.ctx.acceptWebSocket(server, ["esp32"]);

    // 新設(Ver.11.8): ESP32の実接続状態を記録し、ダッシュボードへ即座に通知する
    // （これまでダッシュボードは自分自身のWS接続の成否を「稼働中」と誤表示していたため、
    // 　ESP32が実際に未接続でも稼働中と表示されるバグがあった）
    await this.setEsp32Online(true);

    // 仕様書6-2-5節: 新規接続確立時にruntime_stateをリセット
    const rs = await this.getRuntimeState();
    rs.watering_in_progress = false;
    rs.watering_trigger = null;
    rs.current_step = null;
    rs.step_deadline = null;
    await this.saveRuntimeState(rs);
    await this.insertLog("reboot", "ESP32再接続によりruntime_stateをリセット", "esp32");

    // Cron/タイムアウト監視用アラームが止まっていないことを保証
    await this.ensureAlarmScheduled();

    return new Response(null, { status: 101, webSocket: client });
  }

  // ===================================================================
  // ダッシュボード（ブラウザ）向けWebSocket
  // フロントエンド全体（このWebSocketハンドシェイクを含む）はCloudflare Accessで保護される。
  // AccessのCookie(CF_Authorization)はWebSocketハンドシェイク時にも自動的に送信されるため、
  // Worker/DO側で追加の認証チェックは行わない。
  // ===================================================================
  async handleDashboardWebSocketUpgrade(request) {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected websocket", { status: 426 });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server, ["browser"]);
    return new Response(null, { status: 101, webSocket: client });
  }

  // newest_data更新のたびに、接続中の全ダッシュボードへ即座にプッシュ配信する
  broadcastToBrowsers(payloadObj) {
    const sockets = this.ctx.getWebSockets("browser");
    if (sockets.length === 0) return;
    const payload = JSON.stringify(payloadObj);
    for (const ws of sockets) {
      if (ws.readyState === WebSocket.OPEN) ws.send(payload);
    }
  }

  // ===================================================================
  // REST API（仕様書4-2節）
  // ===================================================================
  async handleApi(request, url) {
    const { pathname } = url;
    const method = request.method;
    const jsonHeaders = { "Content-Type": "application/json; charset=utf-8" };

    try {
      // --- GET /api/logs/newest ---
      if (pathname === "/api/logs/newest" && method === "GET") {
        const row = await this.env.DB.prepare("SELECT * FROM newest_data WHERE id = 1").first();
        return new Response(JSON.stringify(row || {}), {
          headers: { ...jsonHeaders, "Cache-Control": "no-store" },
        });
      }

      // --- GET /api/logs/past?date=YYYY-MM-DD ---
      if (pathname === "/api/logs/past" && method === "GET") {
        const dateParam = url.searchParams.get("date"); // YYYY-MM-DD
        if (!dateParam || !/^\d{4}-\d{2}-\d{2}$/.test(dateParam)) {
          return new Response(JSON.stringify({ error: "date パラメータが不正です" }), {
            status: 400,
            headers: { ...jsonHeaders, "Cache-Control": "no-store" },
          });
        }
        // created_at はUTC保存のため、+9時間(大阪時間)に変換してから日付比較する
        const { results } = await this.env.DB.prepare(
          `SELECT * FROM data
           WHERE strftime('%Y-%m-%d', datetime(created_at, '+9 hours')) = ?1
           ORDER BY created_at ASC`
        )
          .bind(dateParam)
          .all();

        const headers = { ...jsonHeaders };
        // 今日以前のデータは長期キャッシュ可、当日分は更新され続けるためキャッシュしない（仕様書4-2節）
        headers["Cache-Control"] =
          dateParam.replace(/-/g, "") < osakaDateStr() ? "public, max-age=31536000, immutable" : "no-store";
        return new Response(JSON.stringify(results), { headers });
      }

      // --- GET /api/images?file=filename.jpg ---
      if (pathname === "/api/images" && method === "GET") {
        const file = url.searchParams.get("file") || "";
        if (!IMAGE_FILENAME_REGEX.test(file)) {
          return new Response(JSON.stringify({ error: "不正なファイル名です" }), {
            status: 400,
            headers: { ...jsonHeaders, "Cache-Control": "no-store" },
          });
        }
        const obj = await this.env.IMAGES.get(file);
        if (!obj) return new Response("Not found", { status: 404 });
        return new Response(obj.body, {
          headers: {
            "Content-Type": "image/jpeg",
            // ファイル名(タイムスタンプ)と内容が1:1で不変のため長期キャッシュ+immutable可
            "Cache-Control": "public, max-age=31536000, immutable",
          },
        });
      }

      // --- GET /api/images/newest ---
      if (pathname === "/api/images/newest" && method === "GET") {
        const row = await this.env.DB.prepare(
          "SELECT image_url FROM data WHERE image_url != '' ORDER BY created_at DESC LIMIT 1"
        ).first();
        if (!row || !row.image_url) return new Response("Not found", { status: 404 });
        const obj = await this.env.IMAGES.get(row.image_url);
        if (!obj) return new Response("Not found", { status: 404 });
        return new Response(obj.body, {
          // "最新"の中身は時間とともに変わるためキャッシュしない
          headers: { "Content-Type": "image/jpeg", "Cache-Control": "no-store" },
        });
      }

      // --- GET /api/settings ---
      if (pathname === "/api/settings" && method === "GET") {
        const settings = await this.getSettings();
        return new Response(JSON.stringify(settings), {
          headers: { ...jsonHeaders, "Cache-Control": "no-store" },
        });
      }

      // --- POST /api/settings ---
      if (pathname === "/api/settings" && method === "POST") {
        const body = await request.json();

        // 仕様書4-2節: 散水秒数の上限120秒バリデーション（フェイルセーフ）
        for (const key of ["schedule_water_sec", "default_water_sec"]) {
          if (key in body && (body[key] <= 0 || body[key] > 120)) {
            return new Response(
              JSON.stringify({ error: `${key} は1〜120の範囲で指定してください` }),
              { status: 400, headers: jsonHeaders }
            );
          }
        }

        // 新設(Ver.11.8): sensor_schedule_times は {time, capture} 形式で正規化して保存する
        if ("sensor_schedule_times" in body) {
          const normalized = normalizeSensorScheduleTimes(body.sensor_schedule_times);
          if (normalized.length !== (body.sensor_schedule_times || []).length) {
            return new Response(
              JSON.stringify({ error: "sensor_schedule_times の形式が不正です（HH:MM形式で指定してください）" }),
              { status: 400, headers: jsonHeaders }
            );
          }
          body.sensor_schedule_times = normalized;
        }

        // 新設(Ver.11.11): CPU過熱しきい値・クールダウンのバリデーション
        if ("cpu_temp_warning_threshold" in body) {
          const v = body.cpu_temp_warning_threshold;
          if (typeof v !== "number" || v < 40 || v > 120) {
            return new Response(
              JSON.stringify({ error: "cpu_temp_warning_threshold は40〜120の範囲で指定してください" }),
              { status: 400, headers: jsonHeaders }
            );
          }
        }
        if ("cpu_temp_warning_cooldown_min" in body) {
          const v = body.cpu_temp_warning_cooldown_min;
          if (typeof v !== "number" || v < 0) {
            return new Response(
              JSON.stringify({ error: "cpu_temp_warning_cooldown_min は0以上で指定してください" }),
              { status: 400, headers: jsonHeaders }
            );
          }
        }

        // 新設(Ver.11.11): 通知静音時間帯（空文字列=無効、それ以外はHH:MM形式）
        for (const key of ["notify_quiet_start", "notify_quiet_end"]) {
          if (key in body && body[key] !== "" && !/^\d{2}:\d{2}$/.test(body[key])) {
            return new Response(
              JSON.stringify({ error: `${key} はHH:MM形式、または無効化する場合は空文字列で指定してください` }),
              { status: 400, headers: jsonHeaders }
            );
          }
        }
        // 片方だけ設定されている状態を防ぐ（両方空 or 両方指定のどちらかにする）
        {
          const current0 = await this.getSettings();
          const nextStart = "notify_quiet_start" in body ? body.notify_quiet_start : current0.notify_quiet_start;
          const nextEnd = "notify_quiet_end" in body ? body.notify_quiet_end : current0.notify_quiet_end;
          if (!!nextStart !== !!nextEnd) {
            return new Response(
              JSON.stringify({ error: "notify_quiet_start と notify_quiet_end は両方設定するか、両方空にしてください" }),
              { status: 400, headers: jsonHeaders }
            );
          }
        }

        // 新設: 警告しきい値は緊急散水しきい値より高い値でなければ意味をなさないため検証する
        const current = await this.getSettings();
        const nextWarn = body.moisture_warning_threshold ?? current.moisture_warning_threshold;
        const nextEmergency = body.moisture_threshold ?? current.moisture_threshold;
        if (nextWarn <= nextEmergency) {
          return new Response(
            JSON.stringify({
              error: "警告しきい値(moisture_warning_threshold)は緊急散水しきい値(moisture_threshold)より大きい値にしてください",
            }),
            { status: 400, headers: jsonHeaders }
          );
        }

        const updated = { ...current, ...body };
        await this.saveSettings(updated);
        await this.insertLog("update_settings", "設定を更新しました", "user");
        return new Response(JSON.stringify(updated), { headers: jsonHeaders });
      }

      // --- POST /api/water (手動散水) ---
      if (pathname === "/api/water" && method === "POST") {
        const rs = await this.getRuntimeState();
        if (rs.watering_in_progress) {
          return new Response(JSON.stringify({ error: "既に散水処理が実行中です" }), {
            status: 409,
            headers: jsonHeaders,
          });
        }
        const settings = await this.getSettings();
        this.ctx.waitUntil(this.startWateringSequence("manual", settings.default_water_sec));
        return new Response(JSON.stringify({ status: "accepted" }), {
          status: 202,
          headers: jsonHeaders,
        });
      }

      // --- POST /api/water/stop (緊急停止・新設) ---
      if (pathname === "/api/water/stop" && method === "POST") {
        const rs = await this.getRuntimeState();
        if (!rs.watering_in_progress) {
          return new Response(JSON.stringify({ status: "not_running" }), { headers: jsonHeaders });
        }
        this.sendToESP32({ command: "stop" });
        await this.insertLog("manual_water", "ユーザーによる緊急停止", "user");
        await this.resetRuntimeState();
        await this.broadcastPush({
          title: "🚨 散水を緊急停止しました",
          body: "ユーザー操作により散水処理を停止しました。",
        });
        return new Response(JSON.stringify({ status: "stopped" }), { headers: jsonHeaders });
      }

      // --- GET /api/status（新設・ESP32のオンライン状態・散水状態の初期取得用） ---
      if (pathname === "/api/status" && method === "GET") {
        const esp32 = await this.getEsp32Status();
        const rs = await this.getRuntimeState();
        return new Response(
          JSON.stringify({
            esp32_online: esp32.online,
            esp32_last_seen: esp32.last_seen,
            watering_in_progress: rs.watering_in_progress,
            watering_trigger: rs.watering_trigger,
            background_loop_enabled: this.isBackgroundLoopEnabled(),
          }),
          { headers: { ...jsonHeaders, "Cache-Control": "no-store" } }
        );
      }

      // --- POST /api/capture/now（新設・即時撮影） ---
      if (pathname === "/api/capture/now" && method === "POST") {
        await this.setPendingSensorNotify(true, "manual"); // 手動操作は常に通知する
        const ok = this.sendToESP32({ command: "capture" });
        if (ok) await this.insertLog("manual_capture", "ユーザーによる即時撮影", "user");
        return new Response(
          JSON.stringify(ok ? { status: "sent" } : { status: "esp32_offline", error: "ESP32が未接続です" }),
          { status: ok ? 202 : 503, headers: jsonHeaders }
        );
      }

      // --- POST /api/sensor/now（新設・即時センサー取得） ---
      if (pathname === "/api/sensor/now" && method === "POST") {
        await this.setPendingSensorNotify(true, "manual"); // 手動操作は常に通知する
        const ok = this.sendToESP32({ command: "capture_sensor_only" });
        if (ok) await this.insertLog("manual_capture", "ユーザーによる即時センサー取得", "user");
        return new Response(
          JSON.stringify(ok ? { status: "sent" } : { status: "esp32_offline", error: "ESP32が未接続です" }),
          { status: ok ? 202 : 503, headers: jsonHeaders }
        );
      }

      // --- POST /api/reboot ---
      if (pathname === "/api/reboot" && method === "POST") {
        const ok = this.sendToESP32({ command: "reboot" });
        await this.insertLog("reboot", "ユーザーによる遠隔再起動", "user");
        return new Response(JSON.stringify({ status: ok ? "sent" : "esp32_offline" }), {
          headers: jsonHeaders,
        });
      }

      // --- POST /api/subscribe-push ---
      if (pathname === "/api/subscribe-push" && method === "POST") {
        const body = await request.json();
        const { endpoint, keys } = body;
        if (!endpoint || !keys?.p256dh || !keys?.auth) {
          return new Response(JSON.stringify({ error: "購読情報が不正です" }), {
            status: 400,
            headers: jsonHeaders,
          });
        }
        await this.env.DB.prepare(
          `INSERT INTO push_subscriptions (endpoint, p256dh, auth, created_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth`
        )
          .bind(endpoint, keys.p256dh, keys.auth, nowUtcIso())
          .run();
        return new Response(JSON.stringify({ status: "subscribed" }), { headers: jsonHeaders });
      }

      return new Response(JSON.stringify({ error: "Not found" }), {
        status: 404,
        headers: jsonHeaders,
      });
    } catch (e) {
      console.error("[API] エラー:", e);
      return new Response(JSON.stringify({ error: String(e) }), {
        status: 500,
        headers: jsonHeaders,
      });
    }
  }

  // ===================================================================
  // 散水シーケンス（仕様書6-2-2節: 排他制御付き）
  // ===================================================================
  async startWateringSequence(trigger, waterSec) {
    const rs = await this.getRuntimeState();
    if (rs.watering_in_progress) {
      await this.insertLog("error", "多重発動防止によりスキップ", "system");
      return;
    }

    rs.watering_in_progress = true;
    rs.watering_trigger = trigger;
    rs.current_step = "before";
    rs.step_deadline = Date.now() + STEP_TIMEOUT_MS;
    rs.pending_water_sec = waterSec;
    await this.saveRuntimeState(rs);

    this.broadcastToBrowsers({ type: "watering_status", in_progress: true, trigger });
    this.sendToESP32({ command: "capture_before_water" });
    await this.scheduleNextAlarm();
  }

  // シーケンス完了・中断時の後始末（6-2-2-6節: finally相当）
  async resetRuntimeState() {
    const rs = await this.getRuntimeState();
    rs.watering_in_progress = false;
    rs.watering_trigger = null;
    rs.current_step = null;
    rs.step_deadline = null;
    rs.pending_water_sec = null;
    await this.saveRuntimeState(rs);
    this.broadcastToBrowsers({ type: "watering_status", in_progress: false, trigger: null });
  }

  // ===================================================================
  // ESP32からのWebSocketメッセージ処理（Hibernation API）
  // ===================================================================
  async webSocketMessage(ws, message) {
    let data;
    try {
      data = JSON.parse(typeof message === "string" ? message : new TextDecoder().decode(message));
    } catch (e) {
      console.error("[WS] JSON parse error", e);
      return;
    }

    const type = data.type;

    // 新設(Ver.11.8): メッセージ受信のたびにESP32の最終通信時刻を更新
    await this.touchEsp32LastSeen();

    if (type === "report") {
      await this.handleSensorReport(data, "");
    } else if (type === "report_sensor_only") {
      // 仕様書6-2-7節(v11.4新設): 夜間・画像なし
      await this.handleSensorReport(data, null);
    } else if (type === "report_before") {
      await this.handleReportBefore(data);
    } else if (type === "report_after") {
      await this.handleReportAfter(data);
    } else if (type === "status") {
      await this.handleStatus(data.flag);
    } else {
      console.warn("[WS] 未知のtype:", type);
    }
  }

  async webSocketClose(ws, code, reason, wasClean) {
    console.log(`[WS] 切断: code=${code} reason=${reason}`);
    // 新設(Ver.11.8): ESP32側の接続が切れた場合のみオンライン状態をfalseにする
    // （ダッシュボード用ブラウザWSの切断はESP32のオンライン状態に影響させない）
    const tags = this.ctx.getTags(ws);
    if (tags.includes("esp32")) {
      await this.setEsp32Online(false);
    }
    // フェイルセーフ本体はESP32側で完結しているため、DO側は次回接続時のリセット(6-2-5)に委ねる
  }

  async webSocketError(ws, error) {
    console.error("[WS] エラー:", error);
    const tags = this.ctx.getTags(ws);
    if (tags.includes("esp32")) {
      await this.setEsp32Online(false);
    }
  }

  // ===================================================================
  // 定時データ受信処理（report / report_sensor_only 共通）
  // nightMarker = "" -> 画像あり通常フロー（R2保存）
  //             = null -> 夜間・画像なし（image_urlは空文字列）
  // ===================================================================
  async handleSensorReport(data, nightMarker) {
    const { temp, hum, moisture } = data;
    const nowIso = nowUtcIso();

    // 新設(Ver.11.10): ESP32が実測できたか(フォールバック値でないか)のフラグ。
    // 未送信の古いファームウェアとの互換のため、フィールドが無ければ「実測」扱いにする。
    const tempHumOk = data.temp_hum_ok !== false ? 1 : 0;
    const moistureOk = data.moisture_ok !== false ? 1 : 0;
    // 新設(Ver.11.11): ESP32内蔵CPU温度センサーの値（未送信の古いファームウェアではnull）
    const cpuTemp = typeof data.cpu_temp === "number" ? data.cpu_temp : null;

    let imageUrl = "";
    if (nightMarker === null) {
      imageUrl = ""; // 夜間: 画像なし
    } else if (data.image) {
      const filename = `${osakaFilenameTimestamp()}.jpg`;
      await this.env.IMAGES.put(filename, base64ToUint8Array(data.image).buffer, {
        httpMetadata: { contentType: "image/jpeg" },
      });
      imageUrl = filename;
    }

    // newest_data 更新（UPSERT）
    await this.env.DB.prepare(
      `INSERT INTO newest_data (id, temp, hum, moisture, updated_at, temp_hum_ok, moisture_ok, cpu_temp)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET temp=excluded.temp, hum=excluded.hum,
         moisture=excluded.moisture, updated_at=excluded.updated_at,
         temp_hum_ok=excluded.temp_hum_ok, moisture_ok=excluded.moisture_ok,
         cpu_temp=excluded.cpu_temp`
    )
      .bind(temp, hum, moisture, nowIso, tempHumOk, moistureOk, cpuTemp)
      .run();

    // data 累積ログへ挿入
    await this.env.DB.prepare(
      "INSERT INTO data (temp, hum, moisture, image_url, created_at, temp_hum_ok, moisture_ok, cpu_temp) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    )
      .bind(temp, hum, moisture, imageUrl, nowIso, tempHumOk, moistureOk, cpuTemp)
      .run();

    // ダッシュボードへ即時プッシュ配信（新設: ポーリングではなくWSSで更新）
    this.broadcastToBrowsers({
      type: "sensor_update",
      temp,
      hum,
      moisture,
      cpu_temp: cpuTemp,
      updated_at: nowIso,
      has_image: imageUrl !== "",
      temp_hum_ok: !!tempHumOk,
      moisture_ok: !!moistureOk,
    });

    // 新設(Ver.11.9): この測定が定時/手動どちらの発端だったかに応じて記録しておいた
    // 通知要否(pending_sensor_notify)を消費し、ONであれば測定値をPush通知する。
    const pending = await this.consumePendingSensorNotify();
    if (pending && pending.notify) {
      await this.broadcastPush({
        title: "🌡️ センサー測定値",
        body: `気温 ${tempHumOk ? temp + "℃" : "取得失敗"} / 湿度 ${
          tempHumOk ? hum + "%" : "取得失敗"
        } / 土壌水分 ${moistureOk ? moisture + "%" : "取得失敗"}`,
      });
    }

    // 乾燥警告判定・緊急散水判定は、土壌水分センサーが実際に読み取れている場合のみ行う
    // （未接続時のフォールバック値(100%)で誤って安全側に倒れているだけなので、
    // 　このガードが無くても実害はないが、意図を明確にするため明示的にスキップする）
    if (moistureOk) {
      // 乾燥警告判定（新設: 緊急散水の前段階でPush通知、6-2-4-2節）
      await this.checkMoistureWarning(moisture);

      // 緊急散水判定（仕様書6-2-4節）
      await this.checkEmergencyWatering(moisture);
    }

    // 新設(Ver.11.11): CPU過熱警告判定
    if (cpuTemp !== null) {
      await this.checkCpuTempWarning(cpuTemp);
    }
  }

  // 新設(Ver.11.11): CPU過熱警告。しきい値・クールダウンともユーザー設定可能。
  async checkCpuTempWarning(cpuTemp) {
    if (cpuTemp === undefined || cpuTemp === null || Number.isNaN(cpuTemp)) return;

    const settings = await this.getSettings();
    const threshold = settings.cpu_temp_warning_threshold ?? 80.0;
    if (cpuTemp < threshold) return;

    const rs = await this.getRuntimeState();
    if (rs.last_cpu_warning_at) {
      const cooldownMs = (settings.cpu_temp_warning_cooldown_min ?? 30) * 60 * 1000;
      const elapsed = Date.now() - new Date(rs.last_cpu_warning_at).getTime();
      if (elapsed < cooldownMs) return;
    }

    rs.last_cpu_warning_at = new Date().toISOString();
    await this.saveRuntimeState(rs);

    await this.broadcastPush({
      title: "🔥 ESP32のCPU温度が高くなっています",
      body: `CPU温度が${cpuTemp.toFixed(1)}℃に達しました（しきい値: ${threshold}℃）。設置場所の風通し等を確認してください。`,
    });
    await this.insertLog(
      "error",
      `CPU温度上昇(${cpuTemp.toFixed(1)}℃, しきい値${threshold}℃)により警告通知を送信`,
      "system"
    );
  }

  // 乾燥警告: moisture_threshold（緊急散水ライン）より高いが
  // moisture_warning_threshold（警告ライン）を下回った場合に、緊急散水の前段階として通知する。
  // 緊急散水ライン以下の場合はcheckEmergencyWatering側でより緊急度の高い通知を出すため、
  // 二重通知を避けるためにここでは何もしない。
  async checkMoistureWarning(moisture) {
    const settings = await this.getSettings();

    if (moisture >= settings.moisture_warning_threshold) return;
    if (moisture < settings.moisture_threshold) return; // 緊急側に譲る

    const rs = await this.getRuntimeState();
    if (rs.last_warning_at) {
      const cooldownMs = (settings.warning_cooldown_min ?? 180) * 60 * 1000;
      const elapsed = Date.now() - new Date(rs.last_warning_at).getTime();
      if (elapsed < cooldownMs) return;
    }

    rs.last_warning_at = new Date().toISOString();
    await this.saveRuntimeState(rs);

    await this.broadcastPush({
      title: "🌱 土壌がやや乾燥ぎみです",
      body: `土壌水分量が${moisture}%まで低下しました。このまま下がり続けると緊急散水が実行されます。`,
    });
    await this.insertLog(
      "moisture_warning",
      `土壌水分量低下(${moisture}%)により警告通知を送信`,
      "system"
    );
  }

  async checkEmergencyWatering(moisture) {
    const settings = await this.getSettings();
    if (moisture >= settings.moisture_threshold) return;

    if (!settings.auto_watering_enabled) return; // 展示運用中は発動しない(2-4節)

    const rs = await this.getRuntimeState();
    if (rs.watering_in_progress) return;

    if (rs.last_emergency_water_at) {
      const cooldownMs = settings.emergency_cooldown_min * 60 * 1000;
      const elapsed = Date.now() - new Date(rs.last_emergency_water_at).getTime();
      if (elapsed < cooldownMs) return;
    }

    rs.last_emergency_water_at = new Date().toISOString();
    await this.saveRuntimeState(rs);

    await this.broadcastPush({
      title: "⚠️ 水分量が低下しています",
      body: `土壌水分量が${moisture}%まで低下したため緊急散水を実行します。`,
    });
    await this.insertLog(
      "emergency_water",
      `土壌水分量低下(${moisture}%)により緊急散水を発動`,
      "system"
    );
    await this.startWateringSequence("emergency", settings.default_water_sec);
  }

  // 散水前画像受信 -> R2保存 & Push「散水開始」-> waterコマンド送信
  async handleReportBefore(data) {
    const rs = await this.getRuntimeState();
    const filename = `${osakaFilenameTimestamp()}_before.jpg`;
    if (data.image) {
      await this.env.IMAGES.put(filename, base64ToUint8Array(data.image).buffer, {
        httpMetadata: { contentType: "image/jpeg" },
      });
    }

    await this.broadcastPush({
      title: "💧 散水を開始します",
      body: "トマトへの散水シーケンスを開始しました。",
      image: `/api/images?file=${filename}`,
    });

    rs.current_step = "water";
    rs.step_deadline = Date.now() + STEP_TIMEOUT_MS;
    await this.saveRuntimeState(rs);

    this.sendToESP32({ command: "water", sec: rs.pending_water_sec });
    await this.scheduleNextAlarm();
  }

  // 散水後画像受信 -> R2保存 & Push「散水完了」-> ログ記録 -> state reset
  async handleReportAfter(data) {
    const filename = `${osakaFilenameTimestamp()}_after.jpg`;
    if (data.image) {
      await this.env.IMAGES.put(filename, base64ToUint8Array(data.image).buffer, {
        httpMetadata: { contentType: "image/jpeg" },
      });
    }

    const rs = await this.getRuntimeState();
    const trigger = rs.watering_trigger || "unknown";
    const eventTypeMap = { manual: "manual_water", sched: "sched_water", emergency: "emergency_water" };

    await this.broadcastPush({
      title: "✅ 散水が完了しました",
      body: "トマトへの散水が完了しました。",
      image: `/api/images?file=${filename}`,
    });

    await this.insertLog(
      eventTypeMap[trigger] || "manual_water",
      `散水シーケンス完了 (trigger=${trigger})`,
      trigger === "emergency" || trigger === "sched" ? "system" : "user"
    );

    await this.resetRuntimeState();
  }

  // ESP32からのstatus応答処理（doing/success/error/stopped）
  async handleStatus(flag) {
    const rs = await this.getRuntimeState();

    if (flag === "success" && rs.current_step === "water") {
      rs.current_step = "after";
      rs.step_deadline = Date.now() + STEP_TIMEOUT_MS;
      await this.saveRuntimeState(rs);
      this.sendToESP32({ command: "capture_after_water" });
      await this.scheduleNextAlarm();
      return;
    }

    if (flag === "error" || flag === "stopped") {
      const trigger = rs.watering_trigger;
      if (rs.watering_in_progress) {
        await this.insertLog(
          "error",
          `散水処理が中断されました (flag=${flag}, trigger=${trigger})`,
          flag === "stopped" ? "user" : "esp32"
        );
        if (flag === "error") {
          await this.broadcastPush({
            title: "⚠️ 散水処理でエラーが発生しました",
            body: "ESP32からエラー応答を受信したため処理を中断しました。",
          });
        }
        await this.resetRuntimeState();
      }
    }
    // flag === "doing" は特に処理不要（進行中の通知のみ）
  }

  // ===================================================================
  // Alarm: 1分周期Cron相当（仕様書6-2-1節）＋ タイムアウト監視（6-2-3節）
  // ===================================================================
  async alarm(alarmInfo) {
    // ビルド変数 BACKGROUND_LOOP_ENABLED=false の場合は定時処理(撮影/センサー/散水)を行わない。
    // 散水シーケンス実行中のタイムアウト監視のみ継続する（安全確保のため）。
    if (!this.isBackgroundLoopEnabled()) {
      await this.checkStepTimeout();
      await this.scheduleNextAlarm();
      return;
    }

    const now = new Date();
    const settings = await this.getSettings();
    const hhmm = osakaHHMM(now);

    // --- 定時撮影 / 定時センサー取得（v11.4: 夜間はセンサーのみ、v11.8: 時刻ごとの撮影ON/OFF設定、v11.9: 通知ON/OFF設定に対応） ---
    const matchedEntry = settings.sensor_schedule_times.find((t) => t.time === hhmm);
    if (matchedEntry) {
      const isNight = inTimeRange(
        hhmm,
        settings.night_no_capture_start,
        settings.night_no_capture_end
      );
      // 夜間は常にセンサーのみ。夜間でなければ、その時刻の設定(capture)に従う
      const doCapture = matchedEntry.capture && !isNight;
      // 新設(Ver.11.9): この時刻の測定結果を受信した際にPush通知するかどうかを記録しておく
      await this.setPendingSensorNotify(matchedEntry.notify !== false, "scheduled");
      this.sendToESP32({ command: doCapture ? "capture" : "capture_sensor_only" });
    }

    // --- 定時散水 ---
    if (settings.auto_watering_enabled && hhmm === settings.schedule_water_time) {
      await this.startWateringSequence("sched", settings.schedule_water_sec);
    }

    // --- タイムアウト監視 ---
    await this.checkStepTimeout();

    await this.scheduleNextAlarm();
  }

  // 仕様書6-2-3節: 各ステップ30秒無応答でタイムアウト
  async checkStepTimeout() {
    const rs = await this.getRuntimeState();
    if (!rs.watering_in_progress || !rs.step_deadline) return;
    if (Date.now() < rs.step_deadline) return;

    await this.insertLog(
      "error",
      `散水処理がタイムアウトしました (step=${rs.current_step}, trigger=${rs.watering_trigger})`,
      "system"
    );
    await this.broadcastPush({
      title: "⚠️ 散水処理でエラーが発生しました",
      body: `ステップ「${rs.current_step}」でESP32からの応答がタイムアウトしました。`,
    });
    // water送信後のタイムアウトはESP32側フェイルセーフに委ね、DO側は次回定時データで再判定（6-2-3節）
    await this.resetRuntimeState();
  }

  // 次回alarmを「次の分境界」と「ステップタイムアウト期限」のうち早い方に設定
  // 背景ループ(1分周期Alarm)の有効/無効。ビルド変数/Worker変数 BACKGROUND_LOOP_ENABLED で制御。
  // "false" / "0" / "off" / "no" / "disabled" のいずれかで無効。未設定なら有効。
  isBackgroundLoopEnabled() {
    const v = String(this.env.BACKGROUND_LOOP_ENABLED ?? "true").trim().toLowerCase();
    return !["false", "0", "off", "no", "disabled"].includes(v);
  }

  async ensureAlarmScheduled() {
    if (!this.isBackgroundLoopEnabled()) {
      // 無効時: 散水中でなければ残っているAlarmを削除（デプロイ後に変数を切り替えた場合の掃除）
      const rs = await this.getRuntimeState();
      if (!rs.watering_in_progress) await this.ctx.storage.deleteAlarm();
      return;
    }
    const current = await this.ctx.storage.getAlarm();
    if (current === null) {
      await this.scheduleNextAlarm();
    }
  }

  async scheduleNextAlarm() {
    const rs = await this.getRuntimeState();

    if (!this.isBackgroundLoopEnabled()) {
      // 無効時は「散水中のステップタイムアウト監視」用の単発Alarmのみ設定
      if (rs.watering_in_progress && rs.step_deadline) {
        await this.ctx.storage.setAlarm(Math.max(rs.step_deadline + 1000, Date.now() + 1000));
      } else {
        await this.ctx.storage.deleteAlarm();
      }
      return;
    }

    const now = Date.now();
    const nextMinuteBoundary = Math.ceil((now + 1) / 60000) * 60000;
    let next = nextMinuteBoundary;
    if (rs.watering_in_progress && rs.step_deadline && rs.step_deadline < next) {
      next = rs.step_deadline + 1000; // タイムアウト検知を少し余裕を持って実行
    }

    await this.ctx.storage.setAlarm(next);
  }
}
