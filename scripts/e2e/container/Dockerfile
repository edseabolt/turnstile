# Sandboxed e2e image: Node, git, and both harness CLIs at pinned versions.
# The image copies nothing from the repository; the harness mounts the branch
# under test, the scratch HOME, and the fake project at run time.
# Pin the node minor, not the 22 line: the CC hook entry
# (`claude-code/bin/turnstile-hook.ts`) needs Node >= 22.18 for type
# stripping, and a floating minor could silently drop below it.
FROM node:22.23-bookworm-slim

ARG CLAUDE_VERSION
ARG OPENCODE_VERSION

RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/*

# Both CLIs come from the npm registry: one mechanism, exact-version
# resolvable, cacheable per version pair. OpenCode v2 publishes as
# @opencode/cli (the opencode-ai package is the v1 line).
RUN npm install -g --no-audit --no-fund \
  @anthropic-ai/claude-code@${CLAUDE_VERSION} \
  @opencode/cli@${OPENCODE_VERSION}

# The base image ships a non-root `node` user (uid 1000); reuse it.
WORKDIR /work
USER node