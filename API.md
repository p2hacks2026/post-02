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

#### クエリ `pending=1`（保留中カード）

`POST /sessions`・`GET /sessions/{id}`・`POST /sessions/{id}/finish`・`PUT /sessions/{id}/audio/{n}` に `pending=1` を付けると、`feedbackItems` に本文の生成待ちのカード（`pending: true`）も入れて返す。付けない場合（旧クライアント）は、本文が埋まったカードだけを返す。

### 3b. `GET /sessions/{id}/events`（SSE・即時通知）

状態とカードの変化を [Server-Sent Events](https://html.spec.whatwg.org/multipage/server-sent-events.html) で即時に送る。従来の `GET /sessions/{id}` の問い合わせも引き続き使える。

- `Content-Type: text/event-stream`
- `event: state`: セッション状態の全体（`pending=1` と同じく、保留中のカードを含む）。接続時に1回送り、以降は変化があれば最短 0.2 秒間隔で送る。変化がなければ1秒ごとに `: keep-alive` のコメント行を送る
- `event: card`: カード1枚の追加・更新・取り消し。発生した時点ですぐ送る
  - 追加・更新: `{ "id": "c1", "category": "用語解説", "target": "RAG", "message": "", "pending": true }`。同じ `id` のカードを置き換える
  - 取り消し: `{ "id": "c1", "removed": true }`（保留中のまま本文が作られなかったカード）
- `status` が `complete` / `failed` になったら、最後の `state` を送って接続を閉じる
- **404**: セッションが見つからない（旧サーバーも 404 を返すため、クライアントは問い合わせだけで動作を続ける）

```
event: card
data: {"id":"c3","category":"用語解説","target":"カイ二乗検定","message":"","pending":true}

event: card
data: {"id":"c3","category":"用語解説","target":"カイ二乗検定","message":"観測値と期待値のずれから、分類の偏りを調べる統計の検定。","pending":false}
```

### 4. `POST /sessions/{id}/finish`

録音を終了し、最終解析を開始する。

- **200**: セッション状態（`status` は `processing` になる）
- **404**: セッションが見つからない

### 5. `PUT /sessions/{id}/self-speaker`

会話録音中（`mode=microphone` かつ `status=recording`）に、手動で「自分」として扱う話者を切り替える。事前登録（`voiceProfile`）による自動話者識別（`Self`）は従来どおりセッション開始時から有効であり、自動認識が別の話者ラベル（例: `S2`）にずれたときの補正として使う。

**リクエストボディ（`application/json`）**

```json
{ "speakerKey": "S2" }
```

- `speakerKey`: `speakers[].key` の値（`S1`, `S2`, `Self` など）。`"UU"` は指定不可。`null` を指定すると本人未特定状態に戻す。
- 複数指定用の `speakerKeys: string[]` も受け付ける。

**レスポンス 200**

再計算後の最新セッション状態を返す（`speakers`・`segments`・`partialIsSelf` が即時反映され、SSE の `event: state` も配信される。以降の Gemini 判定や統計警告も新しい話者を本人として扱う）。

**エラー**

| ステータス | 条件 |
| --- | --- |
| 400 | JSON が不正 / `speakerKey` が `"UU"` またはセッション内に未出現 |
| 404 | セッションが見つからない |
| 409 | `enroll` セッションまたは `recording` 以外の状態 |

### 6. `PUT /sessions/{id}/audio/{sequence}`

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
    "失言：勉強できない奴:\n学力や知識を基準にして相手を「奴」と呼ぶ発言は、侮辱的と受け取られる可能性があります。"
  ],
  "feedbackItems": [
    {
      "id": "c1",
      "category": "失言",
      "target": "勉強できない奴",
      "message": "学力や知識を基準にして相手を「奴」と呼ぶ発言は、侮辱的と受け取られる可能性があります。"
    }
  ],
  "speakers": [
    { "speaker": 0, "key": "Self", "seconds": 10.5, "turns": 2, "share": 0.84 }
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
| `aiAnswer` | string | Gemini の回答（直近の1件。「なし」の場合は空文字）。本文が埋まったカードだけ |
| `feedback` | string[] | Gemini による会話フィードバックの履歴（`「category：target:」` の後に改行して `message` を続けた文字列。target がない場合は `「category：message」`）。検出された順に保持し、重複は排除される |
| `feedbackItems` | object[] | `feedback` と同じ内容を構造化したもの。指摘がない場合は空配列 |
| `feedbackItems[].id` | string | カードの id（`c1`, `c2`, …）。保留中のカードは、本文が埋まると同じ `id` で更新される。旧サーバーの応答では省略される |
| `feedbackItems[].pending` | boolean | 本文の生成待ちか。`pending=1` を付けた応答と SSE にだけ含まれ、保留中のカードは `message` が空文字。全カテゴリ（用語解説・回答候補・失言・警告）で `target`（と `subcategory`）が先に分かる。通知・ウォッチ・グラスには出さない |
| `feedbackItems[].category` | string | 判定項目名。`用語解説`（相手の発言中の語・話題の解説） / `回答候補`（相手からの質問への答えの候補） / `失言`（本人の発言。倫理的・法的に問題がありやめるべきもの） / `警告`（本人の発言や会話の進め方へのアドバイス）のいずれか。旧サーバーが返した `敬語` は、`警告` のサブジャンル `敬語` に相当する |
| `feedbackItems[].subcategory` | string \| undefined | `失言` と `警告` の種類。`失言`: `暴言` / `差別・偏見` / `違法行為の推奨` / `強い下ネタ` / `その他`。`警告`: `敬語` / `自慢` / `愚痴` / `軽い下ネタ` / `デリカシー不足` / `興味がなさそうな話題`（AI 判定）、`質問なし` / `沈黙` / `一人語り`（サーバーの統計で判定）、`発話の偏り`（`warning` と対応）。用語解説・回答候補では省略。未知の値は親カテゴリとして扱う |
| `feedbackItems[].target` | string | 指摘の対象。用語解説は語や話題、回答候補は質問の対象や候補（複数候補は1枚のカードにまとめる）、失言は該当発言の抜粋、警告は抜粋または話題を表す語（質問なし・沈黙・一人語りは省略）。旧サーバーの応答では省略される |
| `feedbackItems[].message` | string | 指摘の説明（判定項目名と target は含まない） |
| `speakers` | object[] | 話者別の統計（発話時間降順） |
| `speakers[].speaker` | number | 話者番号。**0 = 本人（Self）**、1〜 = 他者 |
| `speakers[].key` | string | Speechmatics の生話者ラベル（`"Self"`, `"S1"`, `"S2"` など）。手動で自分を切り替える `PUT /sessions/{id}/self-speaker` に渡す |
| `speakers[].seconds` | number | 発話秒数 |
| `speakers[].turns` | number | 発話ターン数 |
| `speakers[].share` | number | 発話占有率（0〜1） |
| `segments` | object[] | 確定した発話（最大 150 件） |
| `segments[].speaker` | number | 話者番号 |
| `segments[].start` | number | 発話開始秒 |
| `segments[].text` | string | 発話テキスト |
| `warning` | object \| null | 話しすぎ警告 |

### 警告（`warning`）と `警告` カテゴリ

総発話時間が 10 秒以上かつ、1 話者の占有率が 70% 以上になった場合に設定される。

```json
{ "speaker": 0, "share": 0.84 }
```

このほか、本人の声を登録したセッション（`microphone`）では、会話の進め方の警告をサーバーの統計で判定し、`feedbackItems` に `category: "警告"` として追加する。本文は提案調の1文で、`target` は付かない。

| `subcategory` | 条件 | 再通知 |
| --- | --- | --- |
| `一人語り` | 本人が60秒以上、相手に割り込まれず話し続けている | 120秒空ける |
| `質問なし` | 相手も話している会話で、本人の最後の質問から180秒以上たっている | 180秒空ける |
| `沈黙` | 20秒以上の会話のあと、10秒以上誰も話していない | 同じ無音では1回だけ |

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
- `aiAnswer`（判定 AI）はサーバが `AI_API_KEY`（Gemini）を保持している場合のみ有効。`LLM_PROVIDER=openai` のときは `OPENAI_API_KEY` で OpenAI（Fast mode）を使う。プロンプトの判定基準に該当する発言がある場合のみコメントを返し、該当しなければ空文字を返す。検出したフィードバックはすべて `feedback` 配列と `feedbackItems` 配列に蓄積される（Gemini の出力は Structured Outputs で `category` / `target` / `message` の JSON として受け取る）。本人か相手かは Speechmatics の話者ラベルで決める（`Self` = 本人、`S1` 以降 = 相手、`UU` = 不明）。Gemini は指摘のもとになった発言の番号を返し、サーバはその発言の話者が判定項目の対象（用語解説・回答候補は相手、失言・敬語は本人）と一致する指摘だけを返す。不明の発言は判定しない。声が未登録の場合、または声の照合に失敗した場合は本人を特定できないため、全員の発言を本人・相手の両方として判定する。
- Speechmatics リアルタイム接続では会話時の既定値として `prefer_current_speaker: true` を指定し、発話途中のラベル反転を抑えている。また、`voiceProfile` には複数クリップ分の `speaker_identifiers` を渡すことができ、会話中に `PUT /sessions/{id}/self-speaker` で本人ラベルを手動で切り替えることもできる。