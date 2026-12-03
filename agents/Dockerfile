# Agentlytics agent container (docs/phase-4.md.md Part A §5): a small Node
# scheduler + headless Claude Code. Agent and skill definitions are mounted
# read-only from the repo's .claude/; secrets come from .env at runtime.
FROM node:22-slim

ARG CLAUDE_CODE_VERSION=latest
RUN npm install -g @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION} \
 && npm cache clean --force

ENV DISABLE_AUTOUPDATER=1 \
    APP_DIR=/app \
    WORK_DIR=/work \
    SECRET_DIR=/run/agentlytics

WORKDIR /app
COPY --chown=node:node scheduler.mjs ./
COPY --chown=node:node lib ./lib

# Runs as the image's unprivileged "node" user.
USER node
CMD ["node", "scheduler.mjs"]
