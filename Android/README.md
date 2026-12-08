# CommunicationAssistant

会話を録音しながらバックエンドへ送り、話者ごとの発話時間・回数・割合を確認するAndroidアプリです。

## デモを試す

1. Node.js 22以降を使い、このフォルダでバックエンドを起動します。追加パッケージのインストールは不要です。

   ```powershell
   node backend/server.mjs
   ```

2. Android Studioでこのフォルダを開き、Android SDK 36.1とJDK 21で `app` の `debug` ビルドを実行します。コマンドラインなら `./gradlew.bat :app:assembleDebug` で `app/build/outputs/apk/debug/app-debug.apk` を作成できます。対応端末はAndroid 8.0以降です。
3. Androidエミュレーターでは「接続設定」でサーバーURLを `http://10.0.2.2:8765` にし、「デモ」を選びます。設定を閉じ、「会話開始」を押します。12秒ほどで発話の偏りの警告が表示されます。「会話中」のボタンで終了し、集計後に「過去の会話」のカードを開くと結果を確認できます。デモはマイクを開かず、サンプルの解析結果を音声チャンクの受信に合わせて表示します。[Androidエミュレーターのネットワーク](https://developer.android.com/studio/run/emulator-networking-address)

USB接続の実機で試す場合は、USBデバッグを有効にしてPCで `adb reverse tcp:8765 tcp:8765` を実行し、サーバーURLを `http://127.0.0.1:8765` に変更します。バックエンドの既定の待受先はPCのループバックです。HTTP接続はデバッグビルドで有効です。

通知だけを確認するには、デバッグ版の「ダミー通知を送信」を押します。Android 13以降で許可を求められたら「許可」を選び、通知欄に「会話フィードバック」が表示されることを確認してください。サーバーの起動は不要です。

プロジェクトを移動した後に `Could not set process working directory` が出る場合は、Android Studioの **File → Open** で `settings.gradle.kts` がある現在のフォルダを開き、Gradleの同期が完了してからビルドしてください。このPCでの現在のパスは `C:\Users\Tomisuke\Local\Activity\bikkuri\CommunicationAssistant` です。

## マイクで試す

バックエンドを停止し、OpenAI APIキーを設定したPowerShellから起動し直します。アプリの「接続設定」で「マイク」を選び、設定を閉じて「会話開始」を押し、マイクへのアクセスを許可します。録音中の音声はPCのバックエンドからOpenAI APIへ送信されます。APIキーはPCの環境変数で管理します。[話者分離付き文字起こし](https://developers.openai.com/api/docs/guides/speech-to-text)

```powershell
$env:OPENAI_API_KEY = [System.Net.NetworkCredential]::new('', (Read-Host 'OpenAI API key' -AsSecureString)).Password
node backend/server.mjs
```

## 集計の仕様

- Androidはモノラル16 kHz・16 bitのPCMを1秒ごとにHTTPで送ります。受信済みと解析済みの長さを別々に表示します。停止時は1秒に満たない末尾も送ってから最終解析を待ちます。
- マイクモードは約12秒分を受信すると初回の解析を始め、以降は録音が長くなるにつれて解析間隔を広げます。画面反映にはAPI応答時間が加わります。話者を区間ごとに付け直す影響を抑えるため、その時点の録音全体を解析して結果を更新します。解析のたびに録音全体がAPIの処理対象になり、暫定結果の話者番号や文字起こしは更新時に変わることがあります。文字起こしは直近150件を表示します。
- 発話時間は検出された区間の合計です。同一話者の区間が重なる場合は重複分を一度だけ数えます。同一話者の区間が0.8秒以内で続き、間に別の話者の区間が始まらなければ、発話回数はまとめて1回とします。
- 発話割合は、各話者の発話秒数を全話者の発話秒数の合計で割って求めます。合計10秒以上の発話があり、一人が70%以上を占めると画面に警告を出します。セッション中に警告を受信するとAndroid通知も表示します。同じ話者の警告が連続する間は通知は一度だけです。
- 録音はアプリの画面を離れた時点か、5分で終了します。音声と結果はバックエンドのメモリで扱います。最終解析後に音声を破棄し、セッションは最後のアクセスから約5分で期限切れになります。

## 検証コマンド

```powershell
node --test backend/server.test.mjs
./gradlew.bat :app:assembleDebug :app:testDebugUnitTest
```
