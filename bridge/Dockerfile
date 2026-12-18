# Quick Print bridge. Must run on the same LAN as the printers.
#   docker build -t quickprint-bridge bridge/
#   docker run -d --name quickprint-bridge --restart unless-stopped --network host \
#     --env-file bridge/.env -v $PWD/bridge/printers.toml:/app/printers.toml:ro \
#     -v $PWD/catalog:/app/catalog:ro -v quickprint-data:/app/data quickprint-bridge
# --network host keeps LAN access to the printers simple (MQTT 8883, FTPS 990, camera 6000/322)
# and lets the bridge reach Bambuddy over Tailscale. The bridge listens on no port: never add -p.
FROM python:3.12-slim

RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY quickprint_bridge ./quickprint_bridge
COPY printers.example.toml .
RUN useradd --create-home --uid 1000 bridge && mkdir -p /app/data /app/catalog && chown -R bridge /app/data
USER bridge
ENV PYTHONUNBUFFERED=1 PRINTERS_FILE=/app/printers.toml CATALOG_DIR=/app/catalog DATA_DIR=/app/data
CMD ["python", "-m", "quickprint_bridge"]
