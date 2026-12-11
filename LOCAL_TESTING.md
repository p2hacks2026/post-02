# ローカルサーバーでのテスト手順

自分の PC でサーバーを起動し、Android アプリをつないで確認する手順。確認後はそのブランチから `main` へ PR を出す。

コマンドはすべて PC のターミナル（Windows は PowerShell、Mac はターミナル）で実行する。「リポジトリ直下」は `package.json` と `backend/` があるフォルダ（clone したフォルダ）を指す。`Android/` の中ではない。

## 1回だけやること

1. ツールをインストールし、ターミナルを開き直す（開き直すまでコマンドが認識されない）。
   - Node.js 22 以降
   - Android SDK Platform-Tools（`adb`）。Android Studio に同梱
   - cloudflared（USB なしで接続する場合のみ）

     ```powershell
     winget install --id Cloudflare.cloudflared
     ```

2. リポジトリ直下で依存パッケージをインストール。

   ```powershell
   cd <clone した場所>
   npm ci
   ```

3. 同じ場所に `.env` を作成し、メモ帳で開く。

   ```powershell
   Copy-Item .env.example .env
   notepad .env
   ```

   **`=` の右側を本物の API キーに書き換えて保存する。** 見本の文字列（`SpeechmaticsのAPIキー` など）のままでは起動はするが、接続できない。`.env` はコミット対象外。

4. Android Studio で `Android` フォルダを開き、`app` の debug ビルドを端末にインストール。release ビルドでは接続先を変更できない。

## サーバーを立ち上げるたびにやること

1. **サーバーを起動（ターミナル1）**: リポジトリ直下で実行。テスト中は開いたままにし、終了は `Ctrl + C`。

   ```powershell
   npm run dev
   ```

   `CommunicationAssistant: http://127.0.0.1:8765 (...)` と表示されれば起動完了。コードを保存すると自動で再起動する。`.env` を変えたときは自動で再起動しないため、`Ctrl + C` で止めて起動し直す。

2. **API キーを確認**: PC のブラウザーで `http://127.0.0.1:8765/healthz` を開き、`speechmatics` と `gemini` がどちらも `"ok":true` であることを確認。

3. **端末とつなぐ（ターミナル2）**: サーバーとは別のターミナルで、接続方法に合わせて実行。

   | 接続方法 | ターミナル2で実行するコマンド | アプリに入力する URL |
   | --- | --- | --- |
   | USB 接続の実機（おすすめ） | `adb reverse tcp:8765 tcp:8765`（USB をつなぎ直したら再実行） | `http://127.0.0.1:8765`（毎回同じ） |
   | エミュレーター | なし | `http://10.0.2.2:8765`（毎回同じ） |
   | USB なし（Wi-Fi・モバイル回線） | `cloudflared tunnel --url http://localhost:8765`（開いたままにする） | 枠内に表示された `https://….trycloudflare.com`（**起動のたびに変わる**） |

4. **アプリの接続先を設定**: アプリの設定画面（ホーム右上の歯車）→「接続先」に上の URL を入力して保存。URL が前回と同じなら不要。空欄で保存すると本番に戻る。

5. **声を登録**: 声の登録データは接続先の URL ごとに保存されるため、URL を変えたら設定画面の「声の登録」から登録し直す。

6. 録音して動作を確認。サーバーのログはターミナル1に表示。

## 作業の流れ

1. 最新の `main` から作業ブランチを作成。

   ```powershell
   git switch main
   git pull
   git switch -c <名前>/<作業対象>/<Issue番号>-<作業内容>
   ```

2. 上の「サーバーを立ち上げるたびにやること」で確認しながら修正。サーバーの自動テストはリポジトリ直下で `npm test`。
3. うまくいったら、そのブランチを push して `main` へ PR を作成。

`git pull` で `package.json` や `package-lock.json` が変わった場合は、`npm ci` を実行し直す。

## うまくいかないとき

| 症状 | 原因と対処 |
| --- | --- |
| `Cannot find package '…'` で起動しない | 依存パッケージ未インストール。リポジトリ直下で `npm ci` |
| `/healthz` に `Cannot convert argument to a ByteString` | `.env` のキーが見本の文字列のまま。本物のキーに書き換え、サーバーを起動し直す |
| アプリに「サーバーで処理が中断されました」 | `/healthz` で API キーを確認 |
| ブラウザーやアプリでエラー 530 | cloudflared が止まっているか、古い URL を使っている。cloudflared を起動し直し、新しい URL をアプリに入力 |
| `cloudflared` が認識されない | 未インストールか、インストール後にターミナルを開き直していない |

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
