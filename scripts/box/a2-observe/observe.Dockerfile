# Observation image for plan step a2 (docs/plan/mvp-loop-skeleton.md), built by
# scripts/box/observe-a2.sh. It is the Organization's box image plus the candidate packages that
# DR-0010 asks about, so the observation sees what a box with them could run. It is not the box
# image: docker/box.Dockerfile is unchanged until the owner decides DR-0010.
ARG BOX_IMAGE=localhost/aiorg-box:dev
FROM ${BOX_IMAGE}

# podman, uidmap, fuse-overlayfs, slirp4netns: rootless Podman (running the dev image in the box).
# jq, shellcheck, pnpm: the dev image's tools (running the gates as a box process).
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    podman uidmap fuse-overlayfs slirp4netns jq shellcheck \
  && rm -rf /var/lib/apt/lists/*
RUN npm install -g pnpm@12.29.0 && npm cache clean --force

# A non-root user standing in for an agent user. Its UID is outside the agent user pool of
# config/box-fake-agents.example.json (61000-61007). Rootless Podman needs the subordinate ranges.
RUN useradd --uid 61100 --create-home --shell /bin/sh observer \
  && echo 'observer:200000:65536' >>/etc/subuid \
  && echo 'observer:200000:65536' >>/etc/subgid
