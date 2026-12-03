// =====================================================================
// VAPID鍵ペア生成スクリプト（ローカルで一度だけ実行）
// 実行方法: node scripts/generate-vapid-keys.js
// Node.js 19以降（globalThis.cryptoが利用可能なバージョン）を推奨
// =====================================================================

const { webcrypto } = require("node:crypto");
const crypto = webcrypto;

function toBase64Url(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return Buffer.from(bin, "binary")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

async function main() {
  const keyPair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"]
  );

  // フロントエンド(PushManager.subscribe)・Authorizationヘッダー用の公開鍵
  // (raw 65byte 非圧縮ポイント -> base64url)
  const publicRaw = new Uint8Array(await crypto.subtle.exportKey("raw", keyPair.publicKey));
  const publicKeyBase64Url = toBase64Url(publicRaw);

  // Workers Secretに登録する秘密鍵（JWK形式のJSON文字列）
  const privateJwk = await crypto.subtle.exportKey("jwk", keyPair.privateKey);

  console.log("========================================================");
  console.log("VAPID_PUBLIC_KEY (フロントエンドJSに埋め込み・k=パラメータ用):");
  console.log(publicKeyBase64Url);
  console.log("");
  console.log("VAPID_PRIVATE_KEY_JWK (Workers Secretへ登録・そのままコピー):");
  console.log(JSON.stringify(privateJwk));
  console.log("========================================================");
  console.log("");
  console.log("登録コマンド例:");
  console.log('  npx wrangler secret put VAPID_PUBLIC_KEY');
  console.log('  npx wrangler secret put VAPID_PRIVATE_KEY_JWK');
  console.log('  npx wrangler secret put VAPID_SUBJECT   # 例: mailto:you@example.com');
  console.log('  npx wrangler secret put ESP32_KEY       # ESP32用の任意のランダム文字列');
}

main();
