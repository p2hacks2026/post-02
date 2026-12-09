# CommunicationAssistant

会話を録音しながらバックエンドへ送り、話者ごとの発話時間・回数・割合を確認するAndroidアプリです。

## デモを試す

1. Node.js 24以降を使い、このフォルダで依存パッケージをインストールしてバックエンドを起動します。

   ```powershell
   npm ci --prefix ..
   node ../backend/server.mjs
   ```

2. Android Studioでこのフォルダを開き、Android SDK 36.1とJDK 21で `app` の `debug` ビルドを実行します。コマンドラインなら `./gradlew.bat :app:assembleDebug` で `app/build/outputs/apk/debug/app-debug.apk` を作成できます。対応端末はAndroid 8.0以降です。
3. Androidエミュレーターでは「接続設定」でサーバーURLを `http://10.0.2.2:8765` にし、「デモ」を選びます。「会話開始」を押すと会話画面が開きます。12秒ほどで発話の偏りの警告を確認できます。画面上部の「会話中」を押し、確認画面で「終了する」を選びます。集計後に「過去の会話」のカードを押すと詳細画面が開きます。デモはマイクを使わず、音声チャンクの受信に合わせてサンプルの解析結果を表示します。[Androidエミュレーターのネットワーク](https://developer.android.com/studio/run/emulator-networking-address)

USB接続の実機で試す場合は、USBデバッグを有効にしてPCで `adb reverse tcp:8765 tcp:8765` を実行し、サーバーURLを `http://127.0.0.1:8765` に変更します。バックエンドの既定の待受先はPCのループバックです。HTTP接続はデバッグビルドで有効です。

通知だけを確認するには、デバッグ版の「ダミー通知を送信」を押します。Android 13以降で許可を求められたら「許可」を選び、通知欄に「会話フィードバック」が表示されることを確認してください。サーバーの起動は不要です。

プロジェクトを移動した後に `Could not set process working directory` が出る場合は、Android Studioの **File → Open** で `settings.gradle.kts` がある現在のフォルダを開き、Gradleの同期が完了してからビルドしてください。このPCでの現在のパスは `C:\Users\Tomisuke\Local\Activity\bikkuri\Android` です。

## Wear OS で確認する

1. Wear OS 時計を Android スマホとペアリングします。Android Studio で同じ署名の `app` と `wear` の debug APK を作り、`app` をスマホに、`wear` を時計にインストールします。
2. 時計で「Communication Assistant Wear」を開き、「会話前」と表示されたらスマホアプリを前面に開いたまま、時計の「会話開始」を押します。スマホの現在のモードで会話を開始し、時計は「会話中」に切り替わります。マイクのアクセス許可が必要な場合は、スマホに表示される確認画面で許可します。発話が集計されると、時計の円環と中央に自分の発話割合が表示されます。自分を識別できない場合は、発話割合が最も高い話者を表示します。デモ開始から約12秒後に、時計の上部と下部に発話の偏りのフィードバックが表示されます。
3. 時計の中央の「会話終了」を押すか、スマホの「会話中」から確認画面で「終了する」を選ぶと、時計は「会話前」に戻ります。スマホアプリに接続できない間は「スマホ未接続」と表示し、接続が戻ると現在の会話状態を表示します。

スマホと時計は Wear OS Data Layer で発話割合とフィードバックを同期します。時計の旧テンプレートをインストールしている場合は、アプリ一覧から新しい「Communication Assistant Wear」を開いてください。新しい時計版は、データ連携のためスマホ版と同じアプリ ID を使います。

## マイクで試す

起動中のバックエンドを `Ctrl+C` で停止し、`Android` フォルダから以下を実行します。今のPowerShellにキーが設定されていない場合は入力欄が表示されます。Speechmatics APIキーを貼り付けてEnterを押します。入力したキーは画面に表示されません。

```powershell
.\start-speechmatics.ps1
```

起動ログに `Speechmatics Realtime / デモ` と表示されたら、上記の接続方法で最新版のアプリからPCに接続します。「接続設定」で「マイク」を選び、設定を閉じて「会話開始」を押します。会話画面の発話割合は、確定した発話が届くと更新されます。自分と識別された発話は黄色、その他の発話は灰色で表示します。画面上部の「会話中」を押し、確認画面で「終了する」を選ぶと、過去ログで確定結果を確認できます。

Androidアプリは、今後のサーバー連携に向けて、セッション応答の任意項目 `summary`（文字列）を過去ログの詳細画面に表示します。`feedback`（文字列の配列）は会話中と過去ログの詳細画面で確認できます。現在のバックエンドからフィードバック一覧が届かない場合は、従来の発話の偏りの警告を表示します。

バックエンドからSpeechmatics Realtime APIのグローバルエンドポイントへWebSocketで音声を送り、日本語で話者分離します。Speechmatics利用時の発話時間は、認識された単語の時間区間を合計します。APIキーはPC側の環境変数で管理します。両方のキーを設定した場合はSpeechmaticsを使用し、`OPENAI_API_KEY` のみ設定した場合はOpenAIを使用します。[Speechmatics Realtime API](https://docs.speechmatics.com/api-ref/realtime-transcription-websocket)

## 自分の声を登録する

1. Speechmaticsでバックエンドを起動し、Androidアプリの「接続設定」で「マイク」を選び、「自分の声を登録」を押します。
2. 録音が始まったら、静かな場所で一人で約20秒話します。20秒で録音が終了し、声の登録が始まります。
3. 「自分の声を登録しました」と表示されたら、「会話開始」で会話を録音します。Speechmaticsが登録した声と照合できた発話は「自分」、その他の発話は「話者1」などと表示します。

アプリはSpeechmaticsが返す話者識別子を、接続先URLごとに端末に保存します。「自分の声を再登録」で更新し、「登録を削除」で端末から削除できます。Speechmaticsのプロジェクトを切り替えた場合は、声を再登録してください。[Speechmaticsの話者識別](https://docs.speechmatics.com/speech-to-text/realtime/speaker-identification)

## 集計の仕様

- Androidはモノラル16 kHz・16 bitのPCMを、Speechmatics利用時は約0.25秒ごと、それ以外は1秒ごとにHTTPで送ります。停止時はチャンクに満たない末尾も送ります。
- Speechmaticsでは確定した発話を集計に加えます。OpenAI利用時は約12秒分から解析を始め、その時点の録音全体を解析して結果を更新します。
- 発話時間は検出された区間の合計です。同一話者の区間が重なる場合は重複分を一度だけ数えます。同一話者の区間が0.8秒以内で続き、間に別の話者の区間が始まらなければ、発話回数はまとめて1回とします。
- 発話割合は、各話者の発話秒数を全話者の発話秒数の合計で割って求めます。合計10秒以上の発話があり、一人が70%以上を占めると画面に警告を出します。セッション中に警告を受信するとAndroid通知も表示します。同じ話者の警告が連続する間は通知は一度だけです。
- 録音はアプリの画面を離れた時点か、5分で終了します。音声と結果はバックエンドのメモリで扱います。最終解析後に音声を破棄し、セッションは最後のアクセスから約5分で期限切れになります。

## 検証コマンド

```powershell
node --test ../backend/server.test.mjs
./gradlew.bat :app:assembleDebug :app:testDebugUnitTest :wear:assembleDebug
```
