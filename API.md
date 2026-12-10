# CommunicationAssistant バックエンド API 仕様

会話支援アプリのバックエンド HTTP API。Android クライアントから録音音声（PCM）を受け取り、Speechmatics（または OpenAI）で文字起こし・話者分離した結果と、Gemini による会話フィードバック（`aiAnswer` / `feedback`）を返す。

- **ベース URL**: `https://communicationassistant.fly.dev`
- **認証**: なし（公開 API）。外部サービス用の API キーはサーバ側の環境変数（`SPEECHMATICS_API_KEY` / `OPENAI_API_KEY` / `AI_API_KEY`）で管理する。

---

## 共通仕様

- レスポンスはすべて `application/json; charset=utf-8`、`Cache-Control: no-store`。
- エラー時は `{ "error": "メッセージ" }` を返す（HTTP ステータスは 4xx / 5xx）。

### 音声データ形式（`PUT /sessions/{id}/audio/{n}` の本文）

- 形式: raw PCM（ヘッダなし）
- サンプルレート: 16,000 Hz
- ビット深度: 16bit signed little-endian（S16LE）
- チャンネル: 1（モノラル）
- 1 チャンクのサイズ: 2 〜 32,000 バイト（＝1 秒分、偶数バイト）
- `Content-Type: application/octet-stream`

---

## エンドポイント

### 1. `GET /health`

サーバの稼働状況を返す。

**レスポンス 200**

```json
{ "microphoneAvailable": true, "maxSeconds": 300 }
```

| フィールド | 型 | 説明 |
| --- | --- | --- |
| `microphoneAvailable` | boolean | Speechmatics / OpenAI キーが設定済みでマイク録音が可能か |
| `maxSeconds` | number | 録音の最大秒数（300） |

### 1b. `GET /healthz`（診断用・上流サービスの到達確認）

Speechmatics と Gemini へ**実際に接続**し、それぞれの到達可否を個別に返す。手動のトラブルシュート用で、Fly の死活監視（`/health`）とは別。

**レスポンス 200**

```json
{
  "server": "ok",
  "speechmatics": { "configured": true, "ok": true, "error": null },
  "gemini": { "configured": true, "ok": true, "error": null, "model": "gemini-3.5-flash-lite" },
  "checkedAt": "2026-12-09T00:00:00.000Z"
}
```

| フィールド | 説明 |
| --- | --- |
| `server` | サーバが応答していれば `"ok"`。このエンドポイント自体に到達できない場合はサーバ停止と判断できる |
| `speechmatics` / `gemini` | `configured`（キー設定の有無）、`ok`（実際に接続できたか）、`error`（失敗理由） |

---

### 2. `POST /sessions?mode={mode}`

録音セッションを作成する。

**クエリパラメータ**

| `mode` | 説明 |
| --- | --- |
| `demo` | 組み込みのデモ台本で文字起こしを試す（外部 API 不要） |
| `microphone` | Speechmatics（または OpenAI）でリアルタイム文字起こし・話者分離。`AI_API_KEY` があれば Gemini Live フィードバックも有効 |
| `enroll` | 自分の声を登録する（Speechmatics が話者識別子を返す） |

**リクエストボディ（`microphone` のみ・任意）**

登録済みの声を使う場合、`Content-Type: application/json` で話者識別子の配列を送る。

```json
{ "voiceProfile": ["identifer1", "identifier2"] }
```

- 文字列の配列。最大 50 件・重複不可。

**レスポンス 201**（セッション状態スキーマは後述）

**エラー**

| ステータス | 条件 |
| --- | --- |
| 400 | `mode` が不正 / voiceProfile JSON が不正 |
| 503 | `enroll` なのに Speechmatics 未設定 / `microphone` なのに Speechmatics・OpenAI キー未設定 / Gemini Live 接続失敗 |
| 429 | 同時セッション数が上限（8）超過 |

### 3. `GET /sessions/{id}`

セッションの現在状態を返す。

- **200**: セッション状態
- **404**: セッションが見つからない

### 4. `POST /sessions/{id}/finish`

録音を終了し、最終解析を開始する。

- **200**: セッション状態（`status` は `processing` になる）
- **404**: セッションが見つからない

### 5. `PUT /sessions/{id}/audio/{sequence}`

PCM 音声チャンクを 1 個送る。`sequence` は 0 から始まる連番。

**エラー**

| ステータス | 条件 |
| --- | --- |
| 400 | チャンクサイズ不正（2 未満 / 32,000 超 / 奇数） |
| 404 | セッションが見つからない |
| 409 | `sequence` が連番でない / 録音終了済み |
| 413 | 登録モードで 30 秒超 / 録音が 5 分超 |
| 415 | `Content-Type` が `application/octet-stream` でない |
| 502 | セッションが既に `failed` |

---

## セッション状態スキーマ（各レスポンスで共通）

