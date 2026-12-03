/*
 * ===================================================================
 *  トマト自動散水監視システム - ESP32-S3 側ファームウェア
 *  仕様書 Ver.11.2 準拠
 *
 *  対象ボード: Freenove ESP32-S3-WROOM CAM (8MB PSRAM / 16MB Flash)
 *  カメラ    : OV2640
 *
 *  【重要・ピンアサイン変更について】
 *  ユーザー提供のピンアウト図(Freenove ESP32-S3-WROOM CAM)を確認した結果、
 *  カメラが GPIO4,5,6,7,8,9,10,11,12,13,15,16,17,18 を占有しているため、
 *  仕様書(理科展_v11_2.md 2-2節)指定の
 *    I2C: SDA=GPIO11, SCL=GPIO12 / リレー: GPIO4
 *  は全てカメラと競合し使用できません。
 *  そのため、本ファイルでは下記の空きGPIOに変更しています。
 *    I2C: SDA=GPIO1, SCL=GPIO2 / リレー: GPIO21
 *  （GPIO0,3,19,20,35-37,43-46 は起動ストラップ/USB/PSRAM用のため使用不可）
 * ===================================================================
 */

#include <WiFi.h>
#include <WebSocketsClient.h>   // Links2004/arduinoWebSockets
#include <ArduinoJson.h>
#include <Wire.h>
#include "esp_camera.h"
#include "esp_timer.h"
#include <Adafruit_seesaw.h>    // Adafruit STEMMA Soil Sensor (product ID 4026)

// =====================================================================
// 0. ユーザー設定（環境ごとに書き換える）
// =====================================================================
const char* WIFI_SSID     = "YOUR_WIFI_SSID";
const char* WIFI_PASSWORD = "YOUR_WIFI_PASSWORD";

// 仕様書 4-1: wss://<your-domain>/ws?key=YOUR_SECRET_ESP32_KEY
const char* WS_HOST = "tomato-watering-system.haru-tkh11.workers.dev";  // Cloudflare Workers のドメイン
const int   WS_PORT = 443;                        // wss は443固定
const char* WS_PATH = "/ws?key=YOUR_ESP32_KEY";

// =====================================================================
// 1. ピンアサイン
// 仕様書2-2節の指定(SDA=11,SCL=12,リレー=4)はFreenove基板のカメラ用
// GPIOと競合するため、下記の空きGPIOに変更している(冒頭コメント参照)。
// =====================================================================
#define PIN_I2C_SDA   1
#define PIN_I2C_SCL   2
#define PIN_RELAY     21

// DHT20 (I2C, 温湿度センサー) アドレス
#define DHT20_ADDR    0x38
// Adafruit STEMMA Soil Sensor（product ID 4026, seesawチップ搭載・静電容量式）
// I2Cアドレス: デフォルト0x36（基板裏のAD0/AD1ジャンパで0x36〜0x39まで変更可、
// 未加工なら0x36のままでよい。取扱説明書PDFで確認済み）
#define SOIL_ADDR     0x36

Adafruit_seesaw soilSensor;
bool soilSensorReady = false; // begin()に成功したかどうか

// =====================================================================
// 2. カメラピン定義（Freenove ESP32-S3-WROOM CAM / CAMERA_MODEL_ESP32S3_EYE準拠・確定）
// =====================================================================
#define CAM_PIN_PWDN    -1
#define CAM_PIN_RESET   -1
#define CAM_PIN_XCLK    15
#define CAM_PIN_SIOD    4   // カメラ用I2C(SCCB)。外部I2C(DHT20/土壌センサー)とは別系統
#define CAM_PIN_SIOC    5
#define CAM_PIN_D7      16
#define CAM_PIN_D6      17
#define CAM_PIN_D5      18
#define CAM_PIN_D4      12
#define CAM_PIN_D3      10
#define CAM_PIN_D2      8
#define CAM_PIN_D1      9
#define CAM_PIN_D0      11
#define CAM_PIN_VSYNC   6
#define CAM_PIN_HREF    7
#define CAM_PIN_PCLK    13

// =====================================================================
// 3. グローバル状態
// =====================================================================
WebSocketsClient webSocket;

bool wsConnected = false;

