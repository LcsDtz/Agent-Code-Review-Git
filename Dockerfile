# Image du job de review : scripts + agent figés dans l'image, donc jamais pris dans la branche de la MR.
#   docker build --build-arg CLAUDE_CODE_VERSION=<version> -t registry.example.com/group/code-review-agent:1.0.0 .
FROM node:20-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# Le dépôt est cloné par le runner (propriétaire différent de l'utilisateur « node ») : sans cela, git
# refuse de le lire (« dubious ownership »). Le job n'écrit jamais dans le dépôt.
RUN git config --system --add safe.directory '*'

# Épingler une version précise en production (reproductibilité).
ARG CLAUDE_CODE_VERSION=latest
RUN npm install -g @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION} && npm cache clean --force

WORKDIR /opt/code-review-agent
COPY scripts ./scripts
COPY .claude ./.claude
COPY package.json ./

USER node
