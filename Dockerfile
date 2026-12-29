# syntax=docker/dockerfile:1

FROM node:22-bookworm-slim AS base
WORKDIR /app
COPY package.json package-lock.json ./

FROM base AS build
RUN --mount=type=cache,target=/root/.npm npm ci --prefer-offline
COPY nest-cli.json tsconfig.json tsconfig.build.json ./
COPY libs ./libs

FROM build AS build-worker
COPY apps/worker ./apps/worker
RUN npm run build -- worker

FROM build AS build-indexer
COPY apps/indexer ./apps/indexer
RUN npm run build -- indexer

FROM build AS build-api
COPY apps/api ./apps/api
RUN npm run build -- api

FROM base AS runtime
ENV NODE_ENV=production
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev --prefer-offline
USER node

FROM runtime AS local-tools
USER root
RUN mkdir /data /worker && chown node:node /data /worker
USER node
COPY sandbox ./sandbox
COPY libs/contracts/src/abi ./libs/contracts/src/abi

FROM runtime AS worker
COPY --from=build-worker /app/dist/apps/worker ./dist/apps/worker
CMD ["node", "dist/apps/worker/main.js"]

FROM runtime AS indexer
COPY --from=build-indexer /app/dist/apps/indexer ./dist/apps/indexer
EXPOSE 3000
CMD ["node", "dist/apps/indexer/main.js"]

FROM runtime AS api-base
COPY --from=build-api /app/dist/apps/api ./dist/apps/api
ENV HOST=0.0.0.0
EXPOSE 3000
CMD ["node", "dist/apps/api/main.js"]

FROM api-base AS api-merchant-local
COPY scripts/merchant-local/signup-smoke.cjs ./merchant-local/signup-smoke.cjs

FROM runtime AS merchant-kms-local
WORKDIR /app
COPY scripts/merchant-local/kms.cjs ./merchant-local/kms.cjs
CMD ["node", "merchant-local/kms.cjs"]

FROM api-base AS api
