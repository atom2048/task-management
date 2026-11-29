# 設計ドキュメント — AIタスク管理アプリ「Tasks」

公開URL（予定）: https://task-management.yunedia.com
状態: 設計＋ローカル実装完了（本番デプロイは未実施。手順は `docs/DEPLOY.md`）

## 1. 概要

モバイルファーストのAIタスク管理Webアプリ。起動直後に全画面チャットが開き、自然言語で話しかけるだけでタスクの抽出・分類・期限設定・優先順位付けが行われる。タスク一覧画面では検索・フィルタ・編集・完了操作ができる。認証はGoogle OAuthのみ。多言語は Yunedia Tools と同一の12言語（en / ja / es / fr / de / pt-BR / ko / zh-Hans / zh-Hant / hi / ar / id）、デフォルトは英語、端末言語の自動検出と手動切替に対応し、切替後はUI全体がその言語に統一される（RTL言語 ar では `dir=rtl` も切替）。

## 2. 技術選定と理由

| 領域 | 選定 | 理由 |
|---|---|---|
| 実行基盤 | Cloudflare Workers（単一Worker） | エッジ実行で低遅延。静的配信・API・認証・AI呼び出しを1デプロイ単位に集約でき、無料枠（10万リクエスト/日）内で個人利用規模を十分に賄える。 |
| 静的配信 | Workers Static Assets | Workerと同じドメインでフロントを配信。`run_worker_first` で `/api/*` と `/auth/*` のみWorkerを先行させ、それ以外はアセット配信＋SPAフォールバックにする。PagesではなくWorkersに寄せることでAPIと同一オリジンにでき、CORS・クッキー周りが単純になる。 |
| フレームワーク | なし（素の fetch ハンドラ） | ルーティングは10本程度で、フレームワークを持ち込む利益より「依存ゼロ・監査容易・コールドスタート最小」を優先した。 |
| フロントエンド | バニラ TypeScript + Vite | 起動速度とバンドルサイズを最優先。ビルド成果物は JS 44KB（gzip 15KB）。フレームワークなしでも画面はチャット＋リスト＋シートの3つで完結する。 |
| DB | Cloudflare D1（SQLite） | ユーザー・セッション・タスク・チャット履歴はリレーショナルで素直。無料枠は 5GB / 読み取り500万行/日 / 書き込み10万行/日で、このアプリの規模では過剰なほど十分。マイグレーションは wrangler 標準機能を使う。 |
| セッション | 署名付きクッキー＋D1セッションレコード | クッキーには不透明トークン＋HMAC-SHA256署名だけを入れ、実体はD1に保存（トークン自体はSHA-256ハッシュで保存）。サインアウトで即時失効でき、クッキー改ざんも検出できる。KVよりD1を選んだのは、既にD1を使うため依存を増やさないことと、失効・一覧の整合性が取りやすいため。 |
| AI | Workers AI `@cf/meta/llama-3.1-8b-instruct-fast`（JSON Mode） | 構造化出力（`response_format: json_schema`）対応モデルの中で最も安い部類。抽出は短い入出力で済むため70B級は過剰。モデルIDは `src/worker/ai.ts` の1定数に集約し、モデルカタログの変化に1行で追従できる。 |
| 認証 | Google OAuth 2.0（Authorization Code + PKCE S256）を fetch で直接実装 | `openid-client` 等のライブラリなしで実装可能（認可URL生成・トークン交換・userinfo取得の3ステップのみ）。依存ゼロで監査しやすい。スコープは `openid email profile` の最小限。 |
| PWA | 手書き manifest + Service Worker | アプリシェルをキャッシュして即時起動とオフライン閲覧を実現。APIはキャッシュせず、オフライン時の変更はクライアント側キューに積んで再接続時に再生する。 |

### 調査根拠（公式ドキュメント、2026-11-29確認）

