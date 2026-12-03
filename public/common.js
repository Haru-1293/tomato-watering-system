// =====================================================================
// 共通ユーティリティ（全画面で読み込む）
// =====================================================================

// scripts/generate-vapid-keys.js の出力(VAPID_PUBLIC_KEY)をここに設定してください
const VAPID_PUBLIC_KEY = "BIvjb-GSMEAcd_U67p0oDc7Va6sRrjeyQxzj2qJTCp_-qus5oaMe37QMbfpfghU91X0C5w0zinSiDEUfhqgBbNE";

function toast(message, isError = false) {
  const area = document.getElementById("toast-area");
  if (!area) return;
  const el = document.createElement("div");
  el.className = "toast" + (isError ? " error" : "");
  el.textContent = message;
  area.appendChild(el);
  setTimeout(() => el.remove(), 4200);
}

async function apiFetch(path, options = {}) {
  const res = await fetch(path, {
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options,
  });
  if (!res.ok) {
    let msg = `エラー (HTTP ${res.status})`;
    try {
      const body = await res.json();
      if (body?.error) msg = body.error;
    } catch (_) {}
    throw new Error(msg);
  }
  const ct = res.headers.get("content-type") || "";
  return ct.includes("application/json") ? res.json() : res;
}

function urlBase64ToUint8Array(base64String) {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const rawData = atob(base64);
  return Uint8Array.from([...rawData].map((c) => c.charCodeAt(0)));
}

// 「通知を受け取る」ボタンから呼び出す
async function enablePushNotifications(buttonEl) {
  if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
    toast("このブラウザはPush通知に対応していません", true);
    return;
  }
  try {
    const permission = await Notification.requestPermission();
    if (permission !== "granted") {
      toast("通知が許可されませんでした");
      return;
    }
    const reg = await navigator.serviceWorker.register("/sw.js");
    await navigator.serviceWorker.ready;

    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC_KEY),
      });
    }

    await apiFetch("/api/subscribe-push", {
      method: "POST",
      body: JSON.stringify(sub.toJSON()),
    });

    toast("通知を有効にしました 🔔");
    if (buttonEl) {
      buttonEl.textContent = "✅ 通知が有効です";
      buttonEl.disabled = true;
    }
  } catch (e) {
    console.error(e);
    toast("通知の設定に失敗しました: " + e.message, true);
  }
}

// 日時表示ヘルパー（UTC ISO文字列 -> 大阪時間の表示用文字列）
function formatOsakaDateTime(utcIsoStr) {
  if (!utcIsoStr) return "--";
  const d = new Date(utcIsoStr);
  const t = new Date(d.getTime() + 9 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${t.getUTCFullYear()}/${pad(t.getUTCMonth() + 1)}/${pad(t.getUTCDate())} ${pad(
    t.getUTCHours()
  )}:${pad(t.getUTCMinutes())}`;
}
