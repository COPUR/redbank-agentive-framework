# syntax=docker/dockerfile:1
#
# Monorepo image build. Build context must be the repository root:
#
#   docker build --build-arg APP=agent1-ingestion -t redbank/agent1-ingestion .
#
# Each app also ships an apps/<app>/Dockerfile with the same content and its
# APP default pre-set, so `docker build -f apps/<app>/Dockerfile .` works too.
ARG APP=temporal-orchestrator

# ---------------------------------------------------------------- build stage
FROM node:22-slim AS build
WORKDIR /repo
COPY package.json package-lock.json* tsconfig.base.json tsconfig.json ./
COPY packages ./packages
COPY apps ./apps
COPY tools ./tools
# Install workspace dependencies (npm ci needs the lockfile; fall back for fresh clones).
RUN if [ -f package-lock.json ]; then npm ci --ignore-scripts; else npm install --ignore-scripts; fi
RUN npx tsc -b \
 && find packages apps tools -path '*/dist/*' -name '*.test.js*' -delete \
 && find packages apps tools -path '*/dist/*' -name '*.test.d.ts*' -delete \
 && for public in apps/*/public; do if [ -d "$public" ]; then cp -r "$public" "$(dirname "$public")/dist/public"; fi; done \
 && npm prune --omit=dev

# -------------------------------------------------------------- runtime stage
FROM node:22-slim AS runtime
ARG APP
ENV NODE_ENV=production \
    REDBANK_MODE=live \
    AGENT_MODE=serve \
    LOG_FORMAT=json \
    APP=${APP}
WORKDIR /repo
RUN groupadd --system redbank && useradd --system --gid redbank --home /repo redbank
COPY --from=build --chown=redbank:redbank /repo/package.json ./
COPY --from=build --chown=redbank:redbank /repo/node_modules ./node_modules
COPY --from=build --chown=redbank:redbank /repo/packages/shared-core/package.json ./packages/shared-core/
COPY --from=build --chown=redbank:redbank /repo/packages/shared-core/dist ./packages/shared-core/dist
COPY --from=build --chown=redbank:redbank /repo/packages/security-lib/package.json ./packages/security-lib/
COPY --from=build --chown=redbank:redbank /repo/packages/security-lib/dist ./packages/security-lib/dist
COPY --from=build --chown=redbank:redbank /repo/apps/${APP}/package.json ./apps/${APP}/
COPY --from=build --chown=redbank:redbank /repo/apps/${APP}/dist ./apps/${APP}/dist
USER redbank
# gateway 8080, agent activity servers 8081, orchestrator API 8082, console 8083
EXPOSE 8080 8081 8082 8083
# Every app serves /healthz in serve mode: the gateway on GATEWAY_PORT, the orchestrator on
# ORCHESTRATOR_PORT, the console on CONSOLE_PORT, the agents on AGENT_PORT.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "const p=process.env.APP==='agent-gateway'?(process.env.GATEWAY_PORT||8080):process.env.APP==='temporal-orchestrator'?(process.env.ORCHESTRATOR_PORT||8082):process.env.APP==='console-ui'?(process.env.CONSOLE_PORT||8083):(process.env.AGENT_PORT||8081);fetch('http://127.0.0.1:'+p+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["sh", "-c", "node apps/${APP}/dist/main.js"]
