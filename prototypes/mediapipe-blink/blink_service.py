# Macアプリから画像を受け取り、同じ端末内でMediaPipeの計測結果を返す。カメラは開かない。
"""Macアプリからフレームを受け取る、開発用のローカル計測サービス。"""

import argparse
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
from pathlib import Path

import cv2
import numpy as np

from blink_preview import BlinkAnalyzer, BlinkCounter, create_landmarker


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", type=Path, required=True)
    args = parser.parse_args()

    with create_landmarker(args.model) as detector:
        analyzer = BlinkAnalyzer(detector)
        active_session = None

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                nonlocal active_session
                session = self.headers.get("X-Measurement-Session")
                try:
                    size = int(self.headers.get("Content-Length", "0"))
                except ValueError:
                    size = 0
                if self.path != "/analyze" or not session or not 0 < size <= 512_000:
                    self.send_error(400)
                    return

                self.connection.settimeout(2)
                encoded = np.frombuffer(self.rfile.read(size), dtype=np.uint8)
                frame = cv2.imdecode(encoded, cv2.IMREAD_COLOR)
                if frame is None:
                    self.send_error(400)
                    return

                if session != active_session:
                    # 「開始」ごとに集計をリセットし、モデル本体は引き続き利用する。
                    analyzer.counter = BlinkCounter()
                    analyzer.previous_frame = None
                    active_session = session
                result = analyzer.analyze(cv2.cvtColor(frame, cv2.COLOR_BGR2RGB))
                payload = json.dumps(result, allow_nan=False).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                try:
                    self.wfile.write(payload)
                except (BrokenPipeError, ConnectionResetError):
                    # Mac側が停止して接続を切った場合は次の要求を待つ。
                    pass

            def log_message(self, format, *args):
                # 毎フレームのHTTPログを省く。映像は保存しない。
                pass

        # 端末外からの接続を受け付けない。
        with HTTPServer(("127.0.0.1", 18765), Handler) as server:
            print("MediaPipe 起動済み (127.0.0.1:18765)", flush=True)
            try:
                server.serve_forever()
            except KeyboardInterrupt:
                pass


if __name__ == "__main__":
    main()
