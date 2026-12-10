"""Photo storage for AeroGPS, on our own server.

Uploads (the original photo from the website or the app) are checked, turned upright, stripped of
all metadata and saved as two JPEGs: the photo (longest side PHOTO_SIZE px) and a thumbnail
(THUMB_SIZE px). The time and GPS position are read from the original first and returned, so
the client can place the photo on the trip. Files are served by the web server from
PHOTO_URL/<xx>/<id>.jpg and <id>_t.jpg; the id is random and can't be guessed.

Short videos go through the same upload (see videos.py): converted to a small MP4 (<id>.mp4)
with a poster frame saved like a photo (<id>.jpg, <id>_t.jpg).

An SQLite index records which user owns which photo (for deleting and for the per-user quota).
"""
from __future__ import annotations

import asyncio
import logging
import io
import os
import tempfile
import secrets
import shutil
import sqlite3
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

from fastapi import APIRouter, Depends, File, HTTPException, UploadFile
from PIL import Image, ImageOps
from pydantic import BaseModel, Field

import videos

try:                                   # iPhone photos (HEIC); optional
    from pillow_heif import register_heif_opener
    register_heif_opener()
    HEIF = True
except ImportError:
    HEIF = False

PHOTO_DIR = Path(os.environ.get("PHOTO_DIR", "/var/lib/aerogps/photos"))
PHOTO_DB = Path(os.environ.get("PHOTO_DB", str(PHOTO_DIR.parent / "photos.db")))
PHOTO_URL = os.environ.get("PHOTO_URL", "/photos").rstrip("/")
QUOTA = int(os.environ.get("PHOTO_QUOTA_MB", "2048")) * 1024 * 1024
MAX_UPLOAD = int(os.environ.get("PHOTO_MAX_UPLOAD_MB", "30")) * 1024 * 1024
MAX_VIDEO_UPLOAD = int(os.environ.get("VIDEO_MAX_UPLOAD_MB", "200")) * 1024 * 1024
MIN_FREE = int(os.environ.get("PHOTO_MIN_FREE_MB", "1024")) * 1024 * 1024
PHOTO_SIZE = int(os.environ.get("PHOTO_SIZE", "2048"))
THUMB_SIZE = int(os.environ.get("PHOTO_THUMB_SIZE", "400"))
Image.MAX_IMAGE_PIXELS = 80_000_000          # refuse decompression bombs
log = logging.getLogger("aerogps.photos")
FORMATS = {"JPEG", "PNG", "WEBP", "HEIF", "MPO", "TIFF"}


class Index:
    """photo id → owner, size. One small SQLite file."""

    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(str(path), check_same_thread=False, isolation_level=None)
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("CREATE TABLE IF NOT EXISTS photos (id TEXT PRIMARY KEY, uid TEXT NOT NULL, bytes INTEGER NOT NULL, created REAL NOT NULL)")
        self.db.execute("CREATE INDEX IF NOT EXISTS photos_uid ON photos(uid)")
        self.lock = threading.Lock()

    def usage(self, uid: str) -> tuple[int, int]:
        with self.lock:
            n, b = self.db.execute("SELECT COUNT(*), COALESCE(SUM(bytes), 0) FROM photos WHERE uid = ?", (uid,)).fetchone()
        return n, b

    def add(self, pid: str, uid: str, size: int):
        with self.lock:
            self.db.execute("INSERT INTO photos VALUES (?, ?, ?, ?)", (pid, uid, size, time.time()))

    def owned(self, uid: str, ids: list[str]) -> list[str]:
        if not ids:
            return []
        with self.lock:
            q = "SELECT id FROM photos WHERE uid = ? AND id IN (%s)" % ",".join("?" * len(ids))
            return [r[0] for r in self.db.execute(q, (uid, *ids))]

    def all_of(self, uid: str) -> list[str]:
        with self.lock:
            return [r[0] for r in self.db.execute("SELECT id FROM photos WHERE uid = ?", (uid,))]

    def remove(self, ids: list[str]):
        with self.lock:
            self.db.executemany("DELETE FROM photos WHERE id = ?", [(i,) for i in ids])


_index: Index | None = None


def index() -> Index:
    global _index
    if _index is None:
        _index = Index(PHOTO_DB)
    return _index


def paths(pid: str) -> tuple[Path, Path, Path]:
    d = PHOTO_DIR / pid[:2]
    return d / f"{pid}.jpg", d / f"{pid}_t.jpg", d / f"{pid}.mp4"


def urls(pid: str) -> dict:
    return {"url": f"{PHOTO_URL}/{pid[:2]}/{pid}.jpg", "thumb": f"{PHOTO_URL}/{pid[:2]}/{pid}_t.jpg"}


def video_url(pid: str) -> str:
    return f"{PHOTO_URL}/{pid[:2]}/{pid}.mp4"


