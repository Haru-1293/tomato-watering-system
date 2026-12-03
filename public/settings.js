// =====================================================================
// 設定画面ロジック
// =====================================================================

function setTodayLabel() {
  const now = new Date();
  const osaka = new Date(now.getTime() + 9 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  document.getElementById("today-label").textContent =
    `${osaka.getUTCFullYear()}/${pad(osaka.getUTCMonth() + 1)}/${pad(osaka.getUTCDate())}`;
}

function addTimeRow(value = "", capture = true, notify = true) {
  const template = document.getElementById("time-row-template");
  const clone = template.content.cloneNode(true);
  const input = clone.querySelector(".sensor-time-input");
  input.value = value;
  clone.querySelector(".sensor-capture-input").checked = capture !== false;
  clone.querySelector(".sensor-notify-input").checked = notify !== false;
  clone.querySelector(".btn-remove-time").addEventListener("click", (e) => {
    e.target.closest(".time-row").remove();
  });
  document.getElementById("sensor-times-list").appendChild(clone);
}

function getSensorTimes() {
  return [...document.querySelectorAll(".time-row")]
    .map((row) => ({
      time: row.querySelector(".sensor-time-input").value,
      capture: row.querySelector(".sensor-capture-input").checked,
      notify: row.querySelector(".sensor-notify-input").checked,
    }))
    .filter((t) => t.time);
}

async function loadSettings() {
  try {
    const s = await apiFetch("/api/settings");

    document.getElementById("auto-watering-toggle").checked = !!s.auto_watering_enabled;

    document.getElementById("sensor-times-list").innerHTML = "";
    // 新設: 表示のたびに時刻順(HH:MM文字列の昇順)にソートする。
    // 新規追加した行はこのソート処理を経ないため、保存して画面を再読み込みするまでは
    // リストの末尾に残る（＝入力中に勝手に位置が飛ばない）。
    const normalizedTimes = (s.sensor_schedule_times || []).map((t) =>
      typeof t === "string" ? { time: t, capture: true, notify: true } : t
    );
    normalizedTimes.sort((a, b) => (a.time > b.time ? 1 : a.time < b.time ? -1 : 0));
    normalizedTimes.forEach((t) => addTimeRow(t.time, t.capture, t.notify));

    document.getElementById("night-start").value = s.night_no_capture_start || "21:00";
    document.getElementById("night-end").value = s.night_no_capture_end || "05:00";

    document.getElementById("schedule-water-time").value = s.schedule_water_time || "07:00";
    document.getElementById("schedule-water-sec").value = s.schedule_water_sec ?? 45;
    document.getElementById("default-water-sec").value = s.default_water_sec ?? 30;
    document.getElementById("moisture-warning-threshold").value = s.moisture_warning_threshold ?? 40;
    document.getElementById("warning-cooldown").value = s.warning_cooldown_min ?? 180;
    document.getElementById("moisture-threshold").value = s.moisture_threshold ?? 30;
    document.getElementById("emergency-cooldown").value = s.emergency_cooldown_min ?? 60;

    // 新設(Ver.11.11)
    document.getElementById("cpu-temp-threshold").value = s.cpu_temp_warning_threshold ?? 80;
    document.getElementById("cpu-temp-cooldown").value = s.cpu_temp_warning_cooldown_min ?? 30;
    document.getElementById("notify-quiet-start").value = s.notify_quiet_start || "";
    document.getElementById("notify-quiet-end").value = s.notify_quiet_end || "";
  } catch (e) {
    toast("設定の読み込みに失敗しました: " + e.message, true);
  }
}

document.getElementById("btn-add-time").addEventListener("click", () => addTimeRow());

document.getElementById("btn-save").addEventListener("click", async () => {
  const btn = document.getElementById("btn-save");
  const scheduleSec = Number(document.getElementById("schedule-water-sec").value);
  const defaultSec = Number(document.getElementById("default-water-sec").value);
  const warnThreshold = Number(document.getElementById("moisture-warning-threshold").value);
  const emergencyThreshold = Number(document.getElementById("moisture-threshold").value);

  if (scheduleSec <= 0 || scheduleSec > 120 || defaultSec <= 0 || defaultSec > 120) {
    toast("散水秒数は1〜120秒の範囲で指定してください", true);
    return;
  }
  if (warnThreshold <= emergencyThreshold) {
    toast("乾燥警告のしきい値は緊急散水のしきい値より高い値にしてください", true);
    return;
  }

  const quietStart = document.getElementById("notify-quiet-start").value;
  const quietEnd = document.getElementById("notify-quiet-end").value;
  if (!!quietStart !== !!quietEnd) {
    toast("通知オフの開始・終了は両方指定するか、両方空にしてください", true);
    return;
  }

  const payload = {
    auto_watering_enabled: document.getElementById("auto-watering-toggle").checked,
    sensor_schedule_times: getSensorTimes(),
    night_no_capture_start: document.getElementById("night-start").value,
    night_no_capture_end: document.getElementById("night-end").value,
    schedule_water_time: document.getElementById("schedule-water-time").value,
    schedule_water_sec: scheduleSec,
    default_water_sec: defaultSec,
    moisture_warning_threshold: warnThreshold,
    warning_cooldown_min: Number(document.getElementById("warning-cooldown").value),
    moisture_threshold: emergencyThreshold,
    emergency_cooldown_min: Number(document.getElementById("emergency-cooldown").value),
    cpu_temp_warning_threshold: Number(document.getElementById("cpu-temp-threshold").value),
    cpu_temp_warning_cooldown_min: Number(document.getElementById("cpu-temp-cooldown").value),
    notify_quiet_start: quietStart,
    notify_quiet_end: quietEnd,
  };

  btn.disabled = true;
  try {
    await apiFetch("/api/settings", { method: "POST", body: JSON.stringify(payload) });
    toast("設定を保存しました ✅");
  } catch (e) {
    toast(e.message, true);
  } finally {
    btn.disabled = false;
  }
});

document.getElementById("btn-reboot").addEventListener("click", async () => {
  if (!confirm("本当にESP32を再起動しますか？センサー・カメラ・散水が一時的に停止します。")) return;
  const btn = document.getElementById("btn-reboot");
  btn.disabled = true;
  try {
    const res = await apiFetch("/api/reboot", { method: "POST" });
    toast(res.status === "esp32_offline" ? "ESP32が未接続です" : "再起動コマンドを送信しました");
  } catch (e) {
    toast(e.message, true);
  } finally {
    setTimeout(() => (btn.disabled = false), 3000);
  }
});

setTodayLabel();
loadSettings();
