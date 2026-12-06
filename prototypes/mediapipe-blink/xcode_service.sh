#!/bin/sh
# 開発用。Xcodeが起動したサービスだけを停止する。
set -eu

directory=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)
python="$directory/.venv/bin/python"
service="$directory/blink_service.py"
model="$directory/face_landmarker.task"
pid_file="$directory/.venv/meyasume-xcode.pid"
log_file="$directory/.venv/meyasume-xcode.log"

managed_pid() {
    [ -r "$pid_file" ] || return 1
    read -r pid < "$pid_file" || return 1
    case "$pid" in ''|*[!0-9]*) return 1 ;; esac
    command=$(/bin/ps -p "$pid" -o command=) || return 1
    case "$command" in
        *"$service --model $model") printf '%s\n' "$pid" ;;
        *) return 1 ;;
    esac
}

case "${1:-}" in
    start)
        if [ ! -x "$python" ] || [ ! -r "$model" ]; then
            printf '%s\n' "MediaPipeの初回セットアップが必要です: $directory/README.md" >&2
            exit 1
        fi
        if managed_pid >/dev/null; then exit 0; fi

        # Xcodeの実行アクションが終わっても、標準入出力を閉じた子プロセスは動き続ける。
        /usr/bin/nohup "$python" "$service" --model "$model" > "$log_file" 2>&1 </dev/null &
        pid=$!
        printf '%s\n' "$pid" > "$pid_file"

        # モデルの初期化とポートの確保が済んでからアプリを起動する。
        for _ in $(/usr/bin/jot 30); do
            if ! kill -0 "$pid" 2>/dev/null; then break; fi
            if /usr/bin/grep -q 'MediaPipe 起動済み' "$log_file"; then exit 0; fi
            sleep 0.5
        done
        kill "$pid" 2>/dev/null || true
        rm -f "$pid_file"
        printf '%s\n' "MediaPipeの起動に失敗しました: $log_file" >&2
        exit 1
        ;;
    stop)
        if pid=$(managed_pid); then kill "$pid" 2>/dev/null || true; fi
        rm -f "$pid_file"
        ;;
    *) exit 2 ;;
esac
