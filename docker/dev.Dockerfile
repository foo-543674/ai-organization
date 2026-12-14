# Development image for ai-organization.
# Every language command (pnpm, node, tsc, eslint, vitest, ...) runs inside this image via ./dev.
# The host only needs git and docker or podman.
#
# The image tag is derived from the content hash of this file (see ./dev), so editing this file
# produces a new tag and CI publishes it (.github/workflows/dev-image.yml).
FROM node:24.24.0-bookworm-slim

# git: gate tests create throwaway repositories.
# jq: the remote acceptance verifier and its tests parse GitHub API JSON.
# shellcheck: lints the POSIX shell scripts (./dev, git hooks, review ledger).
RUN apt-get update \
  && apt-get install -y --no-install-recommends git jq shellcheck ca-certificates \
  && rm -rf /var/lib/apt/lists/*

# pnpm is installed into the image (not via corepack) so that no download happens at run time
# and any UID can execute it.
RUN npm install -g pnpm@12.29.0 \
  && npm cache clean --force

# Files under /usr/local stay root-owned but world-readable; the container runs as the caller's
# UID (docker) or as the namespace root that maps to the caller (rootless podman).
ENV AIORG_IN_DEV_IMAGE=1 \
    HOME=/tmp/home

WORKDIR /work
