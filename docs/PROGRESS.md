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

## Phase 4 — リマインダーのイベント駆動化（DO Alarms、2026-11-29 追加指令）

- [x] Free 枠を公式ドキュメントで確認し DESIGN.md §12.8 に記録（DO リクエスト 100,000/日、行書き込み 100,000/日、Duration 13,000 GB-s/日、保存 5GB。Free で作れるのは SQLite-backed のみ。想定トラフィックの消費見積もりは枠の約1%）
- [x] migration 0003（reminder_deliveries = 配送 claim/記録、scheduler_state = DO 簿記）
- [x] 実装: src/worker/scheduler.ts（ユーザー単位 DO、保持するのは Alarm のみ）、src/worker/reminders-core.ts（wake 算出・claim・配送・再試行バックオフ 60s→5m→15m→1h→4h・最大5試行・404/410 は購読削除、alarm 同期、reconcile）。再スケジュール契機は /api/sync・/api/chat・/api/chat/confirm・/api/undo・/api/tasks 系・/api/push/subscribe の完了後と /api/me（1時間スロットル付き reconcile）。アカウント削除で DO を destroy
- [x] 相乗り配送は claim 共有のまま「Alarm 管理外ユーザー（scheduler_state なし/26時間超）専用フォールバック」に限定（push.ts の runReminders をゲート化）
- [x] テスト: 新規19件（claim 冪等性・奪取、再試行、410 剪定、上限到達、wake 算出、alarm 同期の再設定抑制・30日キャップ、DO アダプタ、相乗りゲート）。全体 142/142 通過、型チェック・ビルド・秘密スキャン clean
- [x] ローカル Miniflare 実起動確認: AI バインディングを外した一時設定で wrangler dev を起動し、セッション付き /api/sync で25秒後のリマインダーを登録 → scheduler_state に next_alarm_at が記録され、API トラフィックなしで Alarm が発火し、予定時刻の143ms後に reminder_deliveries へ no_subscription（ローカルに VAPID/購読なしのため）として記録、reminders.sent_at も打たれた
- [x] 本番: migration 0003 適用（4ステートメント全 ok）、デプロイ（2026-11-29 09:16 UTC、APP_VERSION 0d78a7a、DO namespace は初回マイグレーションで作成）、読み戻し検証（バインディング9件＝AI/APP_VERSION/ASSETS/DB/GOOGLE_CLIENT_ID/GOOGLE_CLIENT_SECRET/REMINDER_SCHEDULER/SESSION_SECRET/VAPID_PRIVATE_JWK、秘密4件も継承を確認）、スモーク（/api/health ok・/ 200・/privacy 200・/api/me 401・/auth/google 302 で正常）
- [x] 本番計測（2026-11-29 09:31〜09:35 UTC）: 計測用ユーザー＋購読（受け口は webhook.site のスタンドイン endpoint、応答200）を用意し、実 API（/api/sync）で +120s/+240s/+360s のリマインダー3件を登録。アプリ側トラフィックなしで DO Alarm が発火し、reminder_deliveries に3件とも status=sent・attempts=1・push 応答 200 で記録。遅延（予定時刻→送信完了）は 0.673s / 0.663s / 0.723s（平均 0.686s、最大 0.723s）、成功率 3/3 = 100%。受け口側の受信ログでも VAPID Authorization ヘッダ付き POST 3件の到達を確認。計測後は DELETE /api/me で計測ユーザーを削除（DO destroy 含む）、残存0件を確認。これはサーバー側の送信証跡であり、実機での受信確認は未実施（親と本人が別途実施）

デプロイ順序の判断（Alarms と F1〜F7 の同日実施について）: Alarms を先に単独で本番反映し計測まで済ませてから、F1〜F7 を次のデプロイで入れる。理由は、Alarms は配送経路そのものの変更であり、本番での切り分け（障害時にどちらの変更が原因か）を可能にするため。F1〜F7 はクライアント側に閉じており、Alarms の計測を妨げない。

計測時の知見: VM の python urllib からのリクエストはゾーンの Bot チェックに 403 (error code: 1010) で遮断され Worker に到達しない（curl は通過）。計測ドライバはブラウザ相当の User-Agent を付けること。また秘密 PUT はその都度新バージョン＋新デプロイ（100%）を自動生成する（バインディング構成は同一に保たれることを v16/v20 で比較確認済み）。