// 散水（ノンブロッキング）用の状態
bool     wateringActive   = false;
uint32_t wateringStartMs  = 0;
uint32_t wateringDurSec   = 0;
bool     wateringFailed   = false;

// 撮影後にsuccess応答を送るためのフラグ管理
// (capture_before_water / capture_after_water / capture の種別)
enum CapturePurpose { CAP_NONE, CAP_NORMAL, CAP_BEFORE_WATER, CAP_AFTER_WATER };

// =====================================================================
// 4. 関数プロトタイプ
// =====================================================================
void connectWiFi();
void setupCamera();
void relayOff();
void relayOn();
void sendReport(CapturePurpose purpose);
void sendSensorOnlyReport();
void sendStatus(const char* flag);
void handleWsCommand(const char* payload, size_t length);
void wsEventHandler(WStype_t type, uint8_t* payload, size_t length);
bool readSensors(float &temp, float &hum, float &moisture, bool &tempHumValid, bool &moistureValid);
String captureBase64Jpeg();

// =====================================================================
// setup()
// =====================================================================
// 新設: カメラが正常初期化できたかどうか（PSRAM未検出等で失敗した場合、
// 以降 esp_camera_fb_get() を呼ばないようにするためのフラグ）
bool cameraReady = false;

// 新設: 各センサーの最終正常値キャッシュ。
// 一部のセンサーだけ未接続・故障していても、繋がっている方のセンサーの
// データは失わずにサーバーへ送れるようにするためのフォールバック用。
// 初期値は「安全側」に設定: 水分量は誤って緊急散水が発動しないよう
// 十分に湿っている(100%)扱いとし、気温・湿度は単なる表示上のプレースホルダとして0とする。
float g_lastTemp = 0.0f, g_lastHum = 0.0f, g_lastMoisture = 100.0f;
bool  g_hasTemp = false, g_hasMoisture = false; // 一度でも正常取得できたか

void setup() {
  Serial.begin(115200);
  delay(300);

  // --- 6-1-1: 初期化 ---
  // フェイルセーフ: 起動直後は必ずリレーをLOW（閉）にする
  pinMode(PIN_RELAY, OUTPUT);
  relayOff();

  Wire.begin(PIN_I2C_SDA, PIN_I2C_SCL);

  // 新設: Adafruit_seesaw(土壌水分センサー)の初期化を起動時に試行。
  // 失敗しても致命的エラーにはせず、readSoilMoisture()側で都度再試行する
  // （センサーが後から接続された場合にも対応できるようにするため）。
  soilSensorReady = soilSensor.begin(SOIL_ADDR);
  if (soilSensorReady) {
    Serial.println("[Soil] Adafruit STEMMA Soil Sensor 初期化成功");
  } else {
    Serial.println("[Soil] Adafruit STEMMA Soil Sensor 初期化失敗（未接続の可能性）。");
    Serial.println("[Soil] → 配線・電源を確認してください。動作中も自動的に再試行します。");
  }

  // 新設: PSRAM検出チェック。UXGA(1600x1200)のJPEGフレームバッファは
  // ESP32-S3の内蔵SRAM(約512KB)には収まらずPSRAM必須。
  // Freenove ESP32-S3-WROOM CAMは8MB PSRAM搭載だが、Arduino IDE側で
  // 「ツール→PSRAM」が"Disabled"になっていると搭載チップがあっても認識されない。
  if (psramFound()) {
    Serial.printf("[PSRAM] 検出成功: %u bytes 利用可能\n", ESP.getFreePsram());
  } else {
    Serial.println("[PSRAM] 検出できませんでした！");
    Serial.println("[PSRAM] Arduino IDEの「ツール→PSRAM」設定が");
    Serial.println("[PSRAM] \"OPI PSRAM\" または \"Enabled\" になっているか確認してください。");
    Serial.println("[PSRAM] （\"Disabled\"のままだとカメラが正常に初期化できません）");
  }

  setupCamera();

  connectWiFi();

  // 仕様書4-1: 認証キー付きURLでWebSocket(WSS)接続
  // ESP32側は必ずbeginSSL系を用いてTLSで接続する（v11.1で確定）
  webSocket.beginSSL(WS_HOST, WS_PORT, WS_PATH);
  webSocket.onEvent(wsEventHandler);
  webSocket.setReconnectInterval(3000);
  // サーバー側とのキープアライブ(pingが来なければ切断とみなす対策)
  webSocket.enableHeartbeat(15000, 3000, 2);
}

