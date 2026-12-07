# Phage container image. Tag pinned to installed Playwright version in package.json (1.65.2).
FROM mcr.microsoft.com/playwright:v1.65.2-noble

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY . .
RUN mkdir -p /app/data/artifacts

ENV NODE_ENV=production \
    PORT=8080 \
    HEADLESS=1 \
    ARTIFACTS_DIR=/app/data/artifacts

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/healthz').then(r => { if (!r.ok) process.exit(1); }).catch(() => process.exit(1))"

CMD ["sh", "-c", "npm run migrate && npm start"]
