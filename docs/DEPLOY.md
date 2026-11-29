# デプロイ手順 — task-management.yunedia.com

メイン（運用者）がそのまま実行できる粒度で記述する。前提: このリポジトリのルートで作業し、`npm install` 済み、`wrangler` に Yunedia の Cloudflare アカウントでログイン済みであること。費用は全て無料枠内（追加課金なし）。

## 0. 事前準備（本人操作が不可欠な箇所）

### Google Cloud Console で OAuth クライアントを作成する

1. https://console.cloud.google.com/ でプロジェクトを作成（または既存を使用）。
2. 「OAuth 同意画面」を設定: ユーザータイプ「外部」、アプリ名（例: Tasks）、サポートメール等を入力。スコープは `openid`、`email`、`profile` のみ（機密スコープなし）。テストユーザーに自分を追加するか、本番公開する。
3. 「認証情報」→「OAuth クライアント ID を作成」→ 種類「ウェブ アプリケーション」。
   - 承認済みの JavaScript 生成元: `https://task-management.yunedia.com`
   - 承認済みのリダイレクト URI: `https://task-management.yunedia.com/auth/callback`
4. 発行されたクライアント ID とクライアント シークレットを控える（チャットやリポジトリには貼らない。手順5で `wrangler secret put` に直接入力する）。

> この作業は Google アカウントの管理画面操作のため本人のみ実施可能。ここが唯一の必須・本人操作。

## 1. ビルド

```bash
npm install
npm run build        # dist/client を生成
npm run typecheck    # 任意（確認推奨）
npm test             # 任意（68件の単体テスト）
```

## 2. D1 データベース作成

```bash
npx wrangler d1 create task-management-db
```

出力された `database_id` を `wrangler.toml` の `[[d1_databases]]` の `database_id`（プレースホルダ `00000000-...`）に貼り替える。

注意: Yunedia アカウントの D1 は上限10件に近い既存運用がある。作成前に `npx wrangler d1 list` で現在の件数を確認し、上限に達している場合は勝手に既存DBを消さず、本人に相談すること。

## 3. マイグレーション（本番）

```bash
npx wrangler d1 migrations apply task-management-db --remote
```

## 4. デプロイ（初回）

```bash
npx wrangler deploy
```

この時点では workers.dev は無効（`workers_dev = false`）で、カスタムドメイン接続後に初めて公開される。

## 5. シークレット設定

```bash
npx wrangler secret put GOOGLE_CLIENT_ID      # 手順0のIDを貼り付け
npx wrangler secret put GOOGLE_CLIENT_SECRET  # 手順0のシークレットを貼り付け
npx wrangler secret put SESSION_SECRET        # 32文字以上のランダム文字列（例: openssl rand -base64 48）
```

設定後に再デプロイは不要（secret は即時反映）。反映確認は手順7で行う。

## 6. DNS / カスタムドメイン

1. Cloudflare ダッシュボード → Workers & Pages → `task-management` → 設定 → ドメインとルート → 「カスタムドメインを追加」→ `task-management.yunedia.com` を入力。
   - yunedia.com ゾーンは同じアカウント管理下のため、DNSレコードは自動作成される。
   - CLI で行う場合は wrangler.toml に以下を追加して再デプロイしてもよい:
     ```toml
     [[routes]]
     pattern = "task-management.yunedia.com"
     custom_domain = true
     ```
2. 証明書の発行（自動）を待ち、`https://task-management.yunedia.com` が開けることを確認する。

## 7. 本番 E2E 検証

ブラウザ（実機または実機相当）で以下を順に確認する:

1. トップを開くとサインイン画面が出る（未ログイン時）。
2. 「Continue with Google」でGoogleログイン → 同意 → アプリ画面に遷移する。
3. チャットで「明日15時に歯医者、来週金曜までにレポート提出（重要）」と送ると、タスクが2件でき、期限・優先度が付く（AI経路: 返信が自然文になる。フォールバック表示が出る場合はAI側の状態を確認）。
4. タスク一覧で検索・フィルタ（今日/今後/期限切れ/完了）が効く。
5. タスクをタップして編集（期限・優先度・カテゴリ・メモ）→ 保存できる。削除もできる。
6. チェックで完了トグルができる。
7. 言語を日本語→アラビア語などに切り替え、UI全体がその言語になり、アラビア語では右から左のレイアウトになる。
8. サインアウト → 再度サインインできる。
9. モバイル幅（375px程度）で表示が崩れない。PWAとして「ホーム画面に追加」でき、standalone で起動する。
10. 機内モードで開き直してもアプリ画面（シェル）が表示され、オフライン送信がキューに入り、復帰後に送信される。

APIだけの簡易確認（ログイン不要の部分）:

```bash
curl -s https://task-management.yunedia.com/api/me
# => {"error":"unauthorized"} (401) が返れば Worker とルーティングは生きている
curl -sI https://task-management.yunedia.com/auth/google | head -5
# => 302 で Location が accounts.google.com を指すこと
```

## トラブルシュート

- `wrangler dev` が「Failed to start the remote proxy session」で止まる: AIバインディングがリモート接続（Cloudflareログイン/APIトークン）を要求している。完全ローカルで動かすには、AIバインディングを外した一時設定（`[ai]` を除いた wrangler.toml のコピー）で `wrangler dev -c <その設定>` を使う。その場合AI抽出は自動でフォールバック経路になる。.dev.vars は設定ファイルと同じディレクトリに置くこと。
- ログイン後に 401 になる: SESSION_SECRET が未設定だとセッション検証はフェイルクローズする。手順5を確認。
- OAuth コールバックでエラー: Google Cloud 側のリダイレクト URI が `https://task-management.yunedia.com/auth/callback` と完全一致しているか確認（末尾スラッシュなし）。

## 完了条件チェックリスト

- [ ] Googleログインができる（同意画面→アプリ遷移）
- [ ] タスクの作成・編集・削除・完了トグルができる（CRUD）
- [ ] チャットからのAI抽出でタスクが作られる（期限・優先度・カテゴリ付き）
- [ ] 12言語すべてに切り替えられ、UI全体がその言語になる（ar は RTL）
- [ ] PWAとしてインストールでき、オフラインでシェルが開く
- [ ] モバイル表示（375px幅）で崩れない
- [ ] AIが使えない状況でもフォールバック抽出でタスク化できる（AI_MOCK=1 またはニューロン枯渇時）
