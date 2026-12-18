# Ombrelle indexer. Build from the repo root:
#   docker build -f containers/indexer.Containerfile -t ombrelle-indexer .
# Secrets are runtime env vars (Aiven kind "secret"), never baked in.
FROM node:25-alpine
WORKDIR /app
ENV NODE_ENV=production NODE_NO_WARNINGS=1 HOST=0.0.0.0 PORT=8080 STELLAR_NETWORK=testnet
COPY package.json package-lock.json ./
COPY shared/package.json shared/
COPY scripts/package.json scripts/
COPY keeper/package.json keeper/
COPY indexer/package.json indexer/
COPY agent/package.json agent/
COPY gateway/package.json gateway/
RUN npm ci --omit=dev && npm cache clean --force
COPY deployments deployments
COPY shared/src shared/src
COPY indexer/src indexer/src
ENV INDEXER_STORE=postgres
RUN chmod -R a+rX /app && mkdir -p indexer/data indexer/logs && chown -R node:node indexer
USER node
WORKDIR /app/indexer
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "src/main.ts"]