- Workers AI JSON Mode（対応モデル一覧・`response_format` の仕様）: https://developers.cloudflare.com/workers-ai/features/json-mode/
- Workers AI 料金（無料枠 10,000 ニューロン/日、超過は $0.011/1,000 ニューロン）: https://developers.cloudflare.com/workers-ai/platform/pricing/
- Workers Static Assets: https://developers.cloudflare.com/workers/static-assets/
- D1: https://developers.cloudflare.com/d1/
- Google OAuth 2.0（Webサーバー向けフロー・PKCE）: https://developers.google.com/identity/protocols/oauth2/web-server
- 12言語セットの出所: `~/workspace/yunedia-tools-growth/packages/i18n/src/index.ts` の `releasedLocales`（= `locales` 全12件: en, ja, es, fr, de, pt-BR, ko, zh-Hans, zh-Hant, hi, ar, id）。本アプリも同一セット・同一ロケールコードを採用した。

## 3. 構成図

```
[ブラウザ / PWA]
  │  HTTPS (同一オリジン)
  ▼
[Cloudflare Worker: task-management] ── run_worker_first: /api/*, /auth/*
  ├─ /auth/google, /auth/callback ──► Google OAuth (accounts.google.com / oauth2.googleapis.com)
  ├─ /api/* ──► D1 (users / sessions / tasks / chat_messages)
  ├─ /api/chat ──► Workers AI (env.AI.run, JSON Mode)
  │                 └─ 失敗時 ► 正規表現フォールバック抽出 (shared/extract.ts)
  └─ それ以外 ──► Workers Static Assets (dist/client, SPAフォールバック)
```

## 4. データモデル（D1）

- `users`: id (UUID), google_sub (UNIQUE), email, name, picture, locale, created_at, updated_at
- `sessions`: id = SHA-256(セッショントークン), user_id (FK), created_at, expires_at（30日）
- `tasks`: id, user_id (FK), title, notes, due_at（UTC ISO、NULL可）, priority (high/medium/low/none), category (work/personal/shopping/health/finance/study/other), done, source (chat/manual), created_at, updated_at
- `chat_messages`: id, user_id (FK), role (user/assistant), content, created_at

マイグレーション: `migrations/0001_init.sql`。

## 5. API設計

| メソッド・パス | 認証 | 内容 |
|---|---|---|
| GET /auth/google | – | state＋PKCEチャレンジを生成し、署名付き短期クッキーに保存してGoogleへ302 |
| GET /auth/callback | – | state照合→コード交換→userinfo取得→ユーザーupsert→セッション発行→ `/` へ302 |
| POST /auth/signout | 要 | セッションをD1から削除しクッキーを失効 |
| GET /api/me | 要 | ログインユーザー情報 |
| PATCH /api/me | 要 | locale（言語設定）の保存 |
| GET /api/tasks?q= | 要 | 一覧（期限・完了でソート）。q はタイトル/メモ/カテゴリの部分一致検索 |
| POST /api/tasks | 要 | 手動作成。期限は `dueLocal`（ユーザーTZの壁時計）で受け取りUTCへ変換 |
| PATCH /api/tasks/:id | 要 | 編集（タイトル・期限・優先度・カテゴリ・メモ・完了） |
| DELETE /api/tasks/:id | 要 | 削除 |
| GET /api/chat | 要 | チャット履歴（最新200件） |
| POST /api/chat | 要 | 本文＋タイムゾーン＋ロケールを受け、AI抽出→タスク作成→履歴保存。応答に作成タスク・返信文・使用エンジン（ai/fallback）を含む |

## 6. AI抽出の設計

プロンプト（`src/worker/ai.ts`）: システムプロンプトに「現在のローカル日時・曜日・タイムゾーン」を埋め込み、相対日付（tomorrow / next Monday / 来週金曜など）をその基準で解決させる。出力は JSON Schema で固定する。

スキーマ（`src/shared/extract.ts` の `EXTRACTION_JSON_SCHEMA`）:

