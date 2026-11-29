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

## 11. 既知の制約・未検証事項

- Workers AI の実呼び出しはローカルでは未検証（AIバインディングは wrangler dev でリモート接続が必要）。本番デプロイ後にメインが実機検証する前提。ローカルではフォールバック経路とAI無し構成のE2Eスモークで代替確認済み。
- Google OAuth の実フロー（同意画面→コールバック）は、Google Cloud Console 側のクライアント作成が本人操作のため未実施。認可URL生成・state/PKCE・セッション発行・API認可はローカルで検証済み。
- チャット履歴に保存されるアシスタント返信は、フォールバック時にサーバー生成の英語文が保存される（ライブ表示はクライアント側でローカライズされるが、再読み込み後の履歴は英語文になる）。将来の改善点として明記する。
- フォールバック抽出の日付表現は英・日の主要パターンのみ。他言語の相対日付はAI経路に依存する。
