// =====================================================================
// ダッシュボード画面ロジック
// /ws-dashboard へWSS接続し、センサー値更新をリアルタイムに受信する。
// =====================================================================

let moistureThreshold = 30.0;
let moistureWarningThreshold = 40.0;
let ws = null;
let reconnectDelayMs = 1000;
let wateringInProgress = false;

function setTodayLabel() {
  const now = new Date();
  const osaka = new Date(now.getTime() + 9 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  document.getElementById("today-label").textContent =
    `${osaka.getUTCFullYear()}/${pad(osaka.getUTCMonth() + 1)}/${pad(osaka.getUTCDate())} 記録`;
}

async function loadSettingsOnce() {
  try {
    const s = await apiFetch("/api/settings");
    moistureThreshold = s.moisture_threshold ?? 30.0;
    moistureWarningThreshold = s.moisture_warning_threshold ?? 40.0;
  } catch (e) {
    console.warn("設定の取得に失敗:", e.message);
  }
}

function setMetric(id, value, unit, warnIfBelow = null, ok = true) {
  const el = document.getElementById(id);
  const valueEl = el.querySelector(".value");
  el.classList.remove("warn", "ok", "sensor-error");
  if (!ok) {
    // 新設(Ver.11.10): センサー未接続・読み取り失敗時は数値を表示せず明示する
    valueEl.innerHTML = `取得失敗<span class="unit"></span>`;
    el.classList.add("sensor-error");
    return;
  }
  valueEl.innerHTML = `${value}<span class="unit">${unit}</span>`;
  if (warnIfBelow !== null) {
    el.classList.add(value < warnIfBelow ? "warn" : "ok");
  }
}

// 土壌水分は「緊急」「警告」「正常」の3段階で表示する
function setMoistureMetric(value, ok = true) {
  const el = document.getElementById("metric-moisture");
  const valueEl = el.querySelector(".value");
  el.classList.remove("warn", "ok", "sensor-error");
  if (!ok) {
    // 新設(Ver.11.10): センサー未接続・読み取り失敗時は数値を表示せず明示する
    valueEl.innerHTML = `取得失敗<span class="unit"></span>`;
    el.classList.add("sensor-error");
    return;
  }
  valueEl.innerHTML = `${value}<span class="unit">%</span>`;
  if (value < moistureThreshold) {
    el.classList.add("warn");
  } else if (value < moistureWarningThreshold) {
    el.classList.add("warn");
  } else {
    el.classList.add("ok");
  }
}

function setConnStamp(state) {
  // state: "on" | "off" | "watering"
  // 注意(Ver.11.8): これは「ブラウザ〜サーバー間(/ws-dashboard)」の接続状態であり、
  // ESP32本体の接続状態とは別物。ESP32側は setEsp32Stamp() で管理する。
  const stamp = document.getElementById("conn-stamp");
  if (state === "watering") {
    stamp.textContent = "散水中";
    stamp.className = "stamp on";
  } else if (state === "on") {
    stamp.textContent = "サーバー接続中";
    stamp.className = "stamp on";
  } else {
    stamp.textContent = "未接続 / 停止中";
    stamp.className = "stamp off";
  }
}

// 新設(Ver.11.8): ESP32本体の実接続状態表示
function setEsp32Stamp(online, lastSeenIso) {
  const stamp = document.getElementById("esp32-stamp");
  const lastSeenEl = document.getElementById("esp32-last-seen");
  if (online) {
    stamp.textContent = "🟢 オンライン";
    stamp.className = "stamp on";
  } else {
    stamp.textContent = "🔴 オフライン";
    stamp.className = "stamp off";
  }
  lastSeenEl.textContent = lastSeenIso ? `（最終通信: ${formatOsakaDateTime(lastSeenIso)}）` : "";
}

async function loadEsp32StatusOnce() {
  try {
    const s = await apiFetch("/api/status");
    setEsp32Stamp(s.esp32_online, s.esp32_last_seen);
    wateringInProgress = !!s.watering_in_progress;
  } catch (e) {
    console.warn("ESP32状態の取得に失敗:", e.message);
  }
}

function applySensorUpdate(msg) {
  const tempHumOk = msg.temp_hum_ok !== false;
  const moistureOk = msg.moisture_ok !== false;
  setMetric("metric-temp", msg.temp, "℃", null, tempHumOk);
  setMetric("metric-hum", msg.hum, "%", null, tempHumOk);
  setMoistureMetric(msg.moisture, moistureOk);
  // 新設(Ver.11.11): CPU温度（内蔵センサーのため基本的には常に取得できる想定）
  const hasCpuTemp = msg.cpu_temp !== null && msg.cpu_temp !== undefined;
  setMetric("metric-cpu-temp", hasCpuTemp ? msg.cpu_temp : "--", "℃", null, hasCpuTemp);
  document.getElementById("updated-at").textContent = formatOsakaDateTime(msg.updated_at);
  setConnStamp(wateringInProgress ? "watering" : "on");
  if (msg.has_image) refreshPhoto();
}

// 初期表示用（WS接続が確立するまでの間、最後の値を1回だけ取得）
async function loadInitial() {
  try {
    const data = await apiFetch("/api/logs/newest");
    if (data && data.temp !== undefined) {
      const tempHumOk = data.temp_hum_ok !== 0 && data.temp_hum_ok !== false;
      const moistureOk = data.moisture_ok !== 0 && data.moisture_ok !== false;
      setMetric("metric-temp", data.temp, "℃", null, tempHumOk);
      setMetric("metric-hum", data.hum, "%", null, tempHumOk);
      setMoistureMetric(data.moisture, moistureOk);
      const hasCpuTemp = data.cpu_temp !== null && data.cpu_temp !== undefined;
      setMetric("metric-cpu-temp", hasCpuTemp ? data.cpu_temp : "--", "℃", null, hasCpuTemp);
      document.getElementById("updated-at").textContent = formatOsakaDateTime(data.updated_at);
    }
  } catch (e) {
    console.warn(e);
  }
}

function connectWebSocket() {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  ws = new WebSocket(`${proto}//${location.host}/ws-dashboard`);

  ws.addEventListener("open", () => {
    reconnectDelayMs = 1000;
    setConnStamp(wateringInProgress ? "watering" : "on");
  });

  ws.addEventListener("message", (event) => {
    try {
      const msg = JSON.parse(event.data);
      if (msg.type === "sensor_update") {
        applySensorUpdate(msg);
      } else if (msg.type === "watering_status") {
        wateringInProgress = msg.in_progress;
        setConnStamp(wateringInProgress ? "watering" : "on");
        if (msg.in_progress) toast("💧 散水処理を開始しました");
        else toast("散水処理が終了しました");
      } else if (msg.type === "esp32_status") {
        setEsp32Stamp(msg.online, msg.last_seen);
        toast(msg.online ? "🟢 ESP32が接続しました" : "🔴 ESP32が切断しました", !msg.online);
      }
    } catch (e) {
      console.error(e);
    }
  });

  ws.addEventListener("close", () => {
    setConnStamp("off");
    // 指数バックオフで再接続（最大15秒間隔）
    setTimeout(connectWebSocket, reconnectDelayMs);
    reconnectDelayMs = Math.min(reconnectDelayMs * 1.6, 15000);
  });

  ws.addEventListener("error", () => {
    ws.close();
  });
}

async function refreshPhoto() {
  const area = document.getElementById("photo-area");
  try {
    const res = await fetch(`/api/images/newest?t=${Date.now()}`);
    if (res.status === 404) {
      area.innerHTML = `<p class="hint">まだ画像がありません（夜間はセンサー値のみ取得されます）</p>`;
      return;
    }
    if (!res.ok) throw new Error("画像の取得に失敗しました");
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    area.innerHTML = `<img src="${url}" alt="最新のトマトの様子" style="width:100%; border-radius:3px; display:block;" />`;
  } catch (e) {
    area.innerHTML = `<p class="hint">画像を読み込めませんでした</p>`;
  }
}

document.getElementById("btn-water").addEventListener("click", async (e) => {
  const btn = e.currentTarget;
  btn.disabled = true;
  try {
    await apiFetch("/api/water", { method: "POST" });
    toast("散水処理を開始しました 💧");
  } catch (err) {
    toast(err.message, true);
  } finally {
    setTimeout(() => (btn.disabled = false), 3000);
  }
});

document.getElementById("btn-stop").addEventListener("click", async (e) => {
  const btn = e.currentTarget;
  btn.disabled = true;
  try {
    const res = await apiFetch("/api/water/stop", { method: "POST" });
    toast(res.status === "not_running" ? "現在、散水処理は実行されていません" : "緊急停止しました");
  } catch (err) {
    toast(err.message, true);
  } finally {
    setTimeout(() => (btn.disabled = false), 1500);
  }
});

document.getElementById("btn-capture-now").addEventListener("click", async (e) => {
  const btn = e.currentTarget;
  btn.disabled = true;
  try {
    await apiFetch("/api/capture/now", { method: "POST" });
    toast("即時撮影コマンドを送信しました 📷");
  } catch (err) {
    toast(err.message || "ESP32が未接続です", true);
  } finally {
    setTimeout(() => (btn.disabled = false), 3000);
  }
});

document.getElementById("btn-sensor-now").addEventListener("click", async (e) => {
  const btn = e.currentTarget;
  btn.disabled = true;
  try {
    await apiFetch("/api/sensor/now", { method: "POST" });
    toast("即時センサー取得コマンドを送信しました 🌡️");
  } catch (err) {
    toast(err.message || "ESP32が未接続です", true);
  } finally {
    setTimeout(() => (btn.disabled = false), 3000);
  }
});

document.getElementById("btn-push").addEventListener("click", (e) => {
  enablePushNotifications(e.currentTarget);
});

setTodayLabel();
loadSettingsOnce();
loadEsp32StatusOnce();
loadInitial();
refreshPhoto();
connectWebSocket();
