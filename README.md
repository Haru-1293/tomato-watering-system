# トマト自動散水監視システム - Cloudflare Workers バックエンド

理科展_v11_7.md 準拠。ESP32-S3と通信するDurable Object・D1・R2を使ったバックエンド一式です。
フロントエンドの保護は **Cloudflare Access** で行います。

## すでに完了していること（MCP経由で実施済み）

- ✅ D1データベース `tomato-db` を作成済み（`database_id: 6a8b1662-685e-4c7a-ba99-e0d55beffd53`）
- ✅ 4テーブル（`newest_data`, `data`, `system_logs`, `push_subscriptions`）を作成済み
- ✅ R2バケット `tomato-images` を作成済み
- ✅ `wrangler.toml` にD1のdatabase_idを反映済み
- ✅ Web Push暗号化(RFC8291)・VAPID JWT署名(RFC8292)のロジックを実装し、暗号化→復号の往復テストで動作確認済み
- ✅ D1クエリ（UPSERT、日付フィルタ）を実データで動作確認済み
- ✅ ダッシュボードは `/ws-dashboard` へのWSS接続によるリアルタイム更新に対応
  （ESP32からのセンサーデータがD1に書き込まれるたびに、接続中の全ブラウザへ即座にプッシュ配信されます。
  認証はCloudflare Accessのcookieがそのままハンドシェイクにも自動送信されるため追加実装は不要です）
- ✅ 各APIのキャッシュヘッダーを整備（下記「キャッシュ方針」参照）
- ✅ **乾燥警告のPush通知（緊急散水の前段階）** を実装。しきい値・クールダウンは設定画面から変更可能
- ✅ フロントエンドの `<link>`/`<script>` 参照はすべて相対パス(`./`)に修正済み

## あなたが行う必要がある作業

### 1. VAPID鍵の生成

```bash
cd cloudflare-worker
node scripts/generate-vapid-keys.js
```

出力される `VAPID_PUBLIC_KEY` と `VAPID_PRIVATE_KEY_JWK` をメモしてください。

### 2. Secretsの登録

```bash
npx wrangler secret put ESP32_KEY
# → ESP32側コード(tomato_esp32s3.ino)のkeyクエリパラメータと同じ値を入力

npx wrangler secret put VAPID_PUBLIC_KEY
npx wrangler secret put VAPID_PRIVATE_KEY_JWK
npx wrangler secret put VAPID_SUBJECT
# → 例: mailto:your-email@example.com
```

### 3. フロントエンドの仕上げ

手順1で得た `VAPID_PUBLIC_KEY` を、`public/common.js` 冒頭の定数に貼り付けてください
（ブラウザPush通知の購読に必要です）。

```js
const VAPID_PUBLIC_KEY = "ここに貼り付け";
```

### 4. デプロイ

```bash
npx wrangler login
npx wrangler deploy
```

初回デプロイ時、`wrangler.toml`の`[[migrations]]`設定に従ってDurable Objectクラス`TomatoDurableObject`
（SQLiteストレージ）が自動的に作成されます。`public/`以下のHTML/CSS/JSも同じWorkerから配信されます。

### 5. Cloudflare Accessの設定（フロントエンド保護）

1. Cloudflare Zero Trustダッシュボード → **Access** → **Applications** で、デプロイしたWorkerのドメインに対してアプリケーションを作成
2. ログインを許可するメールアドレス（自分・保護者・先生等）でポリシーを設定
3. **重要:** 同じアプリケーション設定内で、`/ws` パスに対する **Bypass（除外）ポリシー** を追加する
   - これを忘れるとESP32がAccessのログイン画面に阻まれてWebSocket接続できません
   - `/ws-dashboard`（ブラウザ用）は逆にBypassしない（Accessでログインしたユーザーだけが見られるようにする）でください。AccessのCookieはWebSocketハンドシェイクにも自動的に付与されるため、追加の実装は不要です

### 6. 動作確認

```bash
# D1の中身を直接確認したい場合
npx wrangler d1 execute tomato-db --command "SELECT * FROM system_logs ORDER BY id DESC LIMIT 10"

# R2に保存された画像一覧を確認したい場合
npx wrangler r2 object list tomato-images
```

## キャッシュ方針

| エンドポイント | Cache-Control | 理由 |
|---|---|---|
| `GET /api/images?file=...` | `public, max-age=31536000, immutable` | ファイル名とその中身は一度書き込まれたら変わらないため |
| `GET /api/logs/past?date=昨日以前` | `public, max-age=31536000, immutable` | 過去日のログは変わらないため |
| `GET /api/logs/past?date=今日` | `no-store` | 当日分は今後も追記され続けるため |
| `GET /api/logs/newest` | `no-store` | 常に最新値を返す必要があるため |
| `GET /api/images/newest` | `no-store` | 「最新」の中身が時間とともに変わるため |
| `GET /api/settings` | `no-store` | 設定はいつでも変更されうるため |

## ディレクトリ構成

