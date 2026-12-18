FROM node:24.24.0-bookworm-slim AS build
# Use the same pnpm as development for both frozen installs.
RUN npm install -g pnpm@12.29.0 && npm cache clean --force
WORKDIR /build
COPY package.json pnpm-lock.yaml .npmrc ./
RUN pnpm install --frozen-lockfile
COPY tsconfig*.json vite.config.ts ./
COPY src/ src/
COPY web/ web/
RUN pnpm exec tsc -p tsconfig.build.json && pnpm exec vite build

# Keep the runtime dependency tree separate from compilers and test packages.
WORKDIR /production
COPY package.json pnpm-lock.yaml .npmrc ./
RUN pnpm install --prod --frozen-lockfile

FROM node:24.24.0-bookworm-slim AS box
# tini reaps orphaned agent descendants. git handles context repositories.
# ca-certificates provides HTTPS trust. The base image's perl-base reads SO_PEERCRED.
# NOTE: provisional. Rootless Podman and headless Chromium from the box requirements
# await the owner's decision in .contexts/decision-requests.md DR-0010.
RUN apt-get update \
  && apt-get install -y --no-install-recommends tini git ca-certificates \
  && rm -rf /var/lib/apt/lists/*
# Mount points for the App's key (a compose secret) and the business-term list. Some engines
# (OrbStack) share bind-mounted files so that their mode does not stop the agents' users, but
# the box's kernel still checks these root-only parent directories.
RUN mkdir -p -m 700 /run/secrets /etc/aiorg && chmod 700 /run/secrets /etc/aiorg
# Claude Code runs the configured roles under their assigned UIDs.
RUN npm install -g @anthropic-ai/claude-code@2.1.347 && npm cache clean --force

WORKDIR /app
COPY --from=build /build/dist/ dist/
COPY --from=build /production/node_modules/ node_modules/
COPY package.json ./
COPY bin/ bin/
COPY scripts/agents/fake-*.sh scripts/agents/
ENV HOST=0.0.0.0 \
    PORT=8787 \
    AIORG_DB_PATH=/box/data/aiorg.sqlite \
    AIORG_AGENT_SOCKET=/box/run/agent.sock \
    AIORG_ISOLATION_CHECK=always
WORKDIR /box
EXPOSE 8787
ENTRYPOINT ["tini", "--"]
CMD ["node", "/app/dist/server/main.js"]

FROM box AS box-test
# pnpm runs Vitest in a separate checkout on the runtime OS.
RUN npm install -g pnpm@12.29.0 && npm cache clean --force
WORKDIR /test
COPY package.json pnpm-lock.yaml .npmrc ./
RUN pnpm install --frozen-lockfile
COPY tsconfig*.json vite.config.ts vitest.config.ts ./
COPY src/ src/
COPY web/ web/
COPY tests/ tests/
COPY scripts/ scripts/
COPY bin/ bin/
COPY config/*.example.json config/
CMD ["sh", "scripts/box/integration.sh"]
