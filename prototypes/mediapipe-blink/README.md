# Me-yasume PC版の瞬き計測試作

Apple Silicon Mac・Windows向け。カメラ映像に左右のまぶたを緑の線で表示し、瞬きの回数と直近2回の間隔を表示します。映像は端末内で処理し、録画や送信はしません。

リポジトリのルートから実行してください。Python 3.14で検証しています。

## macOS

```sh
cd prototypes/mediapipe-blink
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
curl -fL https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task -o face_landmarker.task
.venv/bin/python blink_preview.py --model face_landmarker.task
```

## Windows PowerShell

```powershell
cd prototypes/mediapipe-blink
py -3.14 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
curl.exe -fL https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task -o face_landmarker.task
.\.venv\Scripts\python.exe blink_preview.py --model face_landmarker.task
```

外付けカメラなどに切り替えるには `--camera 1` を追加します。終了はプレビュー上で **Q** または **Esc**。カメラへのアクセスを求められたら、実行元のターミナルを許可してください。

## 判定の確認

- 正面を向いて、左右のまぶたに緑の線が重なる。
- 意図的に20回瞬きして、表示のカウントと照合する。目を閉じ続けても回数が増えないことを確認する。
- 顔を外すと線と間隔が消える。画面内に戻るだけで瞬きとして数えない。

まぶたの縦幅と目の横幅の比で開閉を判定します。しきい値は試作用の初期値です。眼鏡・照明・姿勢を変えたときの取りこぼしと誤カウントは実機で確認してください。

## マスク着用時の確認

同じカメラ・照明・距離でマスクなしとマスクありを比較します。MacアプリとPythonプレビューは、同じMediaPipeの検出・集計処理を使います。アプリでは「目の検出：2 / 2」、Pythonプレビューでは両目の緑の輪郭で検出状態を確認できます。輪郭が安定したら意図的に20回瞬きし、表示された回数と照合します。

## MacのSwiftUIアプリから計測する（開発用）

初回の依存関係とモデルの準備を済ませ、Pythonのカメラプレビューや以前手動で起動したサービスを終了します。Xcodeで共有スキーム **blink** と実行先 **My Mac** を選び、**⌘R** で実行してください。スキームがモデルの読み込みとローカルサービスの起動を行うので、ターミナルで起動コマンドを打つのは不要です。Xcodeで **■** を押すと、スキームが起動したサービスを停止します。

アプリの「開始」でまぶたの輪郭、瞬きの回数と間隔が表示されます。カメラはMacアプリが管理し、縮小した画像を同じMacの `127.0.0.1` に渡します。Pythonは別途カメラを起動しません。起動できないときは `.venv/meyasume-xcode.log` を確認してください。

自動起動は開発用スキームの機能です。配布版ではPythonランタイムとモデルの同梱が必要です。
