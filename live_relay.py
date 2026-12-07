# 文字起こしを Gemini Live に送り、回答を API に送るだけの版
#
# 役目:
#   受け取った文字起こし → Gemini Live API に送る → 回答をもらう → 回答を送り先API に送る
#
# 使い方（受け取り側のコードから）:
#   relay = Relay()
#   await relay.start()
#   relay.on_line(話者名, 文字)    … 確定した文字起こしを受け取るたびに呼ぶ
#   await relay.stop()             … 終了するときに呼ぶ
#
# .env:
#   AI_API_KEY=Geminiのキー
#   OUTPUT_URL=送り先のURL（省略すると画面に出すだけ）
#   LIVE_MODEL=gemini-3.8-live（省略可）

import asyncio
import contextlib
import json
import os
import re
import sys
import time
import urllib.request
from datetime import datetime

from dotenv import load_dotenv

load_dotenv()

# ========== 設定 ==========
AI_KEY = os.getenv("AI_API_KEY")
OUTPUT_URL = os.getenv("OUTPUT_URL", "")
LIVE_MODEL = os.getenv("LIVE_MODEL", "gemini-3.8-live")
LIVE_API_VERSION = os.getenv("LIVE_API_VERSION", "v1beta")
LIVE_TIMEOUT = 15.0        # 返事を待つ最長時間（秒）
LIVE_REFRESH_SEC = 780     # 接続は約15分で切れるため、13分で張り直す
SEED_LINES = 100            # 張り直すとき、Live に入れ直す過去の発言数（適当に100にしている） 

# Gemini への指示(とても適当)  
SYSTEM_PROMPT = """あなたは、会話を支援するAIです。
会話の文字起こし（話者名つき）が届きます。会話に不適切なことがあれば、短く(20文字以内)コメントしてください。
特に伝えることがなければ、「なし」とだけ答えてください。"""


# ========== Gemini Live API ==========
class LiveChannel:
    def __init__(self):
        self.stack = None
        self.session = None
        self.t_start = 0.0
        self.buf = []
        self.waiter = None
        self.recv_task = None

    async def connect(self):
        await self.close()
        from google import genai
        from google.genai import types
        gc = genai.Client(api_key=AI_KEY, http_options=types.HttpOptions(api_version=LIVE_API_VERSION))
        cfg = {
            "response_modalities": ["AUDIO"],       # このモデルは音声応答のみ。文字は文字起こしで受け取る
            "output_audio_transcription": {},
            "system_instruction": SYSTEM_PROMPT,
        }
        self.stack = contextlib.AsyncExitStack()
        self.session = await self.stack.enter_async_context(
            gc.aio.live.connect(model=LIVE_MODEL, config=cfg)
        )
        self.t_start = time.time()
        self.recv_task = asyncio.create_task(self._recv(self.session))

    async def close(self):
        if self.recv_task:
            self.recv_task.cancel()
            self.recv_task = None
        if self.stack:
            try:
                await self.stack.aclose()
            except Exception:
                pass
        self.stack = None
        self.session = None

    async def _recv(self, session):
        try:
            while True:
                async for msg in session.receive():
                    sc = msg.server_content
                    if not sc:
                        continue
                    if sc.output_transcription and sc.output_transcription.text:
                        self.buf.append(sc.output_transcription.text)
                    if sc.turn_complete and self.waiter and not self.waiter.done():
                        self.waiter.set_result("".join(self.buf))
        except asyncio.CancelledError:
            raise
        except Exception as e:
            if self.session is session:
                self.session = None
            if self.waiter and not self.waiter.done():
                self.waiter.set_exception(e)

    async def ask(self, text, seed=None):
        """text を送り、Gemini の回答を返す。seed は、接続を張り直すときに添える過去の会話。"""
        if self.session is None or time.time() - self.t_start > LIVE_REFRESH_SEC:
            await self.connect()
            if seed:
                text = "（ここまでの会話）\n" + "\n".join(seed) + "\n（ここから新しい発言）\n" + text
        self.buf = []
        self.waiter = asyncio.get_running_loop().create_future()
        await self.session.send_realtime_input(text=text)
        try:
            return (await asyncio.wait_for(self.waiter, LIVE_TIMEOUT)).strip()
        except Exception:
            self.session = None     # 返事が来ないときは、次回に接続を張り直す
            raise


# ========== 送り先API ==========
def _post(payload):
    req = urllib.request.Request(
        OUTPUT_URL,
        data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
        headers={"Content-Type": "application/json; charset=utf-8"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=10) as r:
        return r.status


async def send_to_api(answer):
    """回答を画面に出し、OUTPUT_URL があればそこへ送る。"""
    now = datetime.now().strftime("%H:%M:%S")
    print(f"\n   ★ {now} Gemini: {answer}")
    if answer == "なし" or not OUTPUT_URL:
        return
    try:
        status = await asyncio.to_thread(_post, {"answer": answer, "time": now})
        print(f"   [送信] → {status}")
    except Exception as e:
        print(f"   [送信エラー] {type(e).__name__} {e}")


# ========== 本体 ==========
class Relay:
    def __init__(self):
        self.history = []           # 過去の発言（接続を張り直すときに使う）
        self.queue = None
        self.live = LiveChannel()
        self.worker = None

    async def start(self):
        if not AI_KEY:
            raise SystemExit(".env に AI_API_KEY がありません。")
        self.queue = asyncio.Queue()
        await self.live.connect()
        self.worker = asyncio.create_task(self._worker())
        print(f"Live API 接続OK: {LIVE_MODEL}")

    async def stop(self):
        """送った発言への回答が出そろうのを待ってから、接続を閉じる。"""
        try:
            await asyncio.wait_for(self.queue.join(), LIVE_TIMEOUT + 5)
        except Exception:
            pass
        if self.worker:
            self.worker.cancel()
        await self.live.close()

    def on_line(self, speaker, text):
        """確定した文字起こしを受け取るたびに呼ぶ（イベントループの中で呼ぶこと）。"""
        if text.strip():
            self.queue.put_nowait(f"{speaker}: {text.strip()}")

    async def _worker(self):
        while True:
            lines = [await self.queue.get()]
            while not self.queue.empty():           # 待っている間にたまった発言は、まとめて送る
                lines.append(self.queue.get_nowait())
            try:
                answer = await self.live.ask("\n".join(lines), self.history[-SEED_LINES:])
                self.history += lines
                if answer:
                    await send_to_api(answer)
            except Exception as e:
                print(f"[Liveでエラー] {type(e).__name__} {e}")
            finally:
                for _ in lines:
                    self.queue.task_done()


# ========== 動作確認用: 標準入力から文字起こしを受け取る ==========
#   S1: 今回の分析は因子分析を使いました。   … 発言（話者名: 文字）
#   /quit                                     … 終了
async def main():
    relay = Relay()
    await relay.start()
    print("話者名: 文字 の形で入力してください（話者名を省くと S1）。/quit で終了\n")
    loop = asyncio.get_running_loop()
    while True:
        line = await loop.run_in_executor(None, sys.stdin.readline)
        cmd = line.strip()
        if not line or cmd == "/quit":
            break
        m = re.match(r"^([^:：]{1,10})[:：]\s*(.+)$", cmd)
        speaker, text = (m.group(1), m.group(2)) if m else ("S1", cmd)
        relay.on_line(speaker, text)
    await relay.stop()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        print("\n終了しました")
