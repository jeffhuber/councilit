FROM node:22-slim AS builder
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/hub/package.json apps/hub/
COPY apps/web/package.json apps/web/
COPY apps/runner/package.json apps/runner/
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
RUN apt-get update && apt-get install -y --no-install-recommends poppler-utils ffmpeg && rm -rf /var/lib/apt/lists/*
COPY --from=builder /app/package.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages/shared/package.json ./packages/shared/
COPY --from=builder /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder /app/apps/hub/package.json ./apps/hub/
COPY --from=builder /app/apps/hub/dist ./apps/hub/dist
COPY --from=builder /app/apps/hub/db ./apps/hub/db
COPY --from=builder /app/apps/web/dist ./apps/web/dist
EXPOSE 8787
CMD ["node", "apps/hub/dist/server.js"]
