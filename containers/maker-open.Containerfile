# Self-registered maker (ours): examples/maker-min, joined with join_as_maker like any stranger would.
#   docker build -f containers/maker-open.Containerfile -t ombrelle-maker-open .
# MAKER_SECRET is a runtime env var (Aiven kind "secret"), never baked in. PUBLIC_URL is the app's own https URL:
# on start the script re-joins with it if the URL stored on-chain differs, then serves POST /rfq.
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
COPY examples/maker-min/maker.ts examples/maker-min/maker.ts
RUN chmod -R a+rX /app
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=120s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "examples/maker-min/maker.ts"]
