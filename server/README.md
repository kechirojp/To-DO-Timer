# 同期サーバー

- `server.mjs` は端末を認証し、SQLite（単一ファイルのデータベース）に共有タスクとルーチンを保存して、予定変更をスマホへ知らせる。
- `mcp.mjs` は AI からの操作を受け付け、接続キーの権限に応じてタスクと予定を提供する。
- `calendar.mjs` は Google の認可と予定の読み書きを行う。予定の正本は利用者が選んだ Google カレンダー。
- `package.json` と `package-lock.json` は Node.js の依存関係を固定する。

## 接続を準備する

1. Google Cloud のこのアプリ用プロジェクトで Calendar API を有効にする。OAuth（利用者が権限を許可する仕組み）のクライアントを「ウェブ アプリケーション」で作り、承認済みリダイレクト先に公開アドレスの `/auth/google` を登録する。テスト公開の場合は、利用する Google アカウントをテストユーザーに登録する。Google がテスト公開の更新用トークンに期限を設けるため、期限後は再接続する。
2. 同じ端末に準備・出発の変更を届けるため、Firebase で Android アプリ `jp.todotimer.app` を登録する。設定ファイル `google-services.json` のプロジェクト ID、アプリ ID、プロジェクト番号、アプリの API キーを下表の変数に入れる。Firebase Cloud Messaging（端末に変更を届けるサービス）の送信権限を持つ実行用サービスアカウントをサーバーに設定する。認証には実行環境の既定の認証情報を使う。
3. Node.js 22 以上で、リポジトリのルートから下記を実行する。両端末から接続できる公開 HTTPS アドレスを、起動したサーバーへ中継する。常時稼働する一つのプロセスとして起動し、データベースの保存先を永続化する。HTTP リクエストのヘッダー、本文や認可コールバックのクエリーはアクセスログに記録しない。
4. 両端末で同じアドレスと Google アカウントを使い、片方から共有するカレンダーを選択する。Android の通知設定で「自動更新 登録済み」を確認する。

```powershell
npm.cmd ci --prefix server
node --env-file=server/.env server/server.mjs
```

| 環境変数 | 設定する値 |
|---|---|
| `PUBLIC_ORIGIN` | 公開 HTTPS アドレス。末尾のスラッシュとパスは付けない。 |
| `GOOGLE_CLIENT_ID`、`GOOGLE_CLIENT_SECRET` | 手順1のウェブ用クライアント情報。 |
| `GOOGLE_ALLOWED_EMAIL` | このサーバーを利用する本人の Google アカウント。 |
| `DATA_KEY` | 更新用トークンを暗号化する32バイトの鍵。Base64で設定する。 |
| `DATABASE_PATH` | 利用者の予定の控えと共有データを保存するファイル。保存先と鍵を保護する。 |
| `FIREBASE_PROJECT_ID`、`FIREBASE_APP_ID`、`FIREBASE_SENDER_ID`、`FIREBASE_API_KEY` | 手順2の Android アプリ情報。 |
| `BIND_HOST`、`PORT` | アドレスとポート。初期値は `127.0.0.1` と `8080`。 |

鍵は `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"` で生成できる。設定ファイルの読み取り権限はサーバー運用者に制限する。公開側では認証開始の連続呼び出しを制限する。

アプリからの変更は保存後にスマホへ知らせる。Google カレンダー上で行った変更は、サーバーが1分間隔で確認する。スマホは受信後に Android の予約を書き換える。通知を届ける時間は端末の通信と省電力状態に依存する。

## AI 連携（MCP）

同期サーバー 1.2 から、MCP 対応の AI クライアントで To DO Timer のタスクと予定を扱える。運用中のサーバーを更新するときは、保存済みの `DATABASE_PATH` と `DATA_KEY` を引き継ぎ、ルートで `npm.cmd ci --prefix server` を実行してサーバーを再起動する。HTTPS の中継先で `POST /mcp` と `Authorization` ヘッダーを同期サーバーに渡す。HTTP の種類は Streamable HTTP。