// =====================================================================
// loop()
// =====================================================================
void loop() {
  webSocket.loop();

  // --- 6-1-2: 死活監視・安全停止 ---
  // WiFi自体が切れた場合も即座にリレーを落とす
  if (WiFi.status() != WL_CONNECTED) {
    relayOff();
    wateringActive = false;
    wsConnected = false;
    connectWiFi();
    return;
  }

  if (!wsConnected) {
    // WebSocket切断中は散水を必ず停止（フェイルセーフ）
    relayOff();
    wateringActive = false;
  }

  // --- 6-1-3: ノンブロッキング散水処理 ---
  if (wateringActive) {
    uint32_t elapsedSec = (millis() - wateringStartMs) / 1000;
    if (elapsedSec >= wateringDurSec) {
      // 散水完了
      relayOff();
      wateringActive = false;

      if (wsConnected) {
        sendStatus("success");
      }
    }
    // 散水中もwebSocket.loop()は毎周回呼ばれているので、
    // 緊急停止コマンド等はhandleWsCommand内で即時反映される
  }
}

// =====================================================================
// WiFi接続
// =====================================================================
void connectWiFi() {
  if (WiFi.status() == WL_CONNECTED) return;

  Serial.println("[WiFi] 接続開始...");
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);

  uint32_t start = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - start < 15000) {
    delay(200); // 起動シーケンスのみ許容（loop内では使用しない）
    Serial.print(".");
  }

  if (WiFi.status() == WL_CONNECTED) {
    Serial.println("\n[WiFi] 接続成功: " + WiFi.localIP().toString());
  } else {
    Serial.println("\n[WiFi] 接続失敗。再試行します。");
  }
}

// =====================================================================
// カメラ初期化（UXGA固定・v11.2確定仕様）
// =====================================================================
void setupCamera() {
  camera_config_t config;
  config.ledc_channel = LEDC_CHANNEL_0;
  config.ledc_timer   = LEDC_TIMER_0;
  config.pin_d0       = CAM_PIN_D0;
  config.pin_d1       = CAM_PIN_D1;
  config.pin_d2       = CAM_PIN_D2;
  config.pin_d3       = CAM_PIN_D3;
  config.pin_d4       = CAM_PIN_D4;
  config.pin_d5       = CAM_PIN_D5;
  config.pin_d6       = CAM_PIN_D6;
  config.pin_d7       = CAM_PIN_D7;
  config.pin_xclk     = CAM_PIN_XCLK;
  config.pin_pclk     = CAM_PIN_PCLK;
  config.pin_vsync    = CAM_PIN_VSYNC;
  config.pin_href     = CAM_PIN_HREF;
  config.pin_sscb_sda = CAM_PIN_SIOD;
  config.pin_sscb_scl = CAM_PIN_SIOC;
  config.pin_pwdn      = CAM_PIN_PWDN;
  config.pin_reset     = CAM_PIN_RESET;
  config.xclk_freq_hz  = 20000000;
  config.pixel_format  = PIXFORMAT_JPEG;

  // 仕様書5章（v11.2確定）: UXGA(1600x1200)固定
  config.frame_size = FRAMESIZE_UXGA;
  // Base64後1MB以内に収めるため中圧縮寄り（数値小=高画質・大サイズ）
  config.jpeg_quality = 12;
  config.fb_count     = 2;          // PSRAM 8MB搭載のためダブルバッファ可
  config.fb_location  = CAMERA_FB_IN_PSRAM;
  config.grab_mode    = CAMERA_GRAB_LATEST;

  esp_err_t err = esp_camera_init(&config);
  if (err != ESP_OK) {
    Serial.printf("[Camera] 初期化失敗: 0x%x\n", err);
    if (!psramFound()) {
      Serial.println("[Camera] → PSRAMが検出されていません。これが原因である可能性が高いです。");
      Serial.println("[Camera] → Arduino IDEの「ツール→PSRAM」を\"OPI PSRAM\"/\"Enabled\"に設定して書き込み直してください。");
    }
    cameraReady = false;
    return;
  }

  // センサー側の微調整（UXGA運用時の白飛び対策など、必要に応じて調整）
  sensor_t* s = esp_camera_sensor_get();
  if (s) {
    s->set_framesize(s, FRAMESIZE_UXGA);
    s->set_quality(s, 12);
  }
  cameraReady = true;
  Serial.println("[Camera] 初期化成功 (UXGA / quality=12)");
}