```json
{
  "tasks": [{
    "title": "string",
    "due_local": "YYYY-MM-DDTHH:mm | null（ユーザーTZの壁時計）",
    "priority": "high|medium|low|none",
    "category": "work|personal|shopping|health|finance|study|other",
    "notes": "string | null"
  }],
  "reply": "string（ユーザーの言語での短い確認文）"
}
```

- モデル出力は無条件に信用せず、`validateExtraction()` で検証・サニタイズする（不正な日付は null に、未知の列挙値は既定値に、タイトル空は除外、上限10件）。
- 日時解決: クライアントが IANAタイムゾーンを送り、サーバーが `due_local` → UTC変換を `Intl` ベースで行う（`src/shared/datetime.ts`、DST対応の2パス変換）。DBにはUTCで保存し、表示時にクライアントTZへ戻す。

### フォールバック（AIが止まってもタスク化は止まらない）

次のいずれかで正規表現ベースの決定的抽出（`fallbackExtract`）に自動で切り替わる: AIバインディング未設定、`AI_MOCK=1`、AI呼び出しの例外、JSON Mode未達、検証失敗、無料ニューロン枯渇（429）。フォールバックは英語・日本語の日付表現（tomorrow / 明日 / next Friday / 来週金曜 / 明示日付 / 時刻表現・午前午後）、優先度キーワード、カテゴリキーワード、複数タスク分割（改行・読点・"and" 等）に対応する。フォールバック使用時はクライアントがその旨をローカライズして表示する。

### ローカル開発

`AI_MOCK=1`（`.dev.vars`）でAI呼び出しを無効化し、フォールバックのみで全機能を開発できる。なお `wrangler dev` はAIバインディングがあるとリモートプロキシ（要Cloudflareログイン）を要求するため、完全オフラインで起動したい場合はAIバインディングを外した設定で起動する（検証済みの手順は DEPLOY.md のトラブルシュート参照）。

## 7. i18n設計

- 辞書は `src/client/locales/<locale>.json` のフラットなキー＝文字列。英語が正本（61キー）。
- 全言語でキー欠落ゼロ・プレースホルダ一致を自動テストで保証（`tests/i18n.test.ts`）。
- 検出順序: localStorage の保存値 → `navigator.language` のマッピング（zh-TW/HK→zh-Hant、pt→pt-BR 等）→ en。
- 切替時は `document.lang` / `dir` を更新し、全UI文字列を再描画する。日付・時刻の表示は `Intl.DateTimeFormat(選択ロケール)` を使う。
- ログイン中は選択ロケールを `/api/me` に保存し、次回ログイン時も維持する（現状は端末側 localStorage が主、サーバー保存は補助）。

## 8. PWA設計

- `public/manifest.webmanifest`（standalone、アイコン 192/512 PNG＋SVG、maskable 512）。
- `public/sw.js`: アプリシェルをプリキャッシュ。静的アセットは stale-while-revalidate、ナビゲーションは network-first→キャッシュ。`/api`・`/auth` は一切キャッシュしない。
- オフライン時: 閲覧はキャッシュとメモリ上の状態で継続。チャット送信とタスク変更は localStorage キューに積み、`online` イベントで順次再生する。オフライン状態はバナーで明示する。

## 9. セキュリティ

- OAuth: state（CSRF対策、署名付きクッキーで保持）＋ PKCE S256。コールバックで state を照合。`email_verified` が真のGoogleアカウントのみ許可。スコープは最小（openid email profile）。
- セッション: 不透明トークン（32バイト乱数）をHMAC署名付きクッキーで運び、D1にはハッシュのみ保存。クッキーは HttpOnly / Secure / SameSite=Lax、30日で失効、サインアウトで即時失効。SESSION_SECRET 未設定時は検証がフェイルクローズ（401）になる。
- CSRF: SameSite=Lax に加え、変更系リクエストでは Origin/Referer の同一ホスト照合を行う。
- XSS: クライアントはユーザー文字列を `textContent` またはエスケープ済みHTMLでのみ描画。AI出力はサーバー側で長さ制限・列挙値検証済み。
- 秘密情報: GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET / SESSION_SECRET は wrangler secret / .dev.vars のみ。リポジトリに実値は入れない。
- その他: チャット本文は4,000字上限、抽出タスクは1メッセージ10件上限。他ユーザーのタスクには user_id 条件でアクセス不可（全クエリに所有者条件）。

