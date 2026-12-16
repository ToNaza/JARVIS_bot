"""Сервер загрузок: yt-dlp + отправка файлов через Telegram Bot API.

Вызывается (1) из мини-приложения (проверка initData), (2) из вебхука на Vercel (общий секрет).
"""
import hashlib
import hmac
import html
import ipaddress
import json
import os
import re
import shutil
import socket
import tempfile
import threading
import time
import uuid
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Literal, Optional
from urllib.parse import parse_qsl, quote, urlparse

import httpx
import yt_dlp
from fastapi import FastAPI, File, Header, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel

# ---------------------------------------------------------------- настройки
BOT_TOKEN = os.environ["BOT_TOKEN"]
BACKEND_SECRET = os.environ.get("BACKEND_SECRET", "")
PUBLIC_URL = (os.environ.get("PUBLIC_URL") or os.environ.get("RENDER_EXTERNAL_URL") or "").rstrip("/")
ORIGINS = [o.strip().rstrip("/") for o in os.environ.get("ALLOWED_ORIGINS", "*").split(",") if o.strip()]
ALLOWED_USERS = {int(x) for x in os.environ.get("ALLOWED_USER_IDS", "").split(",") if x.strip().isdigit()}
MAX_MIN = int(os.environ.get("MAX_DURATION_MIN", "90"))
TG_API = os.environ.get("TG_API_BASE", "https://api.telegram.org").rstrip("/")
LIMIT_MB = float(os.environ.get("TG_FILE_LIMIT_MB", "49"))
LIMIT = int(LIMIT_MB * 1024 * 1024)
COOKIES = os.environ.get("COOKIES_FILE", "")
GEO_BYPASS = os.environ.get("GEO_BYPASS_COUNTRY", "").strip().upper()  # например UA; не всегда помогает
ALLOW_ANY = os.environ.get("ALLOW_ANY_DOMAIN", "0") == "1"
FILES_DIR = Path(os.environ.get("FILES_DIR", "/tmp/tg-files"))
LINK_TTL = 60 * 60
QUALITIES = {"360", "480", "720", "1080", "best"}

DIRECT_DOMAINS = {
    "youtube.com", "youtu.be", "twitter.com", "x.com", "t.co", "tiktok.com", "instagram.com",
    "facebook.com", "fb.watch", "reddit.com", "redd.it", "vimeo.com", "soundcloud.com", "bandcamp.com",
    "twitch.tv", "dailymotion.com", "vk.com", "vkvideo.ru", "ok.ru", "pinterest.com", "pin.it",
    "music.yandex.ru", "music.yandex.com", "music.yandex.ua", "music.yandex.by",
}
# Эти сервисы защищены DRM — качаем не их файл, а похожий трек с YouTube
SEARCH_DOMAINS = {"spotify.com", "deezer.com", "music.apple.com", "tidal.com"}


class UserError(Exception):
    """Ошибка, текст которой можно показать пользователю."""


class TgError(Exception):
    pass


def safe(e) -> str:
    return str(e).replace(BOT_TOKEN, "***")


# ---------------------------------------------------------------- Telegram API
def tg(method: str, data: dict | None = None, files: dict | None = None):
    try:
        r = httpx.post(f"{TG_API}/bot{BOT_TOKEN}/{method}", data=data, files=files, timeout=900)
        j = r.json()
    except Exception as e:  # noqa: BLE001
        raise TgError(safe(e)) from None
    if not j.get("ok"):
        raise TgError(j.get("description", "unknown error"))
    return j["result"]