// =====================================================================
// リレー制御（フェイルセーフの要）
// =====================================================================
void relayOn() {
  digitalWrite(PIN_RELAY, HIGH);
}

void relayOff() {
  digitalWrite(PIN_RELAY, LOW);
}

// =====================================================================
// センサー読み取り（DHT20 / 土壌水分センサー）
// 実機のセンサーライブラリに応じて実装を調整すること
// =====================================================================
bool readDHT20(float &temp, float &hum) {
  // DHT20はトリガーコマンド送信→測定待ち→7バイト読み取りが一般的な手順
  Wire.beginTransmission(DHT20_ADDR);
  Wire.write(0xAC);
  Wire.write(0x33);
  Wire.write(0x00);
  if (Wire.endTransmission() != 0) return false;

  delay(80); // 測定完了待ち

  Wire.requestFrom(DHT20_ADDR, 7);
  if (Wire.available() < 7) return false;

  uint8_t buf[7];
  for (int i = 0; i < 7; i++) buf[i] = Wire.read();

  uint32_t rawHum = ((uint32_t)buf[1] << 12) | ((uint32_t)buf[2] << 4) | (buf[3] >> 4);
  uint32_t rawTemp = (((uint32_t)buf[3] & 0x0F) << 16) | ((uint32_t)buf[4] << 8) | buf[5];

  hum  = (rawHum  * 100.0f) / 1048576.0f;
  temp = (rawTemp * 200.0f) / 1048576.0f - 50.0f;
  return true;
}

bool readSoilMoisture(float &moisturePercent) {
  // Adafruit_seesawライブラリ経由での読み取り（product ID 4026）。
  // begin()に失敗している場合（センサー未接続 等）は都度再試行する。
  if (!soilSensorReady) {
    soilSensorReady = soilSensor.begin(SOIL_ADDR);
    if (!soilSensorReady) return false;
  }

  uint16_t raw = soilSensor.touchRead(0);
  // touchRead()はI2C通信失敗時も0を返すことがあるため、
  // 明らかに異常な値(データシート上あり得ない範囲)ならセンサー切断とみなす
  if (raw == 0) {
    soilSensorReady = false; // 次回呼び出し時にbegin()から再試行させる
    return false;
  }

  // データシート記載の目安値:
  //   ・空気中（乾燥）      : 約200
  //   ・水に完全に浸した状態 : 約2000
  //   ・実際の鉢土の中       : 概ね300〜500程度に収まることが多い
  //     （土の詰まり具合で変動するため、実機で必ず現物校正すること）
  // 下記は暫定値。理科展本番前に、実際の鉢土（乾燥時・散水直後）で
  // Serial出力等からrawを実測し、DRY_VALUE/WET_VALUEを置き換えること。
  const uint16_t DRY_VALUE = 300;  // 要現物キャリブレーション（乾燥した鉢土）
  const uint16_t WET_VALUE = 2000; // 要現物キャリブレーション（十分に水を含んだ鉢土 or 水中）

  int pct = map(raw, DRY_VALUE, WET_VALUE, 0, 100);
  pct = constrain(pct, 0, 100);
  moisturePercent = (float)pct;
  return true;
}

