// =====================================================================
// 共通ヘルパー関数（時刻変換・エンコード等）
// 仕様書 4-3節: DO内部はUTC保持、設定値(HH:MM)は大阪時間(UTC+9固定)として解釈
// =====================================================================

export function pad2(n) {
  return String(n).padStart(2, "0");
}

// UTC Dateを大阪時間(UTC+9固定・DST非導入)の各要素に変換
export function osakaParts(date = new Date()) {
  const t = new Date(date.getTime() + 9 * 3600 * 1000);
  return {
    year: t.getUTCFullYear(),
    month: t.getUTCMonth() + 1,
    day: t.getUTCDate(),
    hour: t.getUTCHours(),
    minute: t.getUTCMinutes(),
  };
}

// "HH:MM" (大阪時間)
export function osakaHHMM(date = new Date()) {
  const p = osakaParts(date);
  return `${pad2(p.hour)}:${pad2(p.minute)}`;
}

// "YYYYMMDD" (大阪時間)
export function osakaDateStr(date = new Date()) {
  const p = osakaParts(date);
  return `${p.year}${pad2(p.month)}${pad2(p.day)}`;
}

// "YYYYMMDD_HHMM" (大阪時間・R2ファイル名用、仕様書3-2節)
export function osakaFilenameTimestamp(date = new Date()) {
  const p = osakaParts(date);
  return `${p.year}${pad2(p.month)}${pad2(p.day)}_${pad2(p.hour)}${pad2(p.minute)}`;
}

// UTC ISO8601文字列（D1保存用、仕様書4-3節）
export function nowUtcIso() {
  return new Date().toISOString();
}

// "HH:MM" が範囲[start, end)内か判定（日付をまたぐ範囲にも対応）
// 例: inTimeRange("23:30", "21:00", "05:00") -> true
export function inTimeRange(hhmm, start, end) {
  if (!start || !end) return false;
  if (start <= end) {
    return hhmm >= start && hhmm < end;
  }
  // 日付をまたぐ場合（例: 21:00〜翌5:00）
  return hhmm >= start || hhmm < end;
}

// Base64(標準)文字列 -> Uint8Array （ESP32から届く画像データ用）
export function base64ToUint8Array(b64) {
  const binStr = atob(b64);
  const bytes = new Uint8Array(binStr.length);
  for (let i = 0; i < binStr.length; i++) {
    bytes[i] = binStr.charCodeAt(i);
  }
  return bytes;
}

// Uint8Array -> Base64URL文字列（Web Push暗号化用）
export function uint8ArrayToBase64Url(bytes) {
  let binStr = "";
  for (let i = 0; i < bytes.length; i++) {
    binStr += String.fromCharCode(bytes[i]);
  }
  return btoa(binStr).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// Base64URL文字列 -> Uint8Array
export function base64UrlToUint8Array(b64url) {
  let b64 = b64url.replace(/-/g, "+").replace(/_/g, "/");
  while (b64.length % 4 !== 0) b64 += "=";
  return base64ToUint8Array(b64);
}

export function strToBytes(str) {
  return new TextEncoder().encode(str);
}

export function concatBytes(...arrs) {
  const total = arrs.reduce((sum, a) => sum + a.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrs) {
    out.set(a, offset);
    offset += a.length;
  }
  return out;
}

// R2の file パラメータ検証用（仕様書4-2節 パストラバーサル対策）
export const IMAGE_FILENAME_REGEX = /^\d{8}_\d{4}(_before|_after)?\.jpg$/;
