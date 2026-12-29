# Node 24 (24.5 or newer) is built with OpenSSL 3.5, so the monitor's own outgoing TLS connections
# (RPC nodes, explorers, push services, webhooks) offer the hybrid post-quantum key exchange
# X25519MLKEM768 by default wherever the other side supports it. Keep the base image on 24 or newer.
FROM node:24-alpine

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
COPY public ./public
COPY agent ./agent

RUN mkdir -p /data && chown node:node /data
ENV NODE_ENV=production DATA_DIR=/data PORT=8787 HOST=0.0.0.0
VOLUME /data
USER node
EXPOSE 8787
HEALTHCHECK --interval=60s --timeout=5s --start-period=30s CMD wget -qO- http://127.0.0.1:8787/healthz >/dev/null || exit 1
CMD ["node", "src/server.js"]