```
cloudflare-worker/
├── wrangler.toml           # Workers設定（D1/R2/Durable Objects/静的アセット バインディング）
├── public/                  # フロントエンド3画面（Workers Static Assetsとして配信）
│   ├── index.html            # ダッシュボード（/ws-dashboardでリアルタイム更新）
│   ├── log.html              # 過去ログ
│   ├── settings.html         # 設定（乾燥警告・緊急散水のしきい値を含む）
│   ├── dashboard.js / log.js / settings.js
│   ├── common.js             # 共通API/Push購読処理（VAPID_PUBLIC_KEYの設定が必要）
│   ├── style.css             # デザインシステム（台帳・野帳モチーフ）
│   ├── sw.js                 # Push通知受信用Service Worker
│   └── icon.png
├── src/
│   ├── index.js             # エントリーポイント（DOへのルーティングのみ。認証はCloudflare Access側）
│   ├── tomato_do.js          # Durable Object本体（WebSocket・REST API・Cron・散水シーケンス・乾燥警告）
│   ├── webpush.js            # Web Push暗号化(RFC8291) + VAPID署名(RFC8292)
│   └── utils.js              # 時刻変換・Base64等の共通ヘルパー
└── scripts/
    └── generate-vapid-keys.js  # VAPID鍵ペア生成（ローカル実行専用）
```

## 実装メモ・簡略化した点

- **フロントエンド認証:** Cloudflare Accessで保護します。Worker/DO側のコードでは追加の認証チェックは
  行いません（Access自体がエッジでリクエストを止めるため）。ESP32用の`/ws`だけはAccessのBypassポリシーで
  対象外にしてください。`/ws-dashboard`はAccessのCookieがWebSocketハンドシェイクにも自動送信されるため、
  追加のトークン機構などは実装していません。
- **乾燥警告とその設定:** `moisture_warning_threshold`（デフォルト40%）を下回ると、緊急散水の前段階として
  Push通知のみを送ります（`moisture_threshold`＝緊急散水しきい値、デフォルト30%を下回ると実際に散水します）。
  警告用のクールダウンは`warning_cooldown_min`（デフォルト180分）で別管理しています。設定保存時、
  警告しきい値が緊急散水しきい値以下だとエラーになるようバリデーションしています。
- **画像ストレージ:** R2バケット`tomato-images`を使用。ファイル命名規則は仕様書3-2節の通りです。
- **Cronトリガーの実装方式:** Workers Cron Triggers（wrangler.tomlの`[triggers]`）ではなく、
  Durable ObjectのAlarm API（`ctx.storage.setAlarm`）で1分周期の処理を実現しています。
  仕様書の「状態管理をDurable Objectsに集約」という設計方針に合わせた選択です。
- **settings / runtime_state:** 仕様書ではSQLiteスキーマとして記載されていますが、実装ではDOの
  内蔵ストレージのKV API（`ctx.storage.get/put`）でJSONオブジェクトとして保持しています
  （挙動は同じで、コードがシンプルになるための選択です）。
- **Web Push配信:** 購読者ごとに`fetch()`で逐次送信しています。購読者数が多くなる想定であれば
  `Promise.all`での並列化や、Cloudflare Queuesを使ったリトライ機構の追加を検討してください
  （理科展規模の展示であれば現状の実装で十分です）。
- **センサーの取扱説明書について:** 土壌水分センサー・DHT20のPDF取扱説明書を参照する予定でしたが、
  現時点でファイルを確認できていません（再アップロードをお願いしています）。そのため
  `tomato_esp32s3.ino`の土壌水分センサー部分（I2Cアドレス`0x36`やキャリブレーション値）は
  暫定値のままです。届き次第、実機の仕様に合わせて修正します。

---

## リポジトリ構成 / CI・CD

- `src/` `public/` `scripts/` `wrangler.toml` : Cloudflare Worker 本体（ルート直下 = Workers Builds のルートディレクトリは `/`）
- `firmware/tomato_esp32s3/` : ESP32-S3 スケッチ（`WIFI_SSID` `WIFI_PASSWORD` `WS_PATH` の `YOUR_ESP32_KEY` を自分の値に置換して書き込み）
- `docs/` 仕様書、`diagrams/` draw.io 図、`migrations/schema.sql` D1スキーマ

### Cloudflare Workers Builds（自動デプロイ）
1. ダッシュボード → Workers & Pages → `tomato-watering-system` → Settings → Builds → **Connect** → GitHub `Haru-1293/tomato-watering-system`
2. Production branch: `main` / Root directory: `/` / Build command: 空 / Deploy command: `npx wrangler deploy`
3. 以後 `main` へ push するたび自動デプロイ。Secrets（`ESP32_KEY` `VAPID_PUBLIC_KEY` `VAPID_PRIVATE_KEY_JWK` `VAPID_SUBJECT`）はダッシュボードまたは `wrangler secret put` で設定（リポジトリに含めない）。

### 背景ループの停止（ビルド変数）
`BACKGROUND_LOOP_ENABLED` を `"false"` にするとDOの1分周期Alarmを停止（定時撮影・定時センサー取得・定時散水が止まる。手動操作・即時撮影・ESP32通知は動作）。
- 散水シーケンス実行中のみ、ステップタイムアウト監視用の単発Alarmは動作します。
- 変更方法（推奨）: Workers Builds の **ビルド変数** に `BACKGROUND_LOOP_ENABLED` = `false` を追加し、**ビルドコマンド** を `node scripts/inject-build-vars.js` にする。ビルド時に `wrangler.toml` の `[vars]` へ自動注入され、そのまま `npx wrangler deploy` でデプロイされる（リポジトリのファイルは書き換わらない）。変数を削除/未設定にするとリポジトリ上の値（既定 `"true"`）に戻る。
- 手動: `wrangler.toml` の `[vars]` を編集して push。
- 状態は `GET /api/status` の `background_loop_enabled` で確認可能。