## 10. コスト見積もり（無料枠に収まる根拠）

想定規模: 個人〜小規模（1日あたり数百リクエスト、AI抽出 数十〜数百回）。

| サービス | 無料枠 | 想定使用量 | 判定 |
|---|---|---|---|
| Workers | 100,000 リクエスト/日、CPU 10ms/リクエスト | 静的配信はアセット側で処理されWorker実行は主にAPI分のみ。AI待ち時間はCPUに算入されない | 十分に内側 |
| Workers AI | 10,000 ニューロン/日 | 抽出1回は入力約600トークン＋出力約200トークン。llama-3.1-8b-instruct-fast の単価（入力 $0.045 / 出力 $0.384 per 100万トークン ≒ 入力 約4,100 / 出力 約34,900 ニューロン per 100万トークン）で約 2.5 + 7 ≒ 10 ニューロン/回 → 1日およそ1,000回まで無料枠内 | 個人利用では十分。枯渇時はフォールバックが継続動作 |
| D1 | 5GB、読取500万行/日、書込10万行/日 | タスク数千件でもMB級 | 十分に内側 |
| Static Assets | Workerに同梱、追加費用なし | JS/CSS/アイコンで約60KB | 内側 |

結論: 想定規模では月額0円。課金が発生しうるのは Workers Paid へ移行した場合のみで、本構成は Free プラン前提。

## 12. 拡張設計（2026-11-29 商用品質拡張）

進行状況の正本は `docs/PROGRESS.md`。以下は段階ごとの技術選定と理由。

### 12.1 Stage A — データ・同期基盤

| 領域 | 選定 | 理由 |
|---|---|---|
| クライアント正本 | IndexedDB（依存なしの薄いラッパ `src/client/store.ts`） | localStorage は同期API・容量（約5MB）・構造化データで不利。タスク＋タグ＋同期待ちキューを分離ストアで保持し、未ログインでも全機能が動く。 |
| 同期プロトコル | `POST /api/sync`（バッチ push）＋ `GET /api/sync?since=`（差分 pull） | 既存RESTを壊さず、オフラインキューの再生と複数端末同期を1経路に集約できる。 |
| 競合解決 | タスク単位の Last-Write-Wins（`updated_at` 比較）、削除はトンボストーン（`deleted_at`）で同じ土俵に載せる | 個人利用規模ではCRDTの複雑さに見合わない。ルールが単純で、サーバー・クライアント双方で決定的に再現できる。 |
| 冪等性 | 操作ごとの冪等キー（UUID、ログイン時マージは `merge:<taskId>` の安定キー）＋サーバー側 `idempotency_keys` に初回結果を保存して再送時は再生 | 再送・回線断絶・マージ再実行でも重複登録が起きないことを、キーではなく保存済み結果の再生で保証する。 |
| ログイン時マージ | ローカルタスクは作成時からUUIDを持ち、そのままアカウントへ upsert | IDの付け替えが不要で、マージが「通常の同期」と同じ経路で完結する。 |
| Undo | サーバー `action_log`（group_id で一括操作を束ねる）＋クライアント側インメモリスタック（未ログイン時） | 復元に必要な事前スナップショットを全変更経路（REST/同期/チャット）で一元記録する。削除はソフトデリートなので復元が即時にできる。 |
| 日付のみの期限 | `due_has_time` フラグで「日付のみ」と「日時指定」を区別 | 時刻未指定を 09:00 等で捏造しないための表現。AI には `due_has_time=false` とプレースホルダ時刻を返させ、UI は日付だけを表示する。 |
| テスト基盤 | Node 24 組み込み `node:sqlite` の上に D1 互換アダプタ（`tests/helpers/fake-d1.ts`） | 実マイグレーションをそのまま流してデータ層を統合テストできる。追加依存なし。 |

