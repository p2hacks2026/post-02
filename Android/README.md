# CommunicationAssistant

会話を録音しながらバックエンドへ送り、話者ごとの発話時間・回数・割合を確認するAndroidアプリです。

## Androidで試す

1. Android Studioでこのフォルダを開き、Android SDK 36.1とJDK 21で `app` の `debug` ビルドを実行します。コマンドラインなら `./gradlew.bat :app:assembleDebug` で `app/build/outputs/apk/debug/app-debug.apk` を作成できます。対応端末はAndroid 8.0以降です。
2. アプリの開始ボタンを押し、マイクの使用を許可します。音声は固定の[サーバー](https://communicationassistant.fly.dev)に送られ、認識途中と確定済みの文字起こしが会話画面に表示されます。通知も受け取る場合は、Android 13以降で通知を許可します。
3. 停止ボタンを押すと、画面下部に終了確認が開きます。「続ける」で録音に戻ります。「終了する」を選ぶと録音が止まり、集計後に振り返り画面で要約と通知を確認できます。

プロジェクトを移動した後に `Could not set process working directory` が出る場合は、Android Studioの **File → Open** で `settings.gradle.kts` がある現在のフォルダを開き、Gradleの同期が完了してからビルドしてください。このPCでの現在のパスは `C:\Users\Tomisuke\Local\Activity\bikkuri\Android` です。

## Wear OS で確認する

1. Wear OS 時計を Android スマホとペアリングします。Android Studio で同じ署名の `app` と `wear` の debug APK を作り、`app` をスマホに、`wear` を時計にインストールします。
2. 時計で「Communication Assistant Wear」を開きます。スマホアプリを前面に開いた状態で、時計の開始ボタンを押します。マイクの使用許可を求められた場合は、スマホで許可します。録音中は時計の中央に経過時間、円環に発話割合が表示されます。自分を識別できない場合は、発話割合が最も高い話者を表示します。
3. 時計の停止ボタンを押すか、スマホの終了確認で「終了する」を選びます。スマホアプリに接続できない間は、時計に「スマホ未接続」と表示されます。

スマホと時計は Wear OS Data Layer で発話割合とフィードバックを同期します。時計の旧テンプレートをインストールしている場合は、アプリ一覧から新しい「Communication Assistant Wear」を開いてください。新しい時計版は、データ連携のためスマホ版と同じアプリ ID を使います。

## 自分の声を登録する

1. ホーム画面の「自分の声」を開き、「自分の声を登録」を押します。
2. 録音が始まったら、静かな場所で一人で約20秒話します。20秒で録音が終了し、声の登録が始まります。
3. 「自分の声を登録しました」と表示されたら、「会話開始」で会話を録音します。Speechmaticsが登録した声と照合できた発話は「自分」、その他の発話は「話者1」などと表示します。

アプリはSpeechmaticsが返す話者識別子を端末に保存します。「自分の声を再登録」で更新し、「登録を削除」で端末から削除できます。Speechmaticsのプロジェクトを切り替えた場合は、声を再登録してください。[Speechmaticsの話者識別](https://docs.speechmatics.com/speech-to-text/realtime/speaker-identification)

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