def check_init_data(init_data: str, max_age: int = 86400) -> dict:
    """Проверка подписи Telegram Web App initData -> dict пользователя."""
    if not init_data:
        raise HTTPException(401, "Откройте приложение через Telegram.")
    pairs = dict(parse_qsl(init_data, keep_blank_values=True))
    recv = pairs.pop("hash", "")
    check = "\n".join(f"{k}={v}" for k, v in sorted(pairs.items()))
    secret = hmac.new(b"WebAppData", BOT_TOKEN.encode(), hashlib.sha256).digest()
    calc = hmac.new(secret, check.encode(), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(calc, recv):
        raise HTTPException(401, "Подпись Telegram не прошла (проверьте, что BOT_TOKEN тот же, что у бота).")
    if time.time() - int(pairs.get("auth_date", "0")) > max_age:
        raise HTTPException(401, "Сессия устарела — закройте и откройте приложение заново.")
    try:
        return json.loads(pairs["user"])
    except Exception:  # noqa: BLE001
        raise HTTPException(401, "Нет данных пользователя.") from None


def host_match(host: str, domains) -> bool:
    return any(host == d or host.endswith("." + d) for d in domains)


def validate_url(url: str) -> str:
    url = url.strip()
    p = urlparse(url)
    if p.scheme not in ("http", "https") or not p.hostname:
        raise UserError("Нужна ссылка вида https://…")
    host = p.hostname.lower()
    if not ALLOW_ANY and not (host_match(host, DIRECT_DOMAINS) or host_match(host, SEARCH_DOMAINS)):
        raise UserError("Этот сайт пока не в списке поддерживаемых.")
    try:
        infos = socket.getaddrinfo(host, None)
    except OSError:
        raise UserError("Не удалось найти сайт по этой ссылке.") from None
    for i in infos:  # защита от обращения во внутреннюю сеть
        if not ipaddress.ip_address(i[4][0].split("%")[0]).is_global:
            raise UserError("Эта ссылка не разрешена.")
    return url


def search_query_from_page(url: str) -> str:
    try:
        r = httpx.get(url, headers={"User-Agent": "Mozilla/5.0 (compatible; Googlebot/2.1)"}, timeout=15, follow_redirects=True)
        m = re.search(r"<title[^>]*>(.*?)</title>", r.text, re.S | re.I)
    except Exception:  # noqa: BLE001
        m = None
    if not m:
        raise UserError("Не получилось определить трек по ссылке.")
    t = html.unescape(re.sub(r"\s+", " ", m.group(1))).strip()
    t = re.sub(r"\s*[|·–-]\s*(Spotify|Deezer|Apple Music|TIDAL).*$", "", t, flags=re.I)
    t = re.sub(r"\s*-?\s*(song|single|album|EP) (and lyrics )?by\s+", " ", t, flags=re.I)
    return t[:150]


# ---------------------------------------------------------------- скачивание
def video_format(q: str) -> str:
    h = f"[height<={q}]" if q != "best" else ""
    return f"bv*{h}[vcodec^=avc1]+ba[ext=m4a]/b{h}[ext=mp4]/bv*{h}+ba/b{h}/b"


def download(url: str, kind: str, quality: str, audio_fmt: str, workdir: Path, job: dict):
    def hook(d):
        if d["status"] == "downloading":
            total = d.get("total_bytes") or d.get("total_bytes_estimate")
            if total:
                job["progress"] = min(99, int(d["downloaded_bytes"] / total * 100))

    opts = {
        "outtmpl": str(workdir / "%(title).80B [%(id)s].%(ext)s"),
        "noplaylist": True,
        "quiet": True,
        "no_warnings": True,
        "socket_timeout": 20,
        "retries": 3,
        "progress_hooks": [hook],
        "match_filter": yt_dlp.utils.match_filter_func(f"!is_live & duration <=? {MAX_MIN * 60}"),
    }
    # yt-dlp дописывает cookies обратно в файл, а секретные файлы Render только для чтения -> работаем с копией
    # (копия лежит вне workdir, чтобы случайно не уйти в чат как «скачанный файл»)
    cookie_copy = None
    if COOKIES and Path(COOKIES).exists():
        cookie_copy = Path(tempfile.gettempdir()) / f"ck_{uuid.uuid4().hex}.txt"
        shutil.copyfile(COOKIES, cookie_copy)
        opts["cookiefile"] = str(cookie_copy)
    if GEO_BYPASS:
        opts["geo_bypass_country"] = GEO_BYPASS
    if kind == "video":
        opts["format"] = video_format(quality)
        opts["merge_output_format"] = "mp4"
    else:
        opts["format"] = "bestaudio/best"
        opts["postprocessors"] = [
            {"key": "FFmpegExtractAudio", "preferredcodec": audio_fmt, "preferredquality": "192"},
            {"key": "FFmpegMetadata", "add_metadata": True},
        ]
    try:
        with yt_dlp.YoutubeDL(opts) as y:
            info = y.extract_info(url, download=True)
    finally:
        if cookie_copy:
            cookie_copy.unlink(missing_ok=True)
    if info and info.get("entries"):
        info = next((e for e in info["entries"] if e), None)
    if not info:
        raise UserError("Не удалось получить видео по этой ссылке.")
    path = None
    rd = info.get("requested_downloads") or []
    if rd and rd[0].get("filepath"):
        path = Path(rd[0]["filepath"])
    if not path or not path.exists():
        files = [f for f in workdir.iterdir() if f.is_file()]
        if not files:
            raise UserError("Файл не скачался (возможно, слишком длинное видео).")
        path = max(files, key=lambda f: f.stat().st_size)
    return path, info


def user_message(e: Exception) -> str:
    if isinstance(e, UserError):
        return str(e)
    msg = re.sub(r"\x1b\[[0-9;]*m", "", safe(e))
    low = msg.lower()
    if "sign in to confirm" in low or "not a bot" in low:
        return "YouTube заблокировал запрос с IP сервера. Нужны cookies или другой IP (см. README, раздел «YouTube»)."
    if "private video" in low or "login required" in low or "log in" in low:
        return "Видео приватное или требует входа в аккаунт."
    if "unsupported url" in low:
        return "Эта ссылка не поддерживается."
    if "tiktok" in low and ("not available" in low or "status code" in low):
        return ("TikTok не отдал это видео: оно удалено, приватное или недоступно из региона/с IP сервера. "
                "Проверьте, открывается ли ссылка у вас в браузере, и попробуйте другое видео.")
    if "does not pass filter" in low or "live" in low and "is_live" in low:
        return f"Видео слишком длинное (лимит {MAX_MIN} мин) или это прямой эфир."
    if "forbidden: bot can't initiate" in low or "chat not found" in low:
        return "Сначала откройте бота в личке и нажмите Start, потом повторите."
    if "request entity too large" in low:
        return "Файл слишком большой для Telegram."
    return "Не удалось скачать: " + msg.replace("ERROR:", "").strip()[:180]


# ---------------------------------------------------------------- отправка
def send_media(chat_id: int, kind: str, fh, filename: str, caption: str = "", meta: dict | None = None, reply_to: int | None = None):
    """Шлёт файл как video/audio, при отказе — как документ. -> (file_id, message_id, type)"""
    meta = meta or {}
    base = {"chat_id": chat_id}
    if caption:
        base["caption"] = caption[:1000]
    if reply_to:
        base["reply_to_message_id"] = reply_to
        base["allow_sending_without_reply"] = "true"
    last = None
    for k in ([kind] if kind == "document" else [kind, "document"]):
        fh.seek(0)
        data = dict(base)
        if k == "video":
            data["supports_streaming"] = "true"
            data.update({x: str(meta[x]) for x in ("duration", "width", "height") if meta.get(x)})
        if k == "audio":
            data.update({x: str(meta[x]) for x in ("duration", "title", "performer") if meta.get(x)})
        try:
            res = tg({"video": "sendVideo", "audio": "sendAudio", "document": "sendDocument"}[k], data, {k: (filename, fh)})
        except TgError as e:
            last = e
            if any(s in str(e).lower() for s in ("can't initiate", "blocked", "chat not found", "too large")):
                raise
            continue
        for key in ("video", "audio", "document", "animation"):
            if key in res:
                return res[key]["file_id"], res["message_id"], key
    raise last or TgError("send failed")


def report(req: dict, placeholder: Optional[int], text: str):
    """Показать текст пользователю там, откуда пришёл запрос."""
    try:
        if req.get("inline_message_id"):
            tg("editMessageText", {"inline_message_id": req["inline_message_id"], "text": text,
                                   "link_preview_options": json.dumps({"is_disabled": True})})
        elif placeholder:
            tg("editMessageText", {"chat_id": req["chat_id"], "message_id": placeholder, "text": text,
                                   "link_preview_options": json.dumps({"is_disabled": True})})
        elif req.get("chat_id"):
            data = {"chat_id": req["chat_id"], "text": text, "link_preview_options": json.dumps({"is_disabled": True})}
            if req.get("reply_to"):
                data.update(reply_to_message_id=req["reply_to"], allow_sending_without_reply="true")
            tg("sendMessage", data)
    except Exception:  # noqa: BLE001
        pass


def publish(path: Path) -> str:
    if not PUBLIC_URL:
        raise UserError(f"Файл больше {LIMIT_MB:g} МБ, а PUBLIC_URL на сервере не задан — выдать ссылку нельзя.")
    token = uuid.uuid4().hex
    d = FILES_DIR / token
    d.mkdir(parents=True)
    dest = d / re.sub(r"[^\w.\- ()\[\]]+", "_", path.name)
    shutil.move(str(path), dest)
    return f"{PUBLIC_URL}/f/{token}/{quote(dest.name)}"


# ---------------------------------------------------------------- задачи
JOBS: dict[str, dict] = {}
ACTIVE: dict[int, int] = defaultdict(int)
LOCK = threading.Lock()
EXEC = ThreadPoolExecutor(max_workers=int(os.environ.get("MAX_JOBS", "2")))


def run_job(jid: str, req: dict):
    job = JOBS[jid]
    workdir = Path(tempfile.mkdtemp(prefix="dl_"))
    placeholder = None
    try:
        if req.get("source") == "bot" and req.get("chat_id") and not req.get("inline_message_id"):
            data = {"chat_id": req["chat_id"], "text": "⏳ Скачиваю…"}
            if req.get("reply_to"):
                data.update(reply_to_message_id=req["reply_to"], allow_sending_without_reply="true")
            try:
                placeholder = tg("sendMessage", data)["message_id"]
            except TgError:
                placeholder = None

        job["status"] = "downloading"
        url = validate_url(req["url"])
        if host_match((urlparse(url).hostname or "").lower(), SEARCH_DOMAINS):
            url = "ytsearch1:" + search_query_from_page(url)
        path, info = download(url, req["kind"], req["quality"], req["audio_format"], workdir, job)

        job["status"] = "sending"
        size = path.stat().st_size
        title = (info.get("title") or path.stem)[:200]
        if size <= LIMIT:
            meta = {"duration": info.get("duration"), "width": info.get("width"), "height": info.get("height"),
                    "title": info.get("track") or info.get("title"), "performer": info.get("artist") or info.get("uploader")}
            if isinstance(meta["duration"], float):
                meta["duration"] = int(meta["duration"])
            kind = "audio" if req["kind"] == "audio" else "video"
            if req.get("inline_message_id"):
                # файл -> в личку пользователя, берём file_id и подменяем медиа в inline-сообщении
                with open(path, "rb") as fh:
                    file_id, msg_id, typ = send_media(req["user_id"], kind, fh, path.name, title, meta)
                tg("editMessageMedia", {"inline_message_id": req["inline_message_id"],
                                        "media": json.dumps({"type": typ, "media": file_id, "caption": title})})
                try:
                    tg("deleteMessage", {"chat_id": req["user_id"], "message_id": msg_id})
                except TgError:
                    pass
            else:
                with open(path, "rb") as fh:
                    send_media(req["chat_id"], kind, fh, path.name, title, meta, req.get("reply_to"))
        else:
            link = publish(path)
            job["link"] = link
            report(req, placeholder, f"📦 Файл больше {LIMIT_MB:g} МБ — Telegram его не примет.\nСсылка на скачивание (1 час):\n{link}")
            placeholder = None  # уже заменили текстом
        job["status"] = "done"
        job["progress"] = 100
    except Exception as e:  # noqa: BLE001
        job["status"] = "error"
        job["error"] = user_message(e)
        print("job error:", safe(e)[:300])
        report(req, placeholder, "❌ " + job["error"])
        placeholder = None
    finally:
        if placeholder:
            try:
                tg("deleteMessage", {"chat_id": req["chat_id"], "message_id": placeholder})
            except TgError:
                pass
        shutil.rmtree(workdir, ignore_errors=True)
        with LOCK:
            ACTIVE[req["user_id"]] = max(0, ACTIVE[req["user_id"]] - 1)


def start_job(req: dict) -> str:
    uid = req["user_id"]
    with LOCK:
        if ACTIVE[uid] >= 2:
            raise HTTPException(429, "Уже идёт 2 загрузки — подождите, пока закончатся.")
        ACTIVE[uid] += 1
    jid = uuid.uuid4().hex
    JOBS[jid] = {"user_id": uid, "status": "queued", "progress": 0, "created": time.time()}
    EXEC.submit(run_job, jid, req)
    return jid


def janitor():
    while True:
        time.sleep(600)
        now = time.time()
        for d in FILES_DIR.glob("*"):
            try:
                if now - d.stat().st_mtime > LINK_TTL:
                    shutil.rmtree(d, ignore_errors=True)
            except OSError:
                pass
        for k in [k for k, v in JOBS.items() if now - v["created"] > 3600]:
            JOBS.pop(k, None)


# ---------------------------------------------------------------- API
@asynccontextmanager
async def lifespan(_: FastAPI):
    FILES_DIR.mkdir(parents=True, exist_ok=True)
    threading.Thread(target=janitor, daemon=True).start()
    yield


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None)
app.add_middleware(CORSMiddleware, allow_origins=ORIGINS, allow_methods=["*"], allow_headers=["*"])


