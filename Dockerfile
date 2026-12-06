FROM node:24-slim

WORKDIR /app/server
COPY server/package*.json ./
RUN npm ci --omit=dev

WORKDIR /app
COPY server/src ./server/src
COPY shared/score.js ./shared/score.js
COPY *.html *.js *.css *.svg *.png *.jpg *.webmanifest ./
RUN install -d -o node -g node -m 0700 /app/server/data /app/server/uploads

ENV NODE_ENV=production PORT=3000 HOST=0.0.0.0
ENV DB_PATH=./data/running.sqlite UPLOAD_DIR=./uploads STATIC_DIR=../ DEFAULT_ROOM_CODE=default

USER node
VOLUME ["/app/server/data", "/app/server/uploads"]
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 CMD node -e "fetch('http://127.0.0.1:3000/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server/src/server.js"]