bool readSensors(float &temp, float &hum, float &moisture, bool &tempHumValid, bool &moistureValid) {
  // 新設: 一部のセンサーが未接続・故障していても、繋がっている方のセンサーの
  // データは失わずに送信できるよう、センサーごとに独立してフォールバック処理する。
  // 未接続センサーはキャッシュ値（初回は安全側の初期値）で代用し、
  // レポート送信自体は常に継続する（=接続済みのセンサーのデータは必ず上がる）。
  // ただし tempHumValid / moistureValid には「今回の値が実測値か、フォールバックか」を
  // 正直に記録し、サーバー・画面側で「取得失敗」を判別できるようにする。
  bool tempHumOk = readDHT20(temp, hum);
  tempHumValid = tempHumOk;
  if (tempHumOk) {
    g_lastTemp = temp;
    g_lastHum = hum;
    g_hasTemp = true;
  } else {
    if (g_hasTemp) Serial.println("[Sensor] DHT20読み取り失敗（未接続の可能性）。前回の正常値を代用します。");
    else Serial.println("[Sensor] DHT20読み取り失敗。未接続の可能性が高いため初期値(0)で代用します。");
    temp = g_lastTemp;
    hum = g_lastHum;
  }

  bool moistureOk = readSoilMoisture(moisture);
  moistureValid = moistureOk;
  if (moistureOk) {
    g_lastMoisture = moisture;
    g_hasMoisture = true;
  } else {
    if (g_hasMoisture) Serial.println("[Sensor] 土壌水分センサー読み取り失敗（未接続の可能性）。前回の正常値を代用します。");
    else Serial.println("[Sensor] 土壌水分センサー読み取り失敗。未接続の可能性が高いため安全値(100%)で代用します。");
    moisture = g_lastMoisture;
  }

  // 実測値・フォールバック値のいずれかは必ず入っているため、常に送信可能として扱う
  return true;
}

// =====================================================================
// カメラ撮影 → Base64エンコード
// =====================================================================
static const char b64chars[] =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

String base64Encode(const uint8_t* data, size_t len) {
  // 修正(Ver.11.11): 従来はString::+=を1文字ずつ実行しており、
  // UXGA画像(~400KB→Base64で~530K文字)で数秒間loop()がブロックされていた。
  // この間webSocket.loop()が呼ばれずハートビート/Pingへの応答が遅延し、
  // 「撮影・センサー取得のたびに一時的にオフラインになる」原因になっていた。
  // 生バッファへ直接書き込む方式に変更し、大幅に高速化する。
  size_t outLen = ((len + 2) / 3) * 4;
  char* buf = (char*)malloc(outLen + 1);
  if (!buf) {
    Serial.println("[Base64] バッファ確保失敗");
    return String();
  }

  size_t i = 0, o = 0;
  while (i + 3 <= len) {
    uint32_t n = ((uint32_t)data[i] << 16) | ((uint32_t)data[i+1] << 8) | data[i+2];
    buf[o++] = b64chars[(n >> 18) & 0x3F];
    buf[o++] = b64chars[(n >> 12) & 0x3F];
    buf[o++] = b64chars[(n >> 6) & 0x3F];
    buf[o++] = b64chars[n & 0x3F];
    i += 3;

    // 新設: 数万文字ごとにyield()を挟み、WiFi/バックグラウンドタスクへ
    // CPU時間を明け渡す（長時間のブロッキングによる疑似オフライン化対策）
    if ((i & 0x7FFF) == 0) yield();
  }
  if (len - i == 1) {
    uint32_t n = data[i] << 16;
    buf[o++] = b64chars[(n >> 18) & 0x3F];
    buf[o++] = b64chars[(n >> 12) & 0x3F];
    buf[o++] = '=';
    buf[o++] = '=';
  } else if (len - i == 2) {
    uint32_t n = (data[i] << 16) | (data[i+1] << 8);
    buf[o++] = b64chars[(n >> 18) & 0x3F];
    buf[o++] = b64chars[(n >> 12) & 0x3F];
    buf[o++] = b64chars[(n >> 6) & 0x3F];
    buf[o++] = '=';
  }
  buf[o] = '\0';

  String out(buf); // 1回のmemcpyでStringへ変換
  free(buf);
  return out;
}

String captureBase64Jpeg() {
  if (!cameraReady) {
    Serial.println("[Camera] 未初期化のため撮影スキップ（センサー値のみ送信します）");
    return String();
  }
  camera_fb_t* fb = esp_camera_fb_get();
  if (!fb) {
    Serial.println("[Camera] 撮影失敗");
    return String();
  }
  String encoded = base64Encode(fb->buf, fb->len);
  Serial.printf("[Camera] 撮影完了: %u bytes -> Base64 %u chars\n", fb->len, encoded.length());
  esp_camera_fb_return(fb);
  return encoded;
}