def _looks_like_image(head: bytes) -> bool:
    """JPEG, PNG, WebP, TIFF, or HEIC/AVIF (an ISO media file whose brand is an image brand)."""
    if head[:3] == b"\xff\xd8\xff" or head[:8] == b"\x89PNG\r\n\x1a\n" or head[:2] in (b"II", b"MM"):
        return True
    if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return True
    if head[4:8] == b"ftyp":
        return head[8:12] in (b"heic", b"heix", b"heim", b"heis", b"hevc", b"hevx", b"mif1", b"msf1", b"avif", b"avis")
    return False


# ---------------------------------------------------------------- EXIF

def _ratio(v) -> float:
    try:
        return float(v)
    except (TypeError, ValueError, ZeroDivisionError):
        try:
            return v[0] / v[1]
        except Exception:                     # noqa: BLE001
            return float("nan")


def read_exif(img: Image.Image) -> dict:
    """Time taken and GPS position, as far as the photo has them."""
    out: dict = {}
    try:
        ex = img.getexif()
    except Exception:                         # noqa: BLE001
        return out
    sub = ex.get_ifd(0x8769) if ex else {}
    gps = ex.get_ifd(0x8825) if ex else {}
    when = sub.get(36867) or sub.get(36868) or ex.get(306)          # DateTimeOriginal / Digitized / DateTime
    if isinstance(when, str):
        try:
            local = datetime.strptime(when.strip()[:19], "%Y:%m:%d %H:%M:%S")
            out["takenLocal"] = local.strftime("%Y-%m-%dT%H:%M:%S")
            off = sub.get(36881) or sub.get(36880) or sub.get(36882)  # OffsetTimeOriginal / OffsetTime…
            if isinstance(off, str) and len(off.strip()) >= 6:
                sign = -1 if off.strip()[0] == "-" else 1
                hh, mm = off.strip()[1:].split(":")[:2]
                utc = local - sign * timedelta(hours=int(hh), minutes=int(mm))
                out["takenAt"] = utc.replace(tzinfo=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        except (ValueError, IndexError):
            pass
    if gps and gps.get(2) and gps.get(4):
        def deg(v, ref, neg):
            d, m, s = (_ratio(x) for x in v)
            r = d + m / 60 + s / 3600
            return -r if str(ref).upper().startswith(neg) else r
        try:
            lat, lon = deg(gps[2], gps.get(1, "N"), "S"), deg(gps[4], gps.get(3, "E"), "W")
            if -90 <= lat <= 90 and -180 <= lon <= 180 and not (lat == 0 and lon == 0):
                out["lat"], out["lon"] = round(lat, 7), round(lon, 7)
                if gps.get(6) is not None:
                    alt = _ratio(gps[6])
                    if alt == alt:
                        out["alt"] = round(-alt if gps.get(5) in (1, b"\x01") else alt, 1)
        except (TypeError, ValueError):
            pass
    return out


# ---------------------------------------------------------------- processing

def process(data: bytes) -> tuple[bytes, bytes, dict]:
    """Original image bytes → (photo JPEG, thumbnail JPEG, info). Raises ValueError if not an image."""
    try:
        img = Image.open(io.BytesIO(data))
        fmt = img.format
        if fmt not in FORMATS:
            raise ValueError(f"unsupported format {fmt}")
        if img.size[0] * img.size[1] > Image.MAX_IMAGE_PIXELS:     # checked before decoding
            raise ValueError("image too large")
        info = read_exif(img)
        img = ImageOps.exif_transpose(img)            # upright, as the camera meant it
        img.load()
    except Image.DecompressionBombError as e:
        raise ValueError("image too large") from e
    except ValueError:
        raise
    except Exception as e:                            # noqa: BLE001 — any decoding problem
        raise ValueError("not an image") from e
    if img.mode not in ("RGB", "L"):
        bg = Image.new("RGB", img.size, (255, 255, 255))
        img = img.convert("RGBA")
        bg.paste(img, mask=img.split()[-1])
        img = bg
    elif img.mode == "L":
        img = img.convert("RGB")

    def jpeg(im: Image.Image, size: int, quality: int) -> bytes:
        im = im.copy()
        im.thumbnail((size, size), Image.LANCZOS)
        buf = io.BytesIO()
        im.save(buf, "JPEG", quality=quality, optimize=True, progressive=True)   # no EXIF: nothing hidden
        return buf.getvalue()

    full = jpeg(img, PHOTO_SIZE, 85)
    w, h = Image.open(io.BytesIO(full)).size
    info.update(width=w, height=h)
    return full, jpeg(img, THUMB_SIZE, 78), info


def _write(path: Path, data: bytes):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_bytes(data)
    os.chmod(tmp, 0o644)
    tmp.replace(path)


def delete_files(ids: list[str]):
    for pid in ids:
        for p in paths(pid):
            try:
                p.unlink()
            except FileNotFoundError:
                pass
    index().remove(ids)
    import wall                      # deleted photos leave the main page's wall too
    wall.removed(ids)


# ---------------------------------------------------------------- API

class Ids(BaseModel):
    ids: list[str] = Field(max_length=1000)


def make_router(user_dep) -> APIRouter:
    r = APIRouter(prefix="/api/photos")

    @r.post("")
    async def upload(file: UploadFile = File(...), animation: bool = False, uid: str = Depends(user_dep)):
        n, used = index().usage(uid)
        if used >= QUOTA:
            raise HTTPException(507, f"Your photo space ({QUOTA // 1048576} MB) is full. Delete some photos or videos first.")
        PHOTO_DIR.mkdir(parents=True, exist_ok=True)
        if shutil.disk_usage(PHOTO_DIR).free < MIN_FREE:
            raise HTTPException(507, "The server is out of space for photos. Try again later.")
        head = await file.read(64)
        await file.seek(0)
        if _looks_like_image(head):
            data = await file.read(MAX_UPLOAD + 1)
            if len(data) > MAX_UPLOAD:
                raise HTTPException(413, f"The photo is larger than {MAX_UPLOAD // 1048576} MB.")
            try:
                full, thumb, info = await asyncio.to_thread(process, data)
            except ValueError as e:
                raise HTTPException(415, "This file is not a photo AeroGPS can read (JPEG, PNG, WebP or HEIC).") from e
            pid = secrets.token_urlsafe(16)               # 22 characters, unguessable
            p_full, p_thumb, _ = paths(pid)
            _write(p_full, full)
            _write(p_thumb, thumb)
            index().add(pid, uid, len(full) + len(thumb))
            return {"id": pid, **urls(pid), **info, "bytes": len(full) + len(thumb)}
        return await _upload_video(file, uid, animation)

    async def _upload_video(file: UploadFile, uid: str, animation: bool = False) -> dict:
        if not videos.AVAILABLE:
            raise HTTPException(415, "Videos can't be added yet (the server has no video converter).")
        tmpdir = Path(tempfile.mkdtemp(prefix="aerogps-video-"))
        try:
            src = tmpdir / "in"
            size = 0
            with open(src, "wb") as f:
                while chunk := await file.read(1024 * 1024):
                    size += len(chunk)
                    if size > MAX_VIDEO_UPLOAD:
                        raise HTTPException(413, f"The video is larger than {MAX_VIDEO_UPLOAD // 1048576} MB. Trim it on your phone first.")
                    f.write(chunk)
            try:
                p = await asyncio.to_thread(videos.probe, src)
            except ValueError as e:
                raise HTTPException(415, "This file is not a photo or video AeroGPS can read.") from e
            info = videos.info_of(p)
            mp4, poster = tmpdir / "out.mp4", tmpdir / "poster.jpg"
            try:
                if animation:      # journey animation for the feed: longer, poster from the map part (after the title)
                    meta = await asyncio.to_thread(videos.convert, src, mp4, poster, p, videos.ANIMATION_MAX_SECONDS,
                                                   min(4.0, p["duration"] / 3))
                else:
                    meta = await asyncio.to_thread(videos.convert, src, mp4, poster, p)
                full, thumb, pinfo = await asyncio.to_thread(process, poster.read_bytes())
            except (ValueError, OSError, videos.subprocess.TimeoutExpired) as e:
                log.warning("Video conversion failed: %s", e)
                raise HTTPException(415, "This video couldn't be converted. Try another clip.") from e
            pid = secrets.token_urlsafe(16)
            p_full, p_thumb, p_mp4 = paths(pid)
            _write(p_full, full)
            _write(p_thumb, thumb)
            p_mp4.parent.mkdir(parents=True, exist_ok=True)
            shutil.move(str(mp4), str(p_mp4))
            os.chmod(p_mp4, 0o644)
            total = len(full) + len(thumb) + p_mp4.stat().st_size
            index().add(pid, uid, total)
            return {"id": pid, **urls(pid), "kind": "video", "video": video_url(pid), **info,
                    "duration": meta["duration"], "width": meta["width"], "height": meta["height"],
                    "trimmed": p["duration"] > (videos.ANIMATION_MAX_SECONDS if animation else videos.MAX_SECONDS) + 0.5,
                    "bytes": total}
        finally:
            shutil.rmtree(tmpdir, ignore_errors=True)

    @r.post("/delete")
    def delete(body: Ids, uid: str = Depends(user_dep)):
        mine = index().owned(uid, [i for i in body.ids if isinstance(i, str) and len(i) < 64])
        delete_files(mine)
        return {"deleted": mine}

    @r.post("/delete-all")
    def delete_all(uid: str = Depends(user_dep)):
        ids = index().all_of(uid)
        delete_files(ids)
        import wall                  # account deleted: how they appeared next to public photos too
        wall.wall().run("DELETE FROM people WHERE uid = ?", (uid,))
        return {"deleted": len(ids)}

    @r.post("/usage")
    def usage(uid: str = Depends(user_dep)):
        n, used = index().usage(uid)
        return {"count": n, "bytes": used, "quota": QUOTA}

    return r
