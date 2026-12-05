// Workers Builds の「ビルド変数」を wrangler.toml の [vars] に自動注入する。
// ビルドコマンドに `node scripts/inject-build-vars.js` を指定する。
// ビルド変数が未設定なら wrangler.toml は変更しない（リポジトリ上の値がそのまま使われる）。
import { readFileSync, writeFileSync } from "node:fs";

const FILE = new URL("../wrangler.toml", import.meta.url);
const KEYS = {
  // 変数名: 許可する値（正規化後）
  BACKGROUND_LOOP_ENABLED: ["true", "false"],
};

let toml = readFileSync(FILE, "utf8");
let changed = false;

for (const [key, allowed] of Object.entries(KEYS)) {
  const raw = process.env[key];
  if (raw === undefined || raw.trim() === "") continue;

  const value = raw.trim().toLowerCase();
  const normalized = ["0", "off", "no", "disabled"].includes(value) ? "false"
    : ["1", "on", "yes", "enabled"].includes(value) ? "true" : value;
  if (!allowed.includes(normalized)) {
    console.error(`[inject-build-vars] ${key}="${raw}" は不正な値です（${allowed.join(" / ")}）`);
    process.exit(1);
  }

  const line = `${key} = "${normalized}"`;
  const lineRe = new RegExp(`^${key}\\s*=.*$`, "m");
  if (lineRe.test(toml)) {
    toml = toml.replace(lineRe, line);
  } else if (/^\[vars\]\s*$/m.test(toml)) {
    toml = toml.replace(/^\[vars\]\s*$/m, `[vars]\n${line}`);
  } else {
    toml += `\n[vars]\n${line}\n`;
  }
  changed = true;
  console.log(`[inject-build-vars] wrangler.toml に ${line} を注入しました`);
}

if (changed) writeFileSync(FILE, toml);
else console.log("[inject-build-vars] ビルド変数なし: wrangler.toml は変更しません");