// =====================================================================
// 新設(Ver.11.11): ESP32-S3内蔵温度センサーからCPU温度を取得
// =====================================================================
float readCpuTemp() {
  // Arduino-ESP32コア標準関数。ESP32-S3のオンチップ温度センサーを使用。
  // 外付け配線不要で常に取得できるため、DHT20/土壌センサーのような
  // 「未接続フォールバック」の仕組みは不要。
  float t = temperatureRead();
  return t;
}

// =====================================================================
// 仕様書5章: report / report_before / report_after 送信
// =====================================================================
void sendReport(CapturePurpose purpose) {
  float temp, hum, moisture;
  bool tempHumValid, moistureValid;
  bool sensorOk = readSensors(temp, hum, moisture, tempHumValid, moistureValid); // 現在は常にtrue（フォールバック値を含む）
  String img = captureBase64Jpeg(); // カメラ未初期化・撮影失敗時は空文字列

  if (!sensorOk) {
    // 現状readSensors()は常にtrueを返すため理論上到達しないが、
    // 将来の拡張に備えてフェイルセーフとして残す
    Serial.println("[Report] センサー値が全く取得できないため送信を中止。");
    return;
  }

  const char* typeStr = "report";
  switch (purpose) {
    case CAP_NORMAL:       typeStr = "report";        break;
    case CAP_BEFORE_WATER: typeStr = "report_before";  break;
    case CAP_AFTER_WATER:  typeStr = "report_after";   break;
    default:               typeStr = "report";        break;
  }

  // 新設: 画像が撮れなかった場合でも、センサー値だけは必ず送信する
  // （バックエンドはimageフィールドが無い場合R2保存をスキップするだけで、
  //   処理自体は正常に継続する設計になっている）
  bool hasImage = img.length() > 0;
  if (!hasImage) {
    Serial.println("[Report] 画像なし（カメラ未初期化 or 撮影失敗）。センサー値のみ送信します。");
  }

  // JSONは大きな画像データを含むため、DynamicJsonDocumentで確保
  // UXGA JPEG(最大400KB程度) -> Base64後 約550KB程度を見込みバッファ確保
  // 画像なしの場合は小さいバッファで十分だが、共通化のため同じサイズを使う
  DynamicJsonDocument doc(700 * 1024);
  doc["type"]         = typeStr;
  doc["temp"]         = temp;
  doc["hum"]          = hum;
  doc["moisture"]     = moisture;
  doc["cpu_temp"]     = readCpuTemp(); // 新設(Ver.11.11): ESP32内蔵温度センサー
  // 新設: 値が実測かフォールバック(未接続等)かをサーバー・画面側で判別できるように送信
  doc["temp_hum_ok"]  = tempHumValid;
  doc["moisture_ok"]  = moistureValid;
  if (hasImage) doc["image"] = img; // 撮影できた場合のみ含める

  String payload;
  serializeJson(doc, payload);
  yield(); // 新設: 大きなJSON構築直後にバックグラウンドタスクへCPUを明け渡す
  webSocket.sendTXT(payload);

  Serial.printf("[Report] %s 送信完了 (temp=%.1f hum=%.1f moisture=%.1f, temp_hum_ok=%s moisture_ok=%s, image=%s)\n",
                typeStr, temp, hum, moisture,
                tempHumValid ? "true" : "false", moistureValid ? "true" : "false",
                hasImage ? "あり" : "なし");
}

// =====================================================================
// 仕様書5章(v11.4新設): report_sensor_only 送信（夜間・撮影なし）
// =====================================================================
void sendSensorOnlyReport() {
  float temp, hum, moisture;
  bool tempHumValid, moistureValid;
  bool sensorOk = readSensors(temp, hum, moisture, tempHumValid, moistureValid);

  if (!sensorOk) {
    Serial.println("[SensorOnly] センサー読み取り失敗。送信を中止。");
    return;
  }

  StaticJsonDocument<320> doc;
  doc["type"]        = "report_sensor_only";
  doc["temp"]        = temp;
  doc["hum"]         = hum;
  doc["moisture"]    = moisture;
  doc["cpu_temp"]    = readCpuTemp(); // 新設(Ver.11.11)
  doc["temp_hum_ok"] = tempHumValid;
  doc["moisture_ok"] = moistureValid;
  // image フィールドは含めない（カメラ撮影を行わないため）

  String payload;
  serializeJson(doc, payload);
  webSocket.sendTXT(payload);

  Serial.printf("[SensorOnly] 送信完了 (temp=%.1f hum=%.1f moisture=%.1f, temp_hum_ok=%s moisture_ok=%s)\n",
                temp, hum, moisture, tempHumValid ? "true" : "false", moistureValid ? "true" : "false");
}

