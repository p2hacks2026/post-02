# ローカルサーバーでのテスト手順

自分の PC でサーバーを起動し、Android アプリをつないで確認する手順。確認後はそのブランチから `main` へ PR を出す。`npm run dev` と接続先 URL の入力欄は [#117](https://github.com/p2hacks2026/post-02/issues/117) の対応後に使用可能。

## 準備（初回のみ）

1. Node.js 22 以降と Android SDK Platform-Tools（`adb`）を用意。
2. リポジトリ直下で `npm ci` を実行。
3. `.env.example` を `.env` にコピーし、`SPEECHMATICS_API_KEY` と `AI_API_KEY` を記入。`.env` はコミット対象外。

## 手順

1. 最新の `main` から作業ブランチを作成。
2. リポジトリ直下で `npm run dev` を実行。`.env` を読み込み、ポート `8765` で起動し、ファイル保存時に自動で再起動。PC のブラウザーで `http://127.0.0.1:8765/health` の応答を確認。
3. 端末からサーバーへ接続。

   | 接続方法 | 準備 | アプリに入力する URL |
   | --- | --- | --- |
   | USB 接続の実機 | `adb reverse tcp:8765 tcp:8765` | `http://127.0.0.1:8765` |
   | エミュレーター | なし | `http://10.0.2.2:8765` |
   | USB なし（Wi-Fi・モバイル回線） | `cloudflared tunnel --url http://localhost:8765` | 表示された `https://….trycloudflare.com` |

4. `app` の debug ビルドをインストールし、設定画面の「接続先 URL」に上の URL を入力。入力値は端末内に保存され、コミットの差分には出ない。
5. 自分の声はサーバーの URL ごとに保存されるため、ローカル用に再登録。
6. 録音して動作を確認。サーバーの自動テストは `npm test` で実行。
7. うまくいったら、そのブランチから `main` へ PR を作成。

## サーバーとアプリが別ブランチの場合

- アプリのブランチで作業したまま、サーバー側のブランチを別フォルダに取り出して起動。

  ```bash
  git worktree add ../post-02-server <サーバー側のブランチ>
  cd ../post-02-server && npm ci && npm run dev
  ```

  `.env` は取り出したフォルダにもコピーする。
- マージはサーバーの PR を先、アプリの PR を後にする。本番サーバーが先に新しい形式へ対応していれば、古いアプリも動き続ける。

## 注意

- ローカルのサーバーは自分の `.env` の API キーを使う。キーを共有している場合、利用量は合算。
- release ビルドは常に本番サーバー（`https://communicationassistant.fly.dev`）に接続。
