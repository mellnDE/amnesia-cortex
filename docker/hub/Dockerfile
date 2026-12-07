FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json* tsconfig.base.json tsconfig.json ./
COPY packages/protocol/package.json packages/protocol/tsconfig.json packages/protocol/
COPY packages/hub/package.json packages/hub/tsconfig.json packages/hub/
RUN npm ci --ignore-scripts --workspace=@cortex/protocol --workspace=@cortex/hub || npm install --ignore-scripts --workspace=@cortex/protocol --workspace=@cortex/hub

COPY packages/protocol/src packages/protocol/src
COPY packages/hub/src packages/hub/src
RUN npm run build --workspace=@cortex/protocol && npm run build --workspace=@cortex/hub

FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=8787
ENV HOST=0.0.0.0
ENV DATA_DIR=/data

COPY --from=builder /app/package.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages/protocol/package.json packages/protocol/
COPY --from=builder /app/packages/protocol/dist packages/protocol/dist
COPY --from=builder /app/packages/hub/package.json packages/hub/
COPY --from=builder /app/packages/hub/dist packages/hub/dist

RUN mkdir -p /data && chown -R node:node /app /data
USER node
VOLUME ["/data"]
EXPOSE 8787

CMD ["node", "packages/hub/dist/cli.js", "start"]
