# syntax=docker/dockerfile:1

# ---- Build: compile the server and the web UI ---------------------------------
FROM node:22-bookworm AS build
WORKDIR /src
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci
COPY server server
COPY web web
RUN npm run build && npm prune --omit=dev

# ---- Runtime: the app plus the toolbelt the agents work with -----------------
FROM node:22-bookworm-slim AS runtime

ARG CLAUDE_CODE_VERSION=latest
# The other coding agents a "Run agent" block can use (see docs/AGENTS.md).
# Set a version to pin one, or the matching INSTALL_* to false for a smaller image.
ARG CODEX_VERSION=latest
ARG OPENCODE_VERSION=latest
ARG INSTALL_CODEX=true
ARG INSTALL_OPENCODE=true
ARG INSTALL_GROK=true
# Empty installs the latest mise release. Set a tag such as v2025.1.0 to pin it.
ARG MISE_VERSION=
# System libraries Chromium needs, so Playwright tests can run. Set to false for a smaller image.
ARG INSTALL_BROWSER_DEPS=true

# Toolbelt: version control, GitHub CLI, compilers for native modules, common CLI helpers.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl wget gnupg git git-lfs openssh-client \
      build-essential python3 python3-pip python3-venv pkg-config \
      jq ripgrep fd-find unzip zip xz-utils less procps tini util-linux \
 && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /usr/share/keyrings/githubcli-archive-keyring.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
 && apt-get update && apt-get install -y --no-install-recommends gh \
 && if [ "$INSTALL_BROWSER_DEPS" = "true" ]; then npx --yes playwright@latest install-deps chromium; fi \
 && rm -rf /var/lib/apt/lists/* /root/.npm

# mise installs the language runtimes a formula asks for (into the agent's home volume).
RUN curl -fsSL https://mise.run | MISE_VERSION=${MISE_VERSION} MISE_INSTALL_PATH=/usr/local/bin/mise sh
# Keeps those runtimes first on PATH in login shells, which would otherwise reset it.
COPY docker/profile.d/autoworker-path.sh /etc/profile.d/autoworker-path.sh

# The coding agent CLIs, plus yarn and pnpm through corepack.
RUN npm install --global @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION} \
 && if [ "$INSTALL_CODEX" = "true" ]; then npm install --global @openai/codex@${CODEX_VERSION}; fi \
 && if [ "$INSTALL_OPENCODE" = "true" ]; then npm install --global opencode-ai@${OPENCODE_VERSION}; fi \
 && corepack enable \
 && rm -rf /root/.npm
# Grok Build ships from xAI's installer, which puts a launcher and its versions
# in the installing user's home. It installs into /opt/grok, readable by the
# agent user, and the launcher is linked onto the system PATH.
RUN if [ "$INSTALL_GROK" = "true" ]; then \
      curl -fsSL https://x.ai/cli/install.sh | HOME=/opt/grok bash; \
      launcher="$(find /opt/grok \( -type f -o -type l \) -name grok | head -n 1)"; \
      if [ -z "$launcher" ]; then echo "grok not found after install:"; find /opt/grok -maxdepth 4; exit 1; fi; \
      chmod -R a+rX /opt/grok \
      && ln -sf "$launcher" /usr/local/bin/grok \
      && { grok --version || { echo "grok --version failed. Installed files:"; find /opt/grok -maxdepth 5 -exec ls -ld {} +; exit 1; }; }; \
    fi

# The unprivileged user the agents, workflow commands and the web shell run as.
RUN groupadd --gid 10001 agent \
 && useradd --uid 10001 --gid agent --create-home --home-dir /home/agent --shell /bin/bash agent \
 && install -d -o root -g root -m 0700 /data \
 && install -d -o agent -g agent -m 0755 /workspaces \
 && install -d -o agent -g agent -m 0755 /outputs \
 && install -d -o root -g root -m 0755 /formulas

WORKDIR /app
COPY --from=build /src/package.json ./
COPY --from=build /src/node_modules node_modules
COPY --from=build /src/server/package.json server/
COPY --from=build /src/server/dist server/dist
COPY --from=build /src/web/dist web/dist

ENV NODE_ENV=production \
    AUTOWORKER_DATA_DIR=/data \
    AUTOWORKER_WORKSPACES_DIR=/workspaces \
    AUTOWORKER_OUTPUTS_DIR=/outputs \
    AUTOWORKER_AGENT_HOME=/home/agent \
    AUTOWORKER_AGENT_UID=10001 \
    AUTOWORKER_AGENT_GID=10001 \
    AUTOWORKER_FORMULAS_DIR=/formulas

VOLUME ["/data", "/workspaces", "/outputs", "/home/agent"]
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:8080/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"

# The server starts as root with almost no capabilities (see compose.yaml and
# docs/SECURITY.md). It needs to be root only to start processes as `agent`.
ENTRYPOINT ["tini", "--"]
CMD ["node", "--disable-warning=ExperimentalWarning", "/app/server/dist/main.js"]
