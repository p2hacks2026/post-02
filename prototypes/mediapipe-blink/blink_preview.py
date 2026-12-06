# まぶたのランドマークと瞬き判定を処理する。単体で実行するとMac・Windows用のカメラプレビューを開く。
"""Mac・Windowsで目の輪郭と瞬き検知を確認する試作。"""

from __future__ import annotations

import argparse
from math import dist
from pathlib import Path
from time import monotonic


# MediaPipeの左右の目の輪郭。点番号は左右反転前の画像を基準とする。
EYE_CONTOURS = (
    (33, 7, 163, 144, 145, 153, 154, 155, 133, 173, 157, 158, 159, 160, 161, 246),
    (362, 382, 381, 380, 374, 373, 390, 249, 263, 466, 388, 387, 386, 385, 384, 398),
)
# 目尻・目頭と、上下のまぶたの対応する2組。縦幅を横幅で割って距離の影響を抑える。
EYE_RATIOS = ((33, 133, 160, 144, 158, 153), (362, 263, 385, 380, 387, 373))
CLOSED_RATIO = 0.19
OPEN_RATIO = 0.24
MAX_BLINK_SECONDS = 0.5


class BlinkCounter:
    def __init__(self):
        self.count = 0
        self.interval = None
        self.previous_blink = None
        self.closed_at = None
        self.saw_open = False

    def update(self, ratio: float | None, now: float) -> None:
        if ratio is None:
            # 顔を見失った前後をつなげると、復帰時に誤カウントする。
            self.closed_at = self.previous_blink = self.interval = None
            self.saw_open = False
        elif ratio >= OPEN_RATIO:
            if self.closed_at is not None and now - self.closed_at <= MAX_BLINK_SECONDS:
                self.count += 1
                if self.previous_blink is not None:
                    self.interval = now - self.previous_blink
                self.previous_blink = now
            self.closed_at = None
            self.saw_open = True
        elif ratio <= CLOSED_RATIO and self.saw_open and self.closed_at is None:
            # 開く・閉じるに別のしきい値を使い、境界付近の揺れを無視する。
            self.closed_at = now


def eye_ratio(points, indices):
    corner_a, corner_b, upper_a, lower_a, upper_b, lower_b = (
        points[index] for index in indices
    )
    width = dist(corner_a, corner_b)
    if width < 1:
        return None
    return (dist(upper_a, lower_a) + dist(upper_b, lower_b)) / (2 * width)


def create_landmarker(model: Path):
    import mediapipe as mp

    return mp.tasks.vision.FaceLandmarker.create_from_options(
        mp.tasks.vision.FaceLandmarkerOptions(
            base_options=mp.tasks.BaseOptions(model_asset_path=str(model)),
            running_mode=mp.tasks.vision.RunningMode.VIDEO,
            num_faces=1,
        )
    )


class BlinkAnalyzer:
    def __init__(self, detector):
        self.detector = detector
        self.counter = BlinkCounter()
        self.previous_ms = -1
        self.previous_frame = None

    def analyze(self, rgb):
        import mediapipe as mp

        height, width = rgb.shape[:2]
        now = monotonic()
        if self.previous_frame is not None and now - self.previous_frame > MAX_BLINK_SECONDS:
            self.counter.update(None, now)
        self.previous_frame = now
        # VIDEOモードではタイムスタンプが厳密に増加する必要がある。
        self.previous_ms = max(self.previous_ms + 1, int(now * 1000))
        image = mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb)
        faces = self.detector.detect_for_video(image, self.previous_ms).face_landmarks

        contours = []
        ratio = None
        if faces:
            # 比率は画素座標で求め、描画用の座標は画像の縦横に依存しない形式で返す。
            points = [(point.x * width, point.y * height) for point in faces[0]]
            left, right = (eye_ratio(points, indices) for indices in EYE_RATIOS)
            if left is not None and right is not None:
                ratio = (left + right) / 2
            contours = [[(faces[0][i].x, faces[0][i].y) for i in indices] for indices in EYE_CONTOURS]
        self.counter.update(ratio, now)
        return {"hasFace": bool(faces), "contours": contours, "ratio": ratio,
                "count": self.counter.count, "interval": self.counter.interval}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", type=Path, required=True, help="face_landmarker.task のパス")
    parser.add_argument("--camera", type=int, default=0, help="使用するカメラの番号")
    args = parser.parse_args()
    if not args.model.is_file():
        parser.error(f"モデルが見つかりません: {args.model}")

    import cv2
    import numpy as np

    window = "Me-yasume - Blink Preview"
    camera = cv2.VideoCapture(args.camera)
    try:
        if not camera.isOpened():
            raise SystemExit("カメラを開けません。カメラの権限や --camera の番号を確認してください。")
        with create_landmarker(args.model) as detector:
            analyzer = BlinkAnalyzer(detector)
            while True:
                received, frame = camera.read()
                if not received:
                    raise SystemExit("カメラから映像を取得できませんでした。")

                # 解析と描画を同じ画像で行い、最後に左右反転して鏡のように表示する。
                # 長辺を640pxに抑え、縦横比は維持する。
                height, width = frame.shape[:2]
                if max(width, height) > 640:
                    scale = 640 / max(width, height)
                    frame = cv2.resize(frame, (round(width * scale), round(height * scale)),
                                       interpolation=cv2.INTER_AREA)
                    height, width = frame.shape[:2]

                rgb = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
                result = analyzer.analyze(rgb)
                for contour in result["contours"]:
                    outline = np.array([(x * width, y * height) for x, y in contour], dtype=np.int32)
                    cv2.polylines(frame, [outline], True, (0, 255, 0), 2, cv2.LINE_AA)

                frame = cv2.flip(frame, 1)
                ratio = result["ratio"]
                seconds = result["interval"]
                interval = f"{seconds:.2f}s" if seconds is not None else "--"
                eye_state = f"Eye ratio: {ratio:.2f}" if ratio is not None else "Eyes not detected"
                for y, label in enumerate(
                    (eye_state, f"Blinks: {result['count']}  Interval: {interval}", "Q / Esc to quit"),
                    start=1,
                ):
                    cv2.putText(frame, label, (10, y * 24), cv2.FONT_HERSHEY_SIMPLEX,
                                0.52, (255, 255, 255), 2, cv2.LINE_AA)
                cv2.imshow(window, frame)
                key = cv2.waitKey(1) & 0xFF
                if key in (ord("q"), 27) or cv2.getWindowProperty(window, cv2.WND_PROP_VISIBLE) < 1:
                    break
    finally:
        camera.release()
        cv2.destroyAllWindows()


if __name__ == "__main__":
    main()
