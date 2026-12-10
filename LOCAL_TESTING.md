# ローカルサーバーでのテスト手順

自分の PC でサーバーを起動し、Android アプリをつないで確認する手順。確認後はそのブランチから `main` へ PR を出す。

コマンドはすべて PC のターミナル（Windows は PowerShell、Mac はターミナル）で実行する。「リポジトリ直下」は `package.json` と `backend/` があるフォルダ（clone した `post-02` フォルダ）を指す。`Android/` の中ではない。

## 準備（初回のみ）

1. Node.js 22 以降と Android SDK Platform-Tools（`adb`）をインストール。
2. ターミナルでリポジトリ直下へ移動し、依存パッケージをインストール。

   ```powershell
   cd <clone した場所>\post-02
   npm ci
   ```

3. 同じ場所で `.env` を作成し、メモ帳などで `SPEECHMATICS_API_KEY` と `AI_API_KEY` の値を記入。`.env` はコミット対象外。

   ```powershell
   Copy-Item .env.example .env
   ```

## 手順

1. 最新の `main` から作業ブランチを作成。

   ```powershell
   git switch main
   git pull
   git switch -c <名前>/<作業対象>/<Issue番号>-<作業内容>
   ```

2. **サーバーを起動（ターミナル1）**: リポジトリ直下で実行。

   ```powershell
   npm run dev
   ```

   `.env` を読み込み、ポート `8765` で起動（環境変数 `PORT` で変更可能）。ファイルを保存すると自動で再起動。テスト中はこのターミナルを開いたままにし、終了は `Ctrl + C`。PC のブラウザーで `http://127.0.0.1:8765/health` を開き、応答を確認。

3. **端末からサーバーへ接続（ターミナル2）**: サーバーとは別のターミナルを開き、接続方法に合わせて準備のコマンドを実行（実行場所はどこでもよい）。

   | 接続方法 | ターミナル2で実行するコマンド | アプリに入力する URL |
   | --- | --- | --- |
   | USB 接続の実機 | `adb reverse tcp:8765 tcp:8765`（USB をつなぎ直したら再実行） | `http://127.0.0.1:8765` |
   | エミュレーター | なし | `http://10.0.2.2:8765` |
   | USB なし（Wi-Fi・モバイル回線） | `cloudflared tunnel --url http://localhost:8765`（開いたままにする） | 表示された `https://….trycloudflare.com` |

4. Android Studio で `Android` フォルダを開き、`app` の debug ビルドを端末にインストール。アプリの設定画面（ホーム右上の歯車）の「接続先」を選び、上の表の URL を入力して保存。入力値は端末内に保存され、コミットの差分には出ない。空欄で保存すると既定（本番）に戻る。release ビルドには「接続先」の項目なし。

   アプリを入れ直すたびに入力したくない場合は、`Android/local.properties` に `serverUrl=http://127.0.0.1:8765` のように書くと、debug ビルドの既定の接続先になる。`local.properties` もコミット対象外。
5. 自分の声はサーバーの URL ごとに保存されるため、アプリのホーム画面「自分の声」からローカル用に再登録。
6. 録音して動作を確認。サーバーのログはターミナル1に表示。サーバーの自動テストは、リポジトリ直下で `npm test` を実行。
7. うまくいったら、そのブランチを push して `main` へ PR を作成。

## サーバーとアプリが別ブランチの場合

- アプリのブランチで作業したまま、サーバー側のブランチを別フォルダに取り出して起動。

  ```powershell
  # リポジトリ直下で実行。隣に post-02-server フォルダができる
  git worktree add ..\post-02-server <サーバー側のブランチ>
  Copy-Item .env ..\post-02-server\.env
  cd ..\post-02-server
  npm ci
  npm run dev
  ```

  使い終わったら、元のリポジトリ直下で `git worktree remove ..\post-02-server` を実行。
- マージはサーバーの PR を先、アプリの PR を後にする。本番サーバーが先に新しい形式へ対応していれば、古いアプリも動き続ける。

## 注意

- ローカルのサーバーは自分の `.env` の API キーを使う。キーを共有している場合、利用量は合算。
- release ビルドは常に本番サーバー（`https://communicationassistant.fly.dev`）に接続。
