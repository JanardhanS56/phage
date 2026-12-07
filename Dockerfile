# Skeleton. Phase 12 finalises this. Pin the tag to the Playwright version in package.json.
FROM mcr.microsoft.com/playwright:v1.49.0-jammy
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
ENV NODE_ENV=production PORT=8080 HEADLESS=1
EXPOSE 8080
CMD ["sh", "-c", "npm run migrate && npm start"]
