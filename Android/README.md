# CommunicationAssistant

会話の録音音声をサーバーに送信し、文字起こし・発話時間・発話回数・発話割合を表示する Android アプリ。

## Android での実行

1. Android Studio で `Android` フォルダを開き、Android SDK 36.1・JDK 21 で `app` の `debug` ビルド。コマンドラインでは `./gradlew.bat :app:assembleDebug` で `app/build/outputs/apk/debug/app-debug.apk` を作成。対応端末は Android 8.0 以降。
2. 開始ボタンの選択とマイクの使用許可。録音音声の送信先は既定で[本番サーバー](https://communicationassistant.fly.dev)。debug ビルドは設定画面の「接続先」で変更可能（[ローカルサーバーでのテスト手順](../LOCAL_TESTING.md)）。会話画面に認識途中・確定済みの文字起こしを表示。通知を受け取る場合は、Android 13 以降で通知を許可。
3. 停止ボタンで、画面下部に終了確認を表示。「続ける」で録音に復帰。「終了する」で録音を停止し、集計後の振り返り画面で要約・通知・確定済みの文字起こしを確認。

プロジェクトの移動後に `Could not set process working directory` が表示された場合は、Android Studio の **File → Open** で `settings.gradle.kts` のあるフォルダを開き直し、Gradle の同期後に再ビルド。

## 配布用 APK（リリース）

`v*` タグの push または Actions の「Release APK」手動実行で、署名付きの `muuun.apk`（スマホ）と `muuun-wear.apk`（時計）をビルドして GitHub Releases に公開。必要な Secrets は `RELEASE_KEYSTORE_BASE64`・`RELEASE_KEYSTORE_PASSWORD`・`RELEASE_KEY_ALIAS`・`RELEASE_KEY_PASSWORD`。署名キーはコミットしない。

```bash
keytool -genkeypair -v -keystore release.jks -alias muuun -keyalg RSA -keysize 2048 -validity 10000
base64 -w0 release.jks   # RELEASE_KEYSTORE_BASE64 に設定
git tag v1.0.0 && git push origin v1.0.0
```

## Wear OS での動作確認

1. Wear OS の時計と Android スマホのペアリング。同じ署名で `app` と `wear` の debug APK を作成し、`app` はスマホ、`wear` は時計にインストール。
2. スマホアプリを前面に開き、時計の「Communication Assistant Wear」で開始ボタンを選択。マイクの使用許可を求められた場合はスマホで許可。録音中は時計の中央に経過時間、円環に発話割合を表示。自分を識別できない場合は、発話割合が最も高い話者の表示。
3. 時計の停止ボタンまたはスマホの終了確認の「終了する」で録音を停止。スマホアプリと接続できない場合は、時計に「スマホ未接続」を表示。

スマホ・時計間の発話割合とフィードバックの同期には Wear OS Data Layer を使用。連携に必要なスマホ版・時計版のアプリ ID は共通。旧テンプレートをインストール済みの時計では、アプリ一覧から「Communication Assistant Wear」を選択。

## 自分の声の登録

1. ホーム画面の「自分の声」から「自分の声を登録」を選択。
2. 録音開始後、静かな場所で一人で約20秒の発話。録音は20秒で終了し、声の登録を開始。
3. 「自分の声を登録しました」の表示後、「会話開始」で録音。登録した声と照合できた発話は「自分」、その他の発話は「話者1」などの表示。

Speechmatics の話者識別子は端末内に保存。「自分の声を再登録」で更新、「登録を削除」で端末から削除。Speechmatics のプロジェクトを切り替えた場合は再登録。[Speechmatics の話者識別](https://docs.speechmatics.com/speech-to-text/realtime/speaker-identification)

## 集計の仕様

- モノラル16 kHz・16 bitのPCMをHTTPで送信。送信間隔はSpeechmatics利用時に約0.25秒、それ以外は1秒。停止時はチャンクに満たない末尾も送信。
- Speechmatics では確定した発話を集計。OpenAI 利用時は約12秒分から解析し、その時点の録音全体から結果を更新。
- 発話時間は検出区間の合計。同一話者の重複区間は一度だけ集計。同一話者の区間が0.8秒以内で続き、その間に別の話者の発話が始まらない場合は、発話回数を1回として集計。
- 発話割合の算出は、各話者の発話秒数を全話者の合計発話秒数で除算。合計の発話が10秒以上で、一人が70%以上を占めた場合に画面へ警告を表示。会話中の警告受信時は Android 通知も表示。同一話者の警告が続く間の Android 通知は1回のみ。
- アプリの画面を離れた時点で録音を終了（時間の上限なし）。音声と結果の処理はサーバーのメモリ上。最終解析後に音声を破棄し、最後のアクセスから約5分でセッションの期限切れ。

## ローカルサーバーでのテスト

手順は [LOCAL_TESTING.md](../LOCAL_TESTING.md) に記載。Windows では、`Android` フォルダから `.\start-speechmatics.ps1` を実行すると、サーバーの起動と USB のポート転送（`adb reverse`）をまとめて実行可能。

## 検証コマンド

```powershell
npm --prefix .. test
./gradlew.bat :app:assembleDebug :app:testDebugUnitTest :wear:assembleDebug
```
