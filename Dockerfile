# cardscan recognition sidecar (headless). Scrybox/Bindarr proxies to it;
# nothing here opens a camera — the browser owns capture.
FROM python:3.12-slim
ENV PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends libgl1 libglib2.0-0 wget \
  && rm -rf /var/lib/apt/lists/*
COPY requirements.txt .
RUN pip install -r requirements.txt opencv-python-headless
COPY *.py index.html docker-entrypoint.sh ./
RUN chmod +x docker-entrypoint.sh
# data/ (Scryfall bulk + indexes, ~200 MB) and history/ live on volumes.
VOLUME ["/app/data", "/app/history"]
EXPOSE 8321
HEALTHCHECK --interval=30s --timeout=3s --start-period=300s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8321/api/health || exit 1
ENTRYPOINT ["./docker-entrypoint.sh"]
