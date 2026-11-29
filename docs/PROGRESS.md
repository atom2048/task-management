# PROGRESS — 商用品質拡張（2026-11-29 指令）

作業の正本ログ。中断時はここから再開する。検証していないものを検証済みと書かない。

## 環境の固定事実

- D1 `task-management-db` = `6a0111b6-a3f5-46eb-8b42-cefe70d6afc1`（2026-11-29 作成、アカウント 10/10 上限到達）
- Google OAuth client ID: `385357696776-l2r3okkq88jg3kj9qmvs1erv5hpugdp0.apps.googleusercontent.com`（project task-management-516208、同意画面は本番公開済み）
- Cloudflare API は cf.py（surrogate）経由のみ。wrangler は VM 上で未認証。
- デプロイは Workers Static Assets Direct Upload（scripts/deploy.py）。

## Phase 0 — 本番ベースライン ✅ 完了（2026-11-29）

- [x] D1 作成（id は上記）
- [x] マイグレーション 0001 を本番 D1 へ適用（scripts/apply-migration.py、9文すべて成功）
- [x] scripts/deploy.py 実装と初回デプロイ（Direct Upload、script modified 2026-11-29T08:21:24Z）
- [x] シークレット3件設定（scripts/set-secrets.py、API の secrets 一覧で名前を確認）
- [x] クライアントシークレット JSON を shred 削除（設定と確認の完了後）
- [x] カスタムドメイン接続（domain id c2bc8d0a476445c1f84d51402f79f81ee321470c、証明書発行済み）
- [x] curl スモーク: `/` 200 HTML（title「Tasks — AI Task Manager」）、`/privacy` 200、`/terms` 200、`/api/me` 401 `{"error":"unauthorized"}`、`/auth/google` 302 → accounts.google.com（client_id・redirect_uri・PKCE S256 challenge を確認）

注意: 引き継ぎ資料の zone_id は1桁欠落していた。実際の zone_id は `96015ab5e625d07d8f2c9c5c88b737e9`（workers/domains 一覧で確認）。scripts/cfutil.py には実値を入れた。

## Phase 1 — 機能拡張

- [x] Stage A: データ・同期基盤（migration 0002、IndexedDB、同期エンジン、冪等性、ログイン時マージ）— ローカル実装＋統合テスト完了、本番適用は Phase 2
- [x] Stage B: 対話型操作（intent、確認フロー、Undo、重複防止、サーバー側12言語メッセージ）— 統合テスト（fake D1）で検証済み
- [x] Stage C: 繰り返し、リマインダー、Web Push、サブタスク、タグ、ビュー — Push 暗号は独立実装との相互検証テスト通過。VAPID 秘密設定と cron 登録は Phase 2 で実施
- [x] Stage D: UI/UX（ダークモード、スワイプ、スケルトン、楽観的更新、Reduced Motion 監査）— CSS 実装完了、実機確認は Phase 2 の E2E 手順書側
- [x] Stage E: セキュリティ・コストガード（CSP、レート制限、AI上限、アカウント削除、エクスポート、秘密検査）— テスト115件通過、スキャン clean
- [x] Stage F: i18n 完全対応（新規キー12言語、サーバーメッセージカタログ、通知文、日付解釈テスト）— テスト123件通過

## Phase 2 — 検証（2026-11-29 完了）

- [x] 全テスト 123 件通過・型チェック・ビルド（最終コード）
- [x] migration 0002 を本番 D1 に適用（24 ステートメント全 ok）
- [x] VAPID 鍵ペア生成 → VAPID_PRIVATE_JWK を秘密として設定（HTTP 201）→ 鍵ファイルは削除済み
- [x] 本番再デプロイ（run_worker_first=true、APP_VERSION 追加、デプロイ後に設定を読み戻して全バインディング確認）
- [x] 本番 API 検証（curl）: `/` 200（セキュリティヘッダ付き）、/privacy・/terms 200、/api/health `{ok:true,db:true,ai:true}`、未認証は 401、/auth/google は正しい client_id/redirect_uri で 302、新シェル配信を確認
- [x] docs/E2E.md（ブラウザ E2E 手順書）
- 障害記録: デプロイのメタデータに秘密バインディングを含めたため PUT が 10021 で失敗し、壊れたデプロイメント（秘密のみバインド）が有効化され `/` が 500/1101 になった。直前の正常バージョン b4290700 へ deployments API でロールバックし復旧（deployment cc24688a）。以後メタデータに秘密を含めず、deploy.py に設定読み戻し検証を組み込んだ
- 制約: cron 枠（アカウント全体5件）が他サービスで満杯のためスケジュール登録は 10072 で拒否。リマインダー配送は API 相乗り実行へ切替（DESIGN.md §12.7）。cron 枠を空けるかはオーナー判断

## Phase 3 — CI/CD・監視・ロールバック（2026-11-29）

- [x] .github/workflows（ci.yml / deploy.yml）作成＋ docs/ci/ に正本コピー。GitHub への配置は connector がワークフローを push できないため、親エージェントが Web UI で配置する
- [x] /api/health（Stage E で実装、本番応答確認済み）、docs/RUNBOOK.md（ヘルスチェック、ログ、ロールバック実績手順、マイグレーション方針、cron 移行コマンド、秘密ローテーション）
- [x] CI 用 API トークン作成済み: 名前 task-management-ci（id f33a9b3aeef4dacbea99dcd19d5523e1、Workers Scripts Write + D1 Write、このアカウントのみ）。値は保護ファイル経由で親エージェントへ引き継ぎ、GitHub シークレット登録後に削除する