@app.exception_handler(UserError)
async def user_error_handler(_, exc: UserError):
    return JSONResponse({"detail": str(exc)}, status_code=400)


class DlReq(BaseModel):
    url: str
    kind: Literal["video", "audio"] = "video"
    quality: str = "720"
    audio_format: Literal["mp3", "m4a"] = "mp3"


class BotJob(BaseModel):
    url: str
    kind: Literal["video", "audio"] = "video"
    user_id: int
    chat_id: Optional[int] = None
    reply_to: Optional[int] = None
    inline_message_id: Optional[str] = None


def require_user(init_data: str) -> int:
    uid = int(check_init_data(init_data)["id"])
    if ALLOWED_USERS and uid not in ALLOWED_USERS:
        raise HTTPException(403, "У вас нет доступа к этой функции.")
    return uid


@app.get("/")
def health():
    return {"ok": True}


@app.post("/api/download")
def api_download(r: DlReq, x_telegram_init_data: str = Header("")):
    uid = require_user(x_telegram_init_data)
    validate_url(r.url)
    req = {"url": r.url.strip(), "kind": r.kind, "quality": r.quality if r.quality in QUALITIES else "720",
           "audio_format": r.audio_format, "user_id": uid, "chat_id": uid, "source": "webapp"}
    return {"job_id": start_job(req)}


