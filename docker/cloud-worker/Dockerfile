FROM node:22-bookworm-slim AS builder
WORKDIR /app

COPY package.json package-lock.json* tsconfig.base.json tsconfig.json ./
COPY packages/protocol/package.json packages/protocol/tsconfig.json packages/protocol/
COPY packages/hub/package.json packages/hub/tsconfig.json packages/hub/
COPY packages/node/package.json packages/node/tsconfig.json packages/node/
COPY packages/cloud-worker/package.json packages/cloud-worker/tsconfig.json packages/cloud-worker/
RUN npm ci --ignore-scripts --workspace=@cortex/protocol --workspace=@cortex/hub --workspace=@cortex/node --workspace=@cortex/cloud-worker || npm install --ignore-scripts --workspace=@cortex/protocol --workspace=@cortex/hub --workspace=@cortex/node --workspace=@cortex/cloud-worker

COPY packages/protocol/src packages/protocol/src
COPY packages/hub/src packages/hub/src
COPY packages/node/src packages/node/src
COPY packages/cloud-worker/src packages/cloud-worker/src
RUN npm run build --workspace=@cortex/protocol \
 && npm run build --workspace=@cortex/hub \
 && npm run build --workspace=@cortex/node \
 && npm run build --workspace=@cortex/cloud-worker

FROM node:22-bookworm-slim AS runtime
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends git python3 openssh-client ca-certificates curl && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production
ENV CLOUD_DATA_DIR=/workspaces

COPY --from=builder /app/package.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages/protocol/package.json packages/protocol/
COPY --from=builder /app/packages/protocol/dist packages/protocol/dist
COPY --from=builder /app/packages/hub/package.json packages/hub/
COPY --from=builder /app/packages/hub/dist packages/hub/dist
COPY --from=builder /app/packages/node/package.json packages/node/
COPY --from=builder /app/packages/node/dist packages/node/dist
COPY --from=builder /app/packages/cloud-worker/package.json packages/cloud-worker/
COPY --from=builder /app/packages/cloud-worker/dist packages/cloud-worker/dist

RUN mkdir -p /workspaces && chown -R node:node /app /workspaces
USER node
VOLUME ["/workspaces"]

CMD ["node", "packages/cloud-worker/dist/cli.js", "start", "--data", "/workspaces"]