```json
{
  "id": "138948bd-3fc1-4327-bcde-720bc406e8e1",
  "status": "recording",
  "receivedSeconds": 1.5,
  "analyzedSeconds": 1.25,
  "error": null,
  "realtime": true,
  "partialTranscript": "途中の文字",
  "partialIsSelf": false,
  "voiceProfile": ["identifier1"],
  "aiAnswer": "Gemini の回答（直近の1件）",
  "feedback": [
    "専門用語解説：[VIVANT]: 2023年に放送された日本のテレビドラマです。",
    "失言：[勉強できない奴にはわからないか]: 学力や知識を基準にして相手を「奴」と呼ぶ発言は、侮辱的と受け取られる可能性があります。"
  ],
  "feedbackItems": [
    {
      "category": "専門用語解説",
      "target": "VIVANT",
      "message": "2023年に放送された日本のテレビドラマです。"
    },
    {
      "category": "失言",
      "target": "勉強できない奴にはわからないか",
      "message": "学力や知識を基準にして相手を「奴」と呼ぶ発言は、侮辱的と受け取られる可能性があります。"
    }
  ],
  "speakers": [
    { "speaker": 0, "seconds": 10.5, "turns": 2, "share": 0.84 }
  ],
  "segments": [
    { "speaker": 1, "start": 0.0, "text": "こんにちは" }
  ],
  "warning": { "speaker": 0, "share": 0.84 }
}
```

| フィールド | 型 | 説明 |
| --- | --- | --- |
| `id` | string | セッション ID（UUID） |
| `status` | string | `recording` / `processing` / `complete` / `failed` |
| `receivedSeconds` | number | 受信した音声の秒数（バイト / 32,000） |
| `analyzedSeconds` | number | 解析済みの秒数 |
| `error` | string \| null | エラー時の内容 |
| `realtime` | boolean | Speechmatics リアルタイム経路か |
| `partialTranscript` | string | 認識途中の文字起こし（リアルタイム時のみ） |
| `partialIsSelf` | boolean \| undefined | 途中の話者が本人（Self）か |
| `voiceProfile` | string[] \| undefined | 登録された話者識別子（`complete` 時のみ） |
| `aiAnswer` | string | Gemini の回答（直近の1件。「なし」の場合は空文字） |
| `feedback` | string[] | Gemini による会話フィードバックの履歴。`target` があれば `「category：[target]: message」`、なければ `「category：message」` 形式の文字列。検出された順に保持し、重複は排除される |
| `feedbackItems` | object[] | `feedback` と同じ内容を構造化したもの。指摘がない場合は空配列 |
| `feedbackItems[].category` | string | 判定項目名。`専門用語解説` / `専門的すぎ` / `問題発言` / `重大警告` / `失言` / `敬語` / `注意されたことの振り返り` / `矛盾` / `口論の兆し` のいずれか |
| `feedbackItems[].target` | string | 指摘の対象。`専門用語解説` は解説した用語、`問題発言` / `重大警告` / `失言` / `敬語` は対象の発言をそのまま抜き出したもの。その他の項目で対象を特定できない場合は空文字 |
| `feedbackItems[].message` | string | 指摘の説明（判定項目名と `target` は含まない）。クライアントは `[target]: message` の形で表示する |
| `speakers` | object[] | 話者別の統計（発話時間降順） |
| `speakers[].speaker` | number | 話者番号。**0 = 本人（Self）**、1〜 = 他者 |
| `speakers[].seconds` | number | 発話秒数 |
| `speakers[].turns` | number | 発話ターン数 |
| `speakers[].share` | number | 発話占有率（0〜1） |
| `segments` | object[] | 確定した発話（最大 150 件） |
| `segments[].speaker` | number | 話者番号 |
| `segments[].start` | number | 発話開始秒 |
| `segments[].text` | string | 発話テキスト |
| `warning` | object \| null | 話しすぎ警告 |

### 警告（`warning`）

総発話時間が 10 秒以上かつ、1 話者の占有率が 70% 以上になった場合に設定される。

```json
{ "speaker": 0, "share": 0.84 }
```

---

## ステータス遷移

```
recording ──(POST /finish)──> processing ──> complete
                                        └──> failed
```

- `recording`: 音声を受付中。
- `processing`: 終了処理・最終解析中。クライアントは `complete` / `failed` になるまでポーリングする。
- `complete`: 解析完了。
- `failed`: 文字起こし・Gemini エラー等で失敗。

---

## 運用上の制約

- **セッション状態はプロセス内メモリに保持される（DB なし）。** そのため**単一インスタンス（1 Machine）で運用する**こと。複数 Machine に負荷分散すると、別インスタンスに振られたリクエストが `404`（セッションが見つからない）になる。
- 同時セッション数は最大 8 件。超過時は 429。
- アイドル状態のセッションは 5 分で破棄される。
- 録音は最大 5 分。声の登録は 5〜30 秒。
- 音声データは永続保存されない（Speechmatics へストリーム送信されるか、OpenAI 経路でメモリ上に一時保持されるのみ）。
- `aiAnswer`（Gemini 機能）はサーバが `AI_API_KEY` を保持している場合のみ有効。プロンプトの判定基準に該当する発言がある場合のみコメントを返し、該当しなければ空文字を返す。検出したフィードバックはすべて `feedback` 配列と `feedbackItems` 配列に蓄積される（Gemini の出力は Structured Outputs で `category` / `target` / `message` の JSON として受け取る）。