// =====================================================================
// 仕様書5章: status 送信 (doing / success / error / stopped)
// =====================================================================
void sendStatus(const char* flag) {
  StaticJsonDocument<128> doc;
  doc["type"] = "status";
  doc["flag"] = flag;  // v11.0で "flug" -> "flag" に表記統一済み

  String payload;
  serializeJson(doc, payload);
  webSocket.sendTXT(payload);

  Serial.printf("[Status] flag=%s 送信\n", flag);
}

// =====================================================================
// DOからのコマンド処理（4-2 / 5章 準拠）
// =====================================================================
void handleWsCommand(const char* payload, size_t length) {
  StaticJsonDocument<256> doc;
  DeserializationError err = deserializeJson(doc, payload, length);
  if (err) {
    Serial.println("[WS] JSON parse error");
    return;
  }

  const char* command = doc["command"];
  if (!command) return;

  if (strcmp(command, "water") == 0) {
    int sec = doc["sec"] | 30;

    // 仕様書6-1-5: 散水失敗時の応答
    // ここでは簡易的な妥当性チェックのみ実施(将来のポンプ異常検知の拡張余地)
    if (sec <= 0 || sec > 120) {
      sendStatus("error");
      return;
    }

    relayOn();
    wateringActive  = true;
    wateringStartMs = millis();
    wateringDurSec  = (uint32_t)sec;

    sendStatus("doing");
    Serial.printf("[Water] 散水開始: %d秒\n", sec);

  } else if (strcmp(command, "capture_before_water") == 0) {
    sendReport(CAP_BEFORE_WATER);

  } else if (strcmp(command, "capture_after_water") == 0) {
    sendReport(CAP_AFTER_WATER);

  } else if (strcmp(command, "capture") == 0) {
    sendReport(CAP_NORMAL);

  } else if (strcmp(command, "capture_sensor_only") == 0) {
    // 仕様書6-1-7 (v11.4新設): 夜間はカメラ撮影を行わずセンサーのみ取得
    sendSensorOnlyReport();

  } else if (strcmp(command, "stop") == 0) {
    // 仕様書6-1-6 (v11.4新設): 緊急停止
    relayOff();
    wateringActive = false;
    sendStatus("stopped");
    Serial.println("[Stop] 緊急停止コマンド受信。リレーをLOWにしました。");

  } else if (strcmp(command, "reboot") == 0) {
    // 仕様書6-1-4: 再起動対応
    relayOff();
    Serial.println("[Reboot] 再起動コマンド受信。再起動します。");
    delay(200);
    ESP.restart();

  } else {
    Serial.printf("[WS] 未知のコマンド: %s\n", command);
  }
}

// =====================================================================
// WebSocketイベントハンドラ
// =====================================================================
void wsEventHandler(WStype_t type, uint8_t* payload, size_t length) {
  switch (type) {
    case WStype_DISCONNECTED:
      Serial.println("[WS] 切断されました");
      wsConnected = false;
      // フェイルセーフ: WebSocket切断時は即座にリレーLOW
      relayOff();
      wateringActive = false;
      break;

    case WStype_CONNECTED:
      Serial.println("[WS] 接続成功 (wss)");
      wsConnected = true;
      // 注: DO側は新規接続検知時にruntime_stateを自動リセットする(6-2-5)ため
      // ESP32側から追加のリセット要求を送る必要はない
      break;

    case WStype_TEXT:
      handleWsCommand((char*)payload, length);
      break;

    case WStype_ERROR:
      Serial.println("[WS] エラー発生");
      break;

    default:
      break;
  }
}