### 連携キーを発行する

1. Windows または Android アプリを同期サーバーに接続する。
2. **設定 → AI連携 → 連携キーを発行**を開き、接続先が分かる名前と必要な権限を選ぶ。
3. 発行画面で接続 URL と連携キーをコピーし、クライアントに登録する。キーは発行時に一度表示され、90日間有効。設定画面からいつでも無効化できる。

### Codex に接続する

PowerShell 7 で次のコマンドを実行し、発行画面でコピーした URL を指定する。キーの入力はマスクされる。AI に依頼するときは連携キーを会話に貼り付けず、クライアントの設定に保管する。

```powershell
$env:TODO_TIMER_MCP_KEY = Read-Host 'To DO Timer の連携キー' -MaskInput
codex mcp add todo-timer --url 'https://todo.example.com/mcp' --bearer-token-env-var TODO_TIMER_MCP_KEY
codex
```

Codex を起動するプロセスに同じ環境変数を渡す。環境変数は上の PowerShell セッション内で有効。Codex では「今日が期限のタスクを見せて」「金曜までに見積もりを送るタスクを追加して」のように依頼できる。

[Codex の MCP 設定](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)

### その他のクライアントに接続する

Streamable HTTP で同じ URL を登録する。下表のファイルに `todo-timer` の項目を追加し、発行したキーを `TODO_TIMER_MCP_KEY` としてクライアントの起動環境に渡す。URL は発行画面の値に置き換える。

| クライアント | 設定先と種類 | `Authorization` の値 |
|---|---|---|
| [Claude Code](https://code.claude.com/docs/en/mcp) | `.mcp.json` の `mcpServers`。`type` は `http`、URL の項目は `url`。 | `Bearer ${TODO_TIMER_MCP_KEY}` |
| [Gemini CLI](https://geminicli.com/docs/tools/mcp-server/) | `~/.gemini/settings.json` の `mcpServers`。URL の項目は `httpUrl`。 | `Bearer ${TODO_TIMER_MCP_KEY}` |
| [GitHub Copilot](https://code.visualstudio.com/docs/agents/reference/mcp-configuration) | Copilot のユーザー MCP 設定の `mcpServers`。`type` は `http`、URL の項目は `url`。 | `Bearer ${TODO_TIMER_MCP_KEY}` |
| [Cursor](https://cursor.com/docs/mcp) | `~/.cursor/mcp.json` の `mcpServers`。URL の項目は `url`。 | `Bearer ${env:TODO_TIMER_MCP_KEY}` |

Claude Code または Copilot の設定項目の例。既存ファイルに `mcpServers` がある場合は `todo-timer` の項目をその中に追加する。

```json
{
  "mcpServers": {
    "todo-timer": {
      "type": "http",
      "url": "https://todo.example.com/mcp",
      "headers": { "Authorization": "Bearer ${TODO_TIMER_MCP_KEY}" }
    }
  }
}
```

ChatGPT ウェブ版のアプリ連携は、別途その認証方式に対応する必要がある。[ChatGPT のカスタム MCP 接続](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)

### AI に許可できる操作

| 発行時に選ぶ権限 | MCP ツール | 動作 |
|---|---|---|
| タスクを見る | `list_tasks` | タイトル、期限、完了状態を取得する。期限や検索語で絞り込める。 |
| タスクを変更する | `create_task`、`complete_task` | タイトルと任意の期限で追加する。取得した ID で完了にする。変更はアプリの共有タスクに同期する。 |
| 予定を見る | `list_events` | 選んだカレンダーの予定について、タイトルと開始・終了時刻を取得する。日付を省略すると今日の予定を取得する。取得済みの範囲外は `covered: false` を返す。 |

「今日」「明日」は連携キーを発行した端末のタイムゾーンで解釈する。API からタスク追加を再試行するときは、同じ操作に同じ `request_id` を使う。