マイグレーション `0002_expansion.sql` は完全に追加のみ（既存データ保持）。

### 12.2 Stage B — 対話型操作

| 領域 | 選定 | 理由 |
|---|---|---|
| 意図表現 | 単一の ChatPlan JSON Schema（action / tasks / target_query / target_indexes / scope / due_local / new_title 等） | 抽出と操作を1つの検証済み構造に統一する。ユーザーの発話はモデルの「データ」であって指示にはならず、DBへ影響する経路はスキーマ検証＋サーバー側ターゲット解決のみ（プロンプトインジェクション対策）。 |
| ターゲット解決 | サーバー側で実施（要約リストのインデックス＋正規化部分一致＋トークン重なりスコア） | モデルの指定を無条件に信用しない。同点に近い複数候補は「曖昧」として確認に回す。 |
| 確認フロー | `pending_actions`（10分で失効）に保留し、`/api/chat/confirm` で実行 | 削除系と曖昧な操作は必ず確認を挟む。キャンセル・期限切れでは何も変更しない。 |
| 重複防止 | サーバー側で「正規化タイトル＋期限日」が一致する未完了タスクを重複としてスキップし、件数を返信に明示 | AI・フォールバック双方の経路で同じ判定が効く。 |
| フォールバック意図判定 | 決定的パターン（`src/shared/intent.ts`）。完全なコマンド文型は英・日、その他10言語は主要コマンド語 | AI停止時も主要操作が使える。「Dentist today at 3pm」のような作成文を予定照会と誤判定しないよう、today 意図は疑問形のときだけ発火させる。 |
| 履歴の多言語化 | アシスタント返信を i18n キー＋パラメータで保存（`chat_messages.i18n_key/i18n_params`）し、表示時に現在ロケールで再レンダリング | v1 の「フォールバック返信が英語で保存される」制約を解消。カタログはクライアントと同一 JSON を共有（`src/shared/catalog.ts`）し、完全性テストの対象に含める。 |

### 12.3 Stage C — タスク機能

| 領域 | 選定 | 理由 |
|---|---|---|
| 繰り返し | ルールを JSON で保持（freq/interval/weekdays）。完了時に「予定されていた期限」から次回を計算し、完了側のルールを消すことで二重生成を構造的に防ぐ | 遅れて完了してもスケジュールがずれず、冪等性が状態遷移そのものに埋め込まれる。Undo はスナップショットからルールと生成分を巻き戻せる。 |
| Web Push | RFC 8291 暗号化＋RFC 8292 VAPID を WebCrypto で自前実装（`src/shared/pushcrypto.ts`、依存追加なし） | 送信側が Workers、購読側がブラウザという構成では標準プロトコル以外に選択肢がない。独立実装（Node crypto）との相互検証テストで暗号化の正しさを担保した。 |
| VAPID 鍵 | 秘密鍵は JWK 形式で Worker シークレットにのみ保持。公開鍵は秘密鍵から都度導出 | 公開鍵を別管理する不整合をなくす。生成は `scripts/gen-vapid.mjs`（Node 標準機能）。 |
| リマインダー送信 | Cron（5分間隔）→ `scheduled` ハンドラ → 期限到来分を送信し `sent_at` を記録 | 無料枠内（1日288回起動）。購読がない・配送不能な行も処理済みにして再試行ループを防ぐ。通知文はユーザーのロケールでサーバー側が生成する。 |
| サブタスク | `parent_id`（1階層のみ、親の削除で cascade）＋親カードに進捗表示 | 階層の深さ制限で UI と同期の複雑さを抑える。 |
| タグ | `tags`＋`task_tags`（多対多）、削除はソフトデリート | タスクと同じ同期・復元モデルに載せられる。 |

### 12.4 Stage D — UI/UX

