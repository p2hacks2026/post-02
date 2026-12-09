# ビルドコンテキストはリポジトリルート（package.json / backend/ がある場所）。

FROM node:22-slim

WORKDIR /app

# 依存を先にコピーしてインストール（レイヤキャッシュ効率化のため）
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# サーバー本体をコピー
COPY backend ./backend

# 外部から到達できるよう 0.0.0.0 で listen する（server.mjs が参照する）
ENV HOST=0.0.0.0 \
    PORT=8080

EXPOSE 8080

CMD ["node", "backend/server.mjs"]