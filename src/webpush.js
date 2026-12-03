// =====================================================================
// Web Push 送信ユーティリティ
// RFC 8291 (Message Encryption for Web Push / aes128gcm) と
// RFC 8292 (VAPID) をWeb Crypto APIのみで実装（外部npmパッケージ不要）。
// 仕様書 4-1-3節: VAPID公開鍵はコード埋め込み、秘密鍵はWorkers Secretで管理。
// =====================================================================

import {
  base64UrlToUint8Array,
  uint8ArrayToBase64Url,
  strToBytes,
  concatBytes,
} from "./utils.js";

// ---------------------------------------------------------------------
// VAPID JWT (ES256) 生成
// ---------------------------------------------------------------------
async function createVapidJwt(audience, subject, privateKeyJwk) {
  const header = { typ: "JWT", alg: "ES256" };
  const payload = {
    aud: audience,
    exp: Math.floor(Date.now() / 1000) + 12 * 3600, // 12時間有効
    sub: subject, // 例: "mailto:you@example.com"
  };

  const encHeader = uint8ArrayToBase64Url(strToBytes(JSON.stringify(header)));
  const encPayload = uint8ArrayToBase64Url(strToBytes(JSON.stringify(payload)));
  const unsigned = `${encHeader}.${encPayload}`;

  const key = await crypto.subtle.importKey(
    "jwk",
    privateKeyJwk,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"]
  );

  const sigBuf = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    strToBytes(unsigned)
  );
  const encSig = uint8ArrayToBase64Url(new Uint8Array(sigBuf));

  return `${unsigned}.${encSig}`;
}

// ---------------------------------------------------------------------
// HKDF-Expand (単一ブロック, HMAC-SHA256, 出力長<=32バイト用)
// ---------------------------------------------------------------------
async function hmacSha256(keyBytes, dataBytes) {
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, dataBytes);
  return new Uint8Array(sig);
}

async function hkdfExpand(prk, info, length) {
  // 出力長が32バイト以下なので1ブロックのみで足りる (RFC5869)
  const input = concatBytes(info, new Uint8Array([0x01]));
  const t1 = await hmacSha256(prk, input);
  return t1.slice(0, length);
}

// ---------------------------------------------------------------------
// ペイロード暗号化 (RFC8291 aes128gcm)
// ---------------------------------------------------------------------
async function encryptPayload(plaintextBytes, subscription) {
  const userPublicKeyRaw = base64UrlToUint8Array(subscription.p256dh); // 65byte raw point
  const userAuth = base64UrlToUint8Array(subscription.auth); // 16byte

  const userPublicKey = await crypto.subtle.importKey(
    "raw",
    userPublicKeyRaw,
    { name: "ECDH", namedCurve: "P-256" },
    true,
    []
  );

  // サーバー側の使い捨て鍵ペア
  const localKeyPair = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"]
  );
  const localPublicKeyRaw = new Uint8Array(
    await crypto.subtle.exportKey("raw", localKeyPair.publicKey)
  );

  // ECDH共有シークレット
  const sharedSecretBits = await crypto.subtle.deriveBits(
    { name: "ECDH", public: userPublicKey },
    localKeyPair.privateKey,
    256
  );
  const ecdhSecret = new Uint8Array(sharedSecretBits);

  const salt = crypto.getRandomValues(new Uint8Array(16));

  // 1. PRK_key = HMAC-SHA256(key=auth_secret, msg=ecdh_secret)
  const prkKey = await hmacSha256(userAuth, ecdhSecret);

  // 2. IKM = HKDF-Expand(PRK_key, "WebPush: info\0" || ua_pub || as_pub, 32)
  const keyInfo = concatBytes(
    strToBytes("WebPush: info\0"),
    userPublicKeyRaw,
    localPublicKeyRaw
  );
  const ikm = await hkdfExpand(prkKey, keyInfo, 32);

  // 3. PRK = HMAC-SHA256(key=salt, msg=IKM)
  const prk = await hmacSha256(salt, ikm);

  // 4. CEK = HKDF-Expand(PRK, "Content-Encoding: aes128gcm\0", 16)
  const cekBytes = await hkdfExpand(prk, strToBytes("Content-Encoding: aes128gcm\0"), 16);

  // 5. NONCE = HKDF-Expand(PRK, "Content-Encoding: nonce\0", 12)
  const nonce = await hkdfExpand(prk, strToBytes("Content-Encoding: nonce\0"), 12);

  const cek = await crypto.subtle.importKey("raw", cekBytes, { name: "AES-GCM" }, false, [
    "encrypt",
  ]);

  // レコード終端デリミタ(0x02)を付与（ペイロードは小さいため1レコードで完結）
  const paddedPlaintext = concatBytes(plaintextBytes, new Uint8Array([0x02]));

  const ciphertextBuf = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce },
    cek,
    paddedPlaintext
  );

  // aes128gcmヘッダー: salt(16) + record size(4, big-endian) + keyid長(1) + keyid(65)
  const recordSize = 4096;
  const rsBytes = new Uint8Array(4);
  new DataView(rsBytes.buffer).setUint32(0, recordSize, false);
  const idLen = new Uint8Array([localPublicKeyRaw.length]);

  const header = concatBytes(salt, rsBytes, idLen, localPublicKeyRaw);
  return concatBytes(header, new Uint8Array(ciphertextBuf));
}

// ---------------------------------------------------------------------
// メイン: 1件の購読者へPush送信
// 戻り値: { ok: boolean, status: number, expired: boolean }
// ---------------------------------------------------------------------
export async function sendWebPush(subscription, payloadObj, env) {
  const endpointUrl = new URL(subscription.endpoint);
  const audience = `${endpointUrl.protocol}//${endpointUrl.host}`;

  const privateJwk = JSON.parse(env.VAPID_PRIVATE_KEY_JWK);
  const jwt = await createVapidJwt(audience, env.VAPID_SUBJECT, privateJwk);

  const body = await encryptPayload(strToBytes(JSON.stringify(payloadObj)), subscription);

  const res = await fetch(subscription.endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Encoding": "aes128gcm",
      TTL: "60",
      Authorization: `vapid t=${jwt}, k=${env.VAPID_PUBLIC_KEY}`,
    },
    body,
  });

  return {
    ok: res.ok,
    status: res.status,
    expired: res.status === 404 || res.status === 410,
  };
}