## Phase 4.1 — 本番 E2E で見つかったクライアント不具合 F1〜F7 の修正（2026-11-29）

- [x] F1 タイトル整形: 共有フォールバック抽出器（src/shared/extract.ts）のタイトル整形を修正。原因は、除去した日付フラグメントに付着した助詞（明日の・15時に・月曜までに）が残存したこと、英語では曜日フラグメントが小文字化されたテキストに対してマッチするため大文字の "Friday" が除去できず "by" も残ったこと、アラビア語のタンウィンは ا の前後に付く2表記があり片方しかマッチしなかったこと。フラグメント除去時に助詞ごと取り除き、大文字小文字を区別せず、タンウィン両表記に対応し、端の前置詞・孤立した発音記号を polish で除去。E2E の4例をそのままテストに固定
- [x] F2 ローカル重複検出: 重複ルール（正規化タイトル＋期限日の一致、未完了タスク対象）を src/shared/dedupe.ts に共有化し、サーバーの executeCreate も同じ関数に載せ替え。ローカル作成でも同じ基準で弾き、srv.duplicatesSkipped の多言語文で通知
- [x] F3 ローカル繰り返し: 完了時に次回を生成する純粋関数 buildNextOccurrence を shared/recurrence.ts に追加し、store.updateTaskLocal が「未同期のローカルタスク」に限って生成（アカウントのタスクは sync の updateTask 遷移でサーバーが生成するため、二重生成を避ける切り分け）。生成タスクは通常のローカルタスクとして同期キューに載る
- [x] F4 オフラインバナー: 原因は2つ。(1) バナーが position: fixed でヘッダー上に重なり、テーマボタンと言語セレクタを覆っていた。(2) 表示条件が「未送信 ops 数 > 0」で、ローカルモードでは ops が原理上排出されず（未ログイン時は sync しない）、オンラインでもバナーが張り付いた。バナーをアプリ列内の in-flow 配置（ヘッダーの上、重ならない）に変更し、表示条件を「オフライン時、またはログイン済みで同期バックログが滞留した時のみ」に変更（store.bannerVisible）。online イベントと同期成功（キュー排出）で速やかに消える
- [x] F5 初回送信ハングと消失: 原因は /api/chat にタイムアウトがなくコールドスタート時に長時間無応答になり得たことと、チャット履歴が DOM のみに存在し再読み込みで消えたこと。ユーザーメッセージを非同期処理の前に IndexedDB へ永続化（DB v2 に chat ストア追加、同一ミリ秒の順序保証に単調 seq を付与）、/api/chat に30秒タイムアウトを付け、失敗・タイムアウト時はローカルエンジンが必ず返信を描画する。ローカルモードでも履歴が永続化され、起動時に復元される（ログイン時はサーバー履歴が正本で、空のときだけローカルログを保持）
- [x] F6 ローカル会話操作: src/client/localchat.ts にサーバー実行器と同じ規則のローカル実行器を実装（fallbackIntent・resolveTargets・partitionDrafts を共有）。対象が一意な完了・延期は即時実行、削除と曖昧な対象（スコア差が小さい・4件超）は確認バブル経由、一括削除は scope 指定＋確認、アジェンダ・優先順位提案・検索・Undo にも応答する。曖昧な場合はタスク化せず確認を出す
- [x] F7 タグフィルタ意味論: 一覧の組み立てを src/client/taskview.ts に統一。サブタスクは親の下にのみ表示され、かつ自身が有効なフィルタ（タグ・検索・状態）を通過した場合だけ表示される。従来は子が無条件に付随表示され、タグなしサブタスクがタグ絞り込み結果に混入していた。フィルタに一致する子がいる親は、親自身が一致しなくても子への到達可能性のため表示する
- [x] テスト: 全体 176/176 通過（従来142＋新規34: F1 固定ケース4、dedupe 4、localchat 12、taskview 5、store 7＝F3 spawn・F4 predicate・F5 永続化、recurrence builder 2）。targets.ts は worker から shared へ移動しクライアントと共有
- [x] 本番デプロイ（2026-11-29 09:36 UTC、APP_VERSION 19bf1fe）: DO namespace は既存のためマイグレーション再実行なし、読み戻しでバインディング9件と DO namespace の存在を確認、スモーク全正常（/api/health ok・/ 200・/api/me 401・/privacy・/terms 200、新クライアントバンドル配信を確認）
