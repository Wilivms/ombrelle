# Hosted makers: visitors' rules and funds, our program (Python 3.12, uv). Build from the repo root:
#   docker build -f containers/maker-hosted.Containerfile -t ombrelle-maker-hosted .
# Secrets (HOSTED_MASTER_SECRET, INTERNAL_TOKEN) are runtime env vars, never baked in.
FROM ghcr.io/astral-sh/uv:python3.12-bookworm-slim
WORKDIR /app/quoter
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy UV_PYTHON_DOWNLOADS=never \
    PYTHONPATH=src PYTHONUNBUFFERED=1 HOST=0.0.0.0 PORT=8080
COPY quoter/pyproject.toml quoter/uv.lock ./
RUN uv sync --frozen --no-dev --no-install-project
COPY deployments /app/deployments
COPY docs/data/replay-prices.json /app/docs/data/replay-prices.json
COPY quoter/src src
RUN chmod -R a+rX /app && useradd -m maker && mkdir -p data logs && chown -R maker /app/quoter
USER maker
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=120s --retries=3 \
  CMD ["/app/quoter/.venv/bin/python", "-c", "import os,urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:%s/health' % os.environ.get('PORT','8080'), timeout=4).status == 200 else 1)"]
CMD ["/app/quoter/.venv/bin/python", "-m", "ombrelle_quoter.hosted"]
