# RUNBOOK — Yunedia Tasks 運用手順

対象: Worker `task-management`（https://task-management.yunedia.com）、D1 `task-management-db`（id: 6a0111b6-a3f5-46eb-8b42-cefe70d6afc1）、Cloudflare アカウント bcfe08aa0c948734fe28c1b99e977b43。

API 操作はこの VM では `python3 ~/workspace/custom-connectors/custom.cloudflare/bin/cf.py <METHOD> <path> --json '<body>'` を使う（wrangler は未認証）。

## ヘルスチェック

- `curl https://task-management.yunedia.com/api/health`
  - 正常: `{"ok":true,"db":true,"ai":true,"version":"<git短縮ハッシュ>"}`
  - `db:false` → D1 障害またはバインディング喪失。デプロイ直後なら設定読み戻し（下記）を確認
  - `version` が想定コミットと違う → デプロイ未反映

## ログ

- Workers observability は有効。Cloudflare ダッシュボード → Workers & Pages → task-management → Logs で実行ログを確認できる（保持は無料枠の範囲）。
- エラー応答は JSON `{"error": "..."}`。主なコード: unauthorized(401), csrf_failed(403), rate_limited(429), invalid_input(400)。

## デプロイ（正規手順）

```bash
cd ~/workspace/task-management
npm test && npm run typecheck && node scripts/secret-scan.mjs
python3 scripts/deploy.py --build
```

- deploy.py はアセット＋Worker を Direct Upload し、最後に設定を読み戻して全バインディング（ASSETS/DB/AI/APP_VERSION＋秘密4件）の存在を検証表示する。`WARNING: missing bindings` が出たら即ロールバックを検討。
- **メタデータに秘密バインディングを含めないこと。** 名前だけの secret_text は error 10021 で失敗し、失敗した PUT でも壊れたデプロイメントが有効化され得る（2026-11-29 に実際に発生）。秘密はスクリプトレベルの設定として自動で引き継がれる。

## ロールバック

1. バージョン一覧: `GET /accounts/<acct>/workers/scripts/task-management/deployments` で過去の version_id を確認（または versions エンドポイント）。
2. 正常だったバージョンへ戻す:
   `POST /accounts/<acct>/workers/scripts/task-management/deployments --json '{"versions":[{"version_id":"<id>","percentage":100}]}'`
3. `curl https://task-management.yunedia.com/api/health` と `/` の 200 を確認。
- 実績: 2026-11-29、Phase 0 版 b4290700 へロールバックして復旧（deployment cc24688a）。

## DB マイグレーション

- 適用: `python3 scripts/apply-migration.py migrations/NNNN_*.sql`（冪等でないため二重適用しない。適用前に D1 の状態を確認）。
- ロールバック方針: 0002 は追加のみ（列追加＋新規テーブル）。戻す必要がある場合は、追加列は残置しても旧コードは動作する（旧コードは新列を参照しない）。テーブル削除が必要な場合のみバックアップ取得後に手動 SQL で対応し、実施内容を PROGRESS.md に記録する。
- 本番データのバックアップ: D1 のエクスポートはダッシュボード（D1 → task-management-db → Export）または API の export エンドポイントを使う。

## リマインダー配送と cron

- 現状: アカウントの cron 枠（Free で5件）が他サービスで満杯のため、本アプリのスケジュールは未登録。配送は API リクエスト相乗り（4分バケットで代表1リクエストが実行）で行われる。
- cron 枠が空いたら定時配送へ移行（1コマンド）:
  `PUT /accounts/<acct>/workers/scripts/task-management/schedules --json '[{"cron":"*/5 * * * *"}]'`
  登録後は `GET .../schedules` で読み戻して確認。scheduled ハンドラは実装済みで、登録した時点で自動的に働く（相乗り実行と併用しても二重送信にはならない。送信済みは sent_at で管理）。

## 秘密のローテーション

- SESSION_SECRET: 新値を生成して秘密を再設定すると全セッションが失効する（全員再ログイン）。`python3 scripts/set-secrets.py` は Google 分と一緒に再設定する形なので、単独ローテーション時は secrets エンドポイントへ直接 PUT する。
- GOOGLE_CLIENT_SECRET: Google Cloud Console（プロジェクト task-management-516208）で新しいシークレットを発行 → ダウンロード JSON を set-secrets.py に渡す → 旧シークレットを Console 側で無効化。JSON ファイルは使い終わったら必ず削除。
- VAPID_PRIVATE_JWK: `node scripts/gen-vapid.mjs <tmpfile>` → `python3 scripts/set-secrets.py --vapid <tmpfile>` → tmpfile 削除。差し替えると既存の Push 購読はすべて無効になる（公開鍵が変わるため）。再購読が必要。

## レート制限・AI 上限の調整

- 値はコード内定数: 変更系 120/分・チャット 30/分（src/worker/index.ts）、AI ユーザー 200/日・全体 800/日（src/worker/chat.ts の AI_USER_DAILY_CAP / AI_GLOBAL_DAILY_CAP）。変更はテスト込みで通常デプロイ。
- 利用量の確認: D1 の usage_counters をクエリ（scope='ai' が AI 回数、'rl'/'rl-chat' がレート制限カウンタ、'cron' が相乗り実行の選挙記録）。

## CI/CD

- `.github/workflows/ci.yml`: push/PR で secret-scan・型チェック・テスト・ビルド。
- `.github/workflows/deploy.yml`: 手動実行のみ。リポジトリシークレット CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID が必要。
- CI 用 API トークンは作成済み: 名前 `task-management-ci`（id f33a9b3aeef4dacbea99dcd19d5523e1、権限は Workers Scripts Write + D1 Write、このアカウントのみ）。値は一度だけ表示される性質のため、発行時に VM 内の保護ファイルへ保存してある（引き継ぎ手順は親エージェント側の記録に従う）。GitHub シークレットへ登録したら VM 側のファイルは削除すること。
- ワークフローファイルは GitHub 側に Web UI で配置する（connector 経由では .github/workflows を push できない）。正本は docs/ci/ にも保存してある。
