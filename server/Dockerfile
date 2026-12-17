FROM python:3.12-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg curl unzip ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# JS-рантайм: нужен yt-dlp для YouTube
RUN curl -fsSL https://deno.land/install.sh | DENO_INSTALL=/usr/local sh

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY main.py .

ENV PORT=8000
# при каждом запуске обновляем yt-dlp: сайты часто меняются, старые версии ломаются
CMD ["sh", "-c", "pip install -q -U 'yt-dlp[default]' || true; uvicorn main:app --host 0.0.0.0 --port ${PORT}"]