- ダークモード: CSS 変数を `[data-theme="dark"]` と `prefers-color-scheme`（手動指定がない場合）で切替。手動トグルは localStorage に保存。コンポーネントの背景は変数経由に寄せ、残りの固定色はダーク用オーバーライドで対応。
- スワイプ: ポインタイベントで右スワイプ=完了トグル、左スワイプ=削除（Undo トースト付き）。方向は物理量（dx）で判定し、ヒント表示も物理端に置く（RTL でもジェスチャと表示が一致する）。実行時に `navigator.vibrate(10)` の触覚フィードバック。
- スケルトン: 初回読み込み中はシマー付きプレースホルダカードを表示（ローディングを表す意味のあるアニメーションのみ）。
- 楽観的更新: 全変更は IndexedDB への即時書き込み→再描画が既定で、ネットワーク完了を待たない（Stage A の設計がそのまま楽観的 UI になる）。
- Liquid Glass: 全ガラス面に共通の inset 上端ハイライト（素材の質感表現）を与え、意味のない装飾アクセントは入れない（Yunedia の Decorative Accent Policy に従う）。
- Reduced Motion: 既存の全般抑制に加え、スムーズスクロールとシマーを止める。
- ついでに修正: `.view` 等の `display` 指定が `[hidden]` を上書きする問題を `[hidden] { display: none !important }` で恒久対策。

### 12.5 Stage E — セキュリティとコストガード

| 領域 | 実装 | 理由・根拠 |
|---|---|---|
| セキュリティヘッダ | Worker が全レスポンス（静的アセット含む）に CSP・HSTS・nosniff・X-Frame-Options・Referrer-Policy・Permissions-Policy を付与。デプロイは `run_worker_first: true` に切替 | Direct Upload では `_headers` が効かないため Worker が唯一の強制点。CSP はアプリの実態（外部スクリプトなし、インラインスクリプトなし、画像は自前＋data:、接続は同一オリジンのみ）に合わせて最小権限にした。 |
| レート制限 | D1 カウンタでユーザー単位・分バケット: 変更系 120/分、チャット 30/分 | チャットは AI ニューロンを消費するため厳しめ。超過は 429 `rate_limited` でクライアントがローカライズ表示する。 |
| AI コスト上限 | ユーザー 200回/日、全体 800回/日（約8,000ニューロン相当で無料枠10,000/日に余裕を残す）。到達時はフォールバック抽出へ劣化し、クライアントに `ai_cap` 通知を表示 | 全体上限が異常時の遮断（anomaly cutoff）を兼ねる。劣化してもタスク登録自体は止まらない。 |
| アカウント削除 | `DELETE /api/me`（`{confirm:true}` 必須）。外部キーの cascade で全データ削除、セッションも消えるため即時失効 | GDPR 的な削除権の実装。クライアント側でも二重確認する。 |
| データエクスポート | `GET /api/export` がタスク（削除済み含む）・タグ・チャット履歴を JSON 添付で返す | ポータビリティ。自分のデータのみ（全クエリが owner スコープ）。 |
| シークレットスキャン | `scripts/secret-scan.mjs`（パターン照合、値は出力しない）。CI とデプロイ前チェックに組み込む | Google シークレット形状・秘密鍵ブロック・各種トークン形状・秘密系代入を検出。 |
| XSS 監査 | クライアントの全描画パスを確認: ユーザー/AI 由来テキストは `textContent` か `esc()` 経由のみ。`innerHTML` テンプレートにはエスケープ済み値だけが入る | チャット応答・タスク名・タグ名・AI 抽出結果のすべてが対象。 |
| ヘルスチェック | `GET /api/health`（公開）: D1 疎通と AI バインディング有無とバージョン（デプロイ時に git 短縮ハッシュを `APP_VERSION` として埋め込む）を返す | 監視用に最小情報のみ。ユーザーデータは含まない。 |

### 12.6 Stage F — 多言語化の完成

