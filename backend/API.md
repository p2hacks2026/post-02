| `maxSeconds` | number | 録音の最大秒数（300） |

### 1b. `GET /healthz`（診断用・上流サービスの到達確認）

Speechmatics と Gemini へ**実際に接続**し、それぞれの到達可否を個別に返す。手動のトラブルシュート用で、Fly の死活監視（`/health`）とは別。

**レスポンス 200**

```json
{
  "server": "ok",
  "speechmatics": { "configured": true, "ok": true, "error": null },
  "gemini": { "configured": true, "ok": true, "error": null, "model": "gemini-3.8-live" },
  "checkedAt": "2026-12-09T00:00:00.000Z"
}
```

| フィールド | 説明 |
| --- | --- |
| `server` | サーバが応答していれば `"ok"`。このエンドポイント自体に到達できない場合はサーバ停止と判断できる |
| `speechmatics` / `gemini` | `configured`（キー設定の有無）、`ok`（実際に接続できたか）、`error`（失敗理由） |

---

### 2. `POST /sessions?mode={mode}`