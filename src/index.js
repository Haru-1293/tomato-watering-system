// =====================================================================
// トマト自動散水監視システム - Worker エントリーポイント
//
// フロントエンド保護方式（Ver.11.7で確定）: Cloudflare Access採用
// Access（Cookieベースの認証）は、Cloudflareのアプリケーション設定で
// このWorkerのドメインを保護することで実現する。Worker側コードでは
// 追加の認証チェックを行わない（Access自体がエッジでリクエストを止める）。
// ESP32用WebSocketエンドポイント(/ws)はAccessアプリケーション設定で
// 必ずBypassポリシー（除外パス）に登録すること（README参照）。
// =====================================================================

export { TomatoDurableObject } from "./tomato_do.js";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // Durable Objectへルーティング（WebSocket・REST API）
    if (
      url.pathname === "/ws" ||
      url.pathname === "/ws-dashboard" ||
      url.pathname.startsWith("/api/")
    ) {
      const id = env.TOMATO_DO.idFromName("main");
      const stub = env.TOMATO_DO.get(id);
      return stub.fetch(request);
    }

    // それ以外は静的ファイル（public/以下）を配信
    return env.ASSETS.fetch(request);
  },
};