- UI 文字列は 139 キー × 12 ロケールでキー集合一致・プレースホルダ一致をテストで強制（サーバー側カタログ `srv.*` も同一 JSON を共有し同じテストの対象）。
- フォールバックの日付解釈を拡張: 英語・日本語は完全対応、その他10ロケールは「明日/今日」「N日後」「曜日名」「代表的な時刻表記（15h30、15 Uhr、오후 3시、下午3点 等）」に対応し、ロケール別の解釈テストで固定した。途中で見つけた落とし穴: JS の `\b` は ASCII 基準のため `amanhã` のような非ASCII末尾で境界が成立しない — Unicode 文字の否定先読みで回避。
- 通知文（Web Push）はサーバーがユーザーのロケールで生成する。
- RTL: CSS は論理プロパティ（inset-inline、margin-inline-start、text-align: start 等）を全面使用。物理指定が残るのは中央配置（方向中立）とスワイプヒント（ジェスチャ自体が物理方向のため意図的に物理端）だけ。`document.dir` はロケール連動。実機での RTL 目視確認は E2E 手順書（Phase 2）で親エージェントが実施する。

### 12.7 Phase 2 で判明した本番制約と対応

| 事項 | 内容 | 対応 |
|---|---|---|
| Cron 枠の上限 | Workers Free のアカウント全体の cron は5件までで、既存の他 Yunedia サービス（Connect、Network 本番/ステージング、Tools collect、Wadai）が全枠を使用済み。本アプリのスケジュール登録は error 10072 で拒否された | 他サービスの cron は変更しない。リマインダー配送は API リクエストに相乗りする相乗り実行（4分バケットで1リクエストが代表して実行）に切り替え、`scheduled` ハンドラは残置。cron 枠が空けば1コマンドで定時配送に移行できる（RUNBOOK 参照）。制約: アプリが一定時間使われていない間の定時配送は遅れる |
| デプロイ時の秘密バインディング | アップロードメタデータに secret_text を名前だけで含めると error 10021 で失敗し、失敗した PUT でも壊れたデプロイメントが作られ得る（実際に発生し、直前の正常バージョンへロールバックして復旧した） | メタデータに秘密を含めない方式に統一。秘密はスクリプトレベルの設定としてプラットフォームが次バージョンへ自動で引き継ぐ（設定読み戻しで毎回検証する手順を deploy.py に組み込んだ） |

### 12.8 リマインダー配送のイベント駆動化（Durable Objects Alarms、2026-11-29 追加指令）

相乗り配送（§12.7）を暫定措置と位置づけ、SQLite-backed Durable Objects の Alarms API によるイベント駆動方式へ置き換える。新規 Cron・新規 D1 は消費しない。

**Free プランの枠（2026-11-29 に公式ドキュメントで確認）**

| 項目 | Free 枠 | 出典 |
|---|---|---|
| DO リクエスト（Alarm 発火・RPC 呼び出しを含む） | 100,000 回/日 | https://developers.cloudflare.com/durable-objects/platform/pricing/ |
| DO Duration | 13,000 GB-s/日 | 同上 |
| SQLite 行読み取り | 5,000,000 行/日 | 同上 |
| SQLite 行書き込み（`setAlarm()` は1行書き込みとして計上） | 100,000 行/日 | 同上 |
| DO 保存データ | アカウント合計 5 GB | 同上、https://developers.cloudflare.com/durable-objects/platform/limits/ |
| バックエンド | Free で作成できるのは SQLite-backed のみ（KV-backed は Paid のみ） | 価格ページ脚注 |

- 枠超過時はその種別の操作がエラーになるだけで課金は発生しない（Free の仕様）。月額0円の前提は構造的に保たれる。
- Alarms の仕様（https://developers.cloudflare.com/durable-objects/api/alarms/）: DO あたり同時に1つだけ、`setAlarm` は上書き、実行は at-least-once で、ハンドラが例外を投げると2秒起点の指数バックオフで最大6回まで自動リトライされる。したがって `alarm()` は冪等でなければならない。