@app.get("/api/job/{jid}")
def api_job(jid: str, x_telegram_init_data: str = Header("")):
    uid = require_user(x_telegram_init_data)
    job = JOBS.get(jid)
    if not job or job["user_id"] != uid:
        raise HTTPException(404, "Задача не найдена.")
    return {k: job.get(k) for k in ("status", "progress", "error", "link")}


@app.post("/api/upload")
def api_upload(file: UploadFile = File(...), x_telegram_init_data: str = Header("")):
    """Результат конвертации из браузера -> в чат с ботом."""
    uid = require_user(x_telegram_init_data)
    fh = file.file
    fh.seek(0, os.SEEK_END)
    size = fh.tell()
    fh.seek(0)
    if size > LIMIT:
        raise HTTPException(413, f"Файл больше {LIMIT_MB:g} МБ — сохраните его на устройство.")
    ctype = file.content_type or ""
    kind = "audio" if ctype.startswith("audio/") else "video" if ctype.startswith("video/") else "document"
    try:
        send_media(uid, kind, fh, file.filename or "file", "")
    except TgError as e:
        raise HTTPException(502, user_message(e)) from None
    return {"ok": True}


@app.post("/api/stash")
def api_stash(file: UploadFile = File(...), x_telegram_init_data: str = Header("")):
    """Результат конвертации -> временная ссылка на 1 час (для кнопки «Сохранить» в Telegram)."""
    require_user(x_telegram_init_data)
    if not PUBLIC_URL:
        raise HTTPException(400, "На сервере не задан PUBLIC_URL.")
    token = uuid.uuid4().hex
    d = FILES_DIR / token
    d.mkdir(parents=True)
    name = re.sub(r"[^\w.\- ()\[\]]+", "_", file.filename or "file").strip(". ") or "file"
    dest = d / name
    with open(dest, "wb") as out:
        shutil.copyfileobj(file.file, out)
    if dest.stat().st_size > 200 * 1024 * 1024:
        shutil.rmtree(d, ignore_errors=True)
        raise HTTPException(413, "Файл больше 200 МБ.")
    return {"url": f"{PUBLIC_URL}/f/{token}/{quote(dest.name)}"}


@app.post("/bot/job", status_code=202)
def bot_job(j: BotJob, x_backend_secret: str = Header("")):
    """Вызывается вебхуком на Vercel (команды /dl, /mp3, inline)."""
    if not BACKEND_SECRET or not hmac.compare_digest(x_backend_secret, BACKEND_SECRET):
        raise HTTPException(401, "bad secret")
    req = j.model_dump()
    req.update(quality="720", audio_format="mp3", source="bot")
    if ALLOWED_USERS and j.user_id not in ALLOWED_USERS:
        report(req, None, "⛔ У вас нет доступа к загрузкам.")
        return {"ok": False}
    try:
        start_job(req)
    except HTTPException as e:
        report(req, None, "⏳ " + str(e.detail))
    return {"ok": True}


@app.get("/f/{token}/{name}")
def get_file(token: str, name: str):
    if not re.fullmatch(r"[0-9a-f]{32}", token):
        raise HTTPException(404)
    d = FILES_DIR / token
    files = list(d.glob("*")) if d.is_dir() else []
    if not files:
        raise HTTPException(404, "Ссылка устарела.")
    return FileResponse(files[0], filename=files[0].name)