**想定トラフィックでの消費見積もり**（アクティブ100ユーザー/日、各5回のリマインダー変更＋300件/日の発火を仮定）

| 消費 | 見積もり | 枠に対する割合 |
|---|---|---|
| DO リクエスト（再スケジュール RPC 約700 + Alarm 発火 約300） | 約1,000回/日 | 1.0% |
| 行書き込み（setAlarm は発火・再スケジュール時に時刻が変わる場合のみ） | 最大 約1,300行/日 | 1.3% |
| Duration（1起動 50ms・128MB 換算 0.0064 GB-s） | 約6.4 GB-s/日 | 0.05% |

100倍のトラフィックでも Free 枠内に収まる。

**設計**

- 正本は引き続き D1 の `reminders`。DO（クラス `ReminderScheduler`、ユーザー単位 `idFromName(userId)`）が保持するのは Alarm（次回通知時刻）だけであり、リマインダーの複製は持たない。DO が消えても D1 から再導出できる。
- 再スケジュール契機: リマインダーを変えうる全 API 経路（/api/sync、/api/chat、/api/chat/confirm、/api/undo、/api/push/subscribe）の完了後、/api/me（起動時 reconcile、scheduler_state が1時間以上古い場合のみ）、繰り返し完了による次回生成（同じ同期経路に含まれる）。
- Alarm は次回時刻が30日を超える場合は30日後に丸める（発火時に再導出するので取りこぼさない。文書化されていない上限への保険であり、追加コストはユーザーあたり月1回程度）。
- 配送 claim: 配送記録テーブル `reminder_deliveries`（migration 0003）の主キーは (reminder_id, scheduled_at=remind_at)。送信前に claim（INSERT、競合時は鮮度条件つき UPDATE で奪取）できたプロセスだけが送信する。Alarm の再入・自動リトライ・相乗りとの競合でも二重送信しない。
- 再試行: 一時的失敗（ネットワーク・429・5xx）は status='retry' とし、バックオフ 60s→5m→15m→1h→4h、最大5試行。次回 wake 時刻の算出には retry の next_retry_at と、claim 後10分以上放置された 'sending'（クラッシュ想定）も含める。購読失効（404/410）は購読を削除し再試行しない。全試行失敗は status='failed' で確定し、リマインダーは sent_at を打って滞留させない（配送記録に失敗が残る）。
- ガード: 1回の alarm 実行で処理するリマインダーは最大50件（残りは2秒後の alarm で継続）。再スケジュール時に現在値と同じ時刻なら setAlarm を呼ばない（行書き込み節約）。
- 相乗り配送の扱い: claim を共有するため併用しても二重送信は起きない。相乗りの対象は「scheduler_state が無い、または26時間以上古いユーザー」（＝Alarm 管理外）に限定し、Alarm が正、相乗りはフォールバックとする。
- 障害復旧: reconcile（/api/me）と全変更経路の再スケジュールで、Alarm 消失・DO 状態喪失から自動で張り直す。アカウント削除時は DO の `destroy()`（deleteAlarm + deleteAll）で残置しない。

## 11. 既知の制約・未検証事項

- Workers AI の実呼び出しはローカルでは未検証（AIバインディングは wrangler dev でリモート接続が必要）。本番デプロイ後にメインが実機検証する前提。ローカルではフォールバック経路とAI無し構成のE2Eスモークで代替確認済み。
- Google OAuth の実フロー（同意画面→コールバック）は、Google Cloud Console 側のクライアント作成が本人操作のため未実施。認可URL生成・state/PKCE・セッション発行・API認可はローカルで検証済み。
- チャット履歴に保存されるアシスタント返信は、フォールバック時にサーバー生成の英語文が保存される（ライブ表示はクライアント側でローカライズされるが、再読み込み後の履歴は英語文になる）。将来の改善点として明記する。
- フォールバック抽出の日付表現は英・日の主要パターンのみ。他言語の相対日付はAI経路に依存する。
