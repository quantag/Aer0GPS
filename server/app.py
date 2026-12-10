"""AeroGPS import service (aerogps.site/api).

Two small jobs the browser can't do itself:

* POST /api/import/resolve  {"url": "https://maps.app.goo.gl/…"}
  Expands a Google Maps short link (only Google hosts are ever contacted) and reads the
  places and the travel mode of a directions link. Places without coordinates are geocoded.
* /api/photos …  photo upload, deletion and usage (see photos.py)
* POST /api/import/route    {"profile": "driving-car", "coordinates": [[lon, lat], …]}
  Asks OpenRouteService for the route: geometry with elevation, distance, duration and the
  duration of each step (used to simulate realistic speeds).

Every request needs a Firebase ID token of a signed-in AeroGPS user
(Authorization: Bearer <token>), so the routing key can't be used by others.

Configuration (environment variables):
  ORS_API_KEY        OpenRouteService key from your HeiGIT account (https://account.heigit.org)
  ORS_BASE           API base (default https://api.heigit.org/openrouteservice)
  FIREBASE_PROJECT   Firebase project id (default "aer0gps")
  ALLOWED_ORIGINS    comma-separated CORS origins (default "https://aerogps.site")
  RATE_LIMIT         requests per user per hour (default 120)

Run: uvicorn app:app --host 127.0.0.1 --port 8085
"""
from __future__ import annotations

import asyncio
import os
import re
import threading
import time
from collections import defaultdict, deque
from urllib.parse import parse_qs, unquote_plus, urlsplit

import logging

import httpx
import jwt
from cryptography.x509 import load_pem_x509_certificate
import shutil
import tempfile
from pathlib import Path

from fastapi import Depends, FastAPI, File, Form, Header, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse
from starlette.background import BackgroundTask
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

import photos

ORS_API_KEY = os.environ.get("ORS_API_KEY", "")
ORS_BASE = os.environ.get("ORS_BASE", "https://api.heigit.org/openrouteservice")   # formerly api.openrouteservice.org
FIREBASE_PROJECT = os.environ.get("FIREBASE_PROJECT", "aer0gps")
ALLOWED_ORIGINS = [o.strip() for o in os.environ.get("ALLOWED_ORIGINS", "https://aerogps.site").split(",") if o.strip()]
RATE_LIMIT = int(os.environ.get("RATE_LIMIT", "120"))
CERTS_URL = "https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com"
TIMEOUT = httpx.Timeout(15.0, connect=8.0)

log = logging.getLogger("aerogps")
logging.basicConfig(level=logging.INFO)

app = FastAPI(title="AeroGPS import", docs_url=None, redoc_url=None, openapi_url=None)
app.add_middleware(
    CORSMiddleware, allow_origins=ALLOWED_ORIGINS, allow_methods=["POST"],
    allow_headers=["Authorization", "Content-Type"], max_age=3600,
)

# ---------------------------------------------------------------- auth + rate limit

_certs: dict = {"keys": {}, "until": 0.0}
_certs_lock = threading.Lock()


def _public_keys() -> dict:
    with _certs_lock:
        if time.time() < _certs["until"] and _certs["keys"]:
            return _certs["keys"]
        r = httpx.get(CERTS_URL, timeout=TIMEOUT)
        r.raise_for_status()
        keys = {kid: load_pem_x509_certificate(pem.encode()).public_key() for kid, pem in r.json().items()}
        m = re.search(r"max-age=(\d+)", r.headers.get("cache-control", ""))
        _certs.update(keys=keys, until=time.time() + (int(m.group(1)) if m else 3600))
        return keys


def verify_firebase_token(token: str) -> str:
    """Returns the uid of a valid Firebase ID token for our project, or raises 401."""
    try:
        kid = jwt.get_unverified_header(token).get("kid")
        key = _public_keys().get(kid)
        if key is None:
            raise jwt.InvalidTokenError("unknown key")
        claims = jwt.decode(token, key, algorithms=["RS256"], audience=FIREBASE_PROJECT,
                            issuer=f"https://securetoken.google.com/{FIREBASE_PROJECT}", leeway=60)
        uid = claims.get("sub")
        if not uid:
            raise jwt.InvalidTokenError("no subject")
        return uid
    except (jwt.PyJWTError, httpx.HTTPError, ValueError) as e:
        raise HTTPException(401, "Sign in again.") from e


_hits: dict[tuple[str, str], deque] = defaultdict(deque)
_hits_lock = threading.Lock()
PHOTO_RATE_LIMIT = int(os.environ.get("PHOTO_RATE_LIMIT", "1000"))


def _signed_in(authorization: str) -> str:
    if not authorization.startswith("Bearer "):
        raise HTTPException(401, "Sign in first.")
    return verify_firebase_token(authorization[7:].strip())


def _limit(uid: str, bucket: str, n: int, what: str):
    with _hits_lock:
        q, now = _hits[(uid, bucket)], time.time()
        while q and q[0] < now - 3600:
            q.popleft()
        if len(q) >= n:
            raise HTTPException(429, f"Too many {what} in the last hour. Try again later.")
        q.append(now)


def user(authorization: str = Header(default="")) -> str:
    uid = _signed_in(authorization)
    _limit(uid, "import", RATE_LIMIT, "imports")
    return uid


def photo_user(authorization: str = Header(default="")) -> str:
    uid = _signed_in(authorization)
    _limit(uid, "photos", PHOTO_RATE_LIMIT, "photo requests")
    return uid


# ---------------------------------------------------------------- Google Maps links

GOOGLE_HOST = re.compile(r"^(?:www\.|maps\.)?google\.(?:com|[a-z]{2,3}|co\.[a-z]{2}|com\.[a-z]{2})$")
SHORT_HOSTS = {"maps.app.goo.gl", "goo.gl"}
CONSENT_HOST = re.compile(r"^consent\.google\.[a-z.]+$")
MODES = {"0": "car", "1": "bike", "2": "foot", "3": "transit", "4": "airplane"}
TRAVELMODE = {"driving": "car", "bicycling": "bike", "walking": "foot", "transit": "transit"}
COORD = re.compile(r"^\s*(-?\d{1,2}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)\s*$")


def _is_maps_url(u) -> bool:
    return u.scheme in ("https", "http") and bool(GOOGLE_HOST.match(u.hostname or "")) and u.path.startswith("/maps")


def expand(url: str) -> str:
    """Follows redirects of Google short links (and the EU consent page) to the full Maps URL.
    Only Google hosts are contacted; at most 6 hops."""
    url = url.strip()
    if not re.match(r"^https?://", url):
        url = "https://" + url
    for _ in range(6):
        u = urlsplit(url)
        host = (u.hostname or "").lower()
        if CONSENT_HOST.match(host):                    # consent.google.com/?continue=<maps url>
            cont = parse_qs(u.query).get("continue", [""])[0]
            if not cont:
                break
            url = cont
            continue
        if _is_maps_url(u):
            return url
        if host in SHORT_HOSTS:
            with httpx.Client(timeout=TIMEOUT, follow_redirects=False,
                              headers={"User-Agent": "Mozilla/5.0 (AeroGPS import)"}) as c:
                r = c.get(urlsplit(url)._replace(scheme="https").geturl())
            loc = r.headers.get("location")
            if r.is_redirect and loc:
                url = str(httpx.URL(url).join(loc))
                continue
            # Some short links answer with a page that contains the target URL.
            m = re.search(r'https://(?:www\.|maps\.)?google\.[a-z.]+/maps[^"\'<>\s]+', r.text[:200000])
            if m:
                url = m.group(0).replace("\\u0026", "&").replace("&amp;", "&")
                continue
            break
        raise HTTPException(400, "This is not a Google Maps link.")
    raise HTTPException(400, "Couldn't open this Google Maps link.")


def parse_maps_url(url: str) -> dict:
    """Places and travel mode of a Google Maps directions URL."""
    u = urlsplit(url)
    q = parse_qs(u.query)
    places: list[dict] = []
    mode = None

    def place(text: str) -> dict:
        text = unquote_plus(text).strip()
        m = COORD.match(text)
        if m:
            return {"name": f"{float(m.group(1)):.5f}, {float(m.group(2)):.5f}", "lat": float(m.group(1)), "lon": float(m.group(2))}
        return {"name": text, "lat": None, "lon": None}

    if "/maps/dir" in u.path:
        rest = u.path.split("/maps/dir", 1)[1].strip("/")
        segs = []
        for s in rest.split("/"):
            if s.startswith("@") or s.startswith("data="):
                break
            if s:
                segs.append(s)
        places = [place(s) for s in segs]
        data = u.path.split("data=", 1)[1] if "data=" in u.path else ""
        # Coordinates of the waypoints in the data blob, in order: !2m2!1d<lon>!2d<lat>
        coords = [(float(b), float(a)) for a, b in re.findall(r"!2m2!1d(-?\d+(?:\.\d+)?)!2d(-?\d+(?:\.\d+)?)", data)]
        named = [p for p in places if p["lat"] is None]
        for p, (lat, lon) in zip(named, coords):
            p["lat"], p["lon"] = lat, lon
        modes = re.findall(r"!3e(\d)", data)
        if modes:
            mode = MODES.get(modes[-1])
    if not places and ("origin" in q or "destination" in q):       # maps/dir/?api=1&origin=…&destination=…
        places = [place(q["origin"][0])] if "origin" in q else []
        for w in q.get("waypoints", [""])[0].split("|"):
            if w:
                places.append(place(w))
        if "destination" in q:
            places.append(place(q["destination"][0]))
        mode = TRAVELMODE.get(q.get("travelmode", [""])[0], mode)
    if not places and ("saddr" in q or "daddr" in q):                # maps?saddr=…&daddr=…
        if "saddr" in q:
            places.append(place(q["saddr"][0]))
        for d in re.split(r"\s*\+?to:", q.get("daddr", [""])[0]):
            if d:
                places.append(place(d))
        mode = {"d": "car", "w": "foot", "b": "bike", "r": "transit"}.get(q.get("dirflg", [""])[0], mode)
    places = [p for p in places if p["name"]]
    if len(places) < 2:
        raise HTTPException(400, "This link has no route. In Google Maps, open Directions, then Share the route.")
    return {"places": places[:25], "mode": mode or "car"}


def geocode(name: str) -> tuple[float, float] | None:
    if not ORS_API_KEY:
        return None
    with httpx.Client(timeout=TIMEOUT) as c:
        r = c.get(f"{ORS_BASE}/geocode/search", params={"api_key": ORS_API_KEY, "text": name, "size": 1})
    if r.status_code != 200:
        return None
    feats = r.json().get("features") or []
    if not feats:
        return None
    lon, lat = feats[0]["geometry"]["coordinates"][:2]
    return lat, lon


# ---------------------------------------------------------------- API

class ResolveIn(BaseModel):
    url: str = Field(max_length=4000)


class RouteIn(BaseModel):
    profile: str
    coordinates: list[list[float]] = Field(min_length=2, max_length=25)


PROFILES = {"driving-car", "driving-hgv", "cycling-regular", "foot-walking"}


@app.post("/api/import/resolve")
def resolve(body: ResolveIn, uid: str = Depends(user)):
    full = expand(body.url)
    res = parse_maps_url(full)
    for p in res["places"]:
        if p["lat"] is None:
            g = geocode(p["name"])
            if g:
                p["lat"], p["lon"] = g
    missing = [p["name"] for p in res["places"] if p["lat"] is None]
    if missing:
        raise HTTPException(400, "Couldn't find: " + "; ".join(missing))
    return res


@app.post("/api/import/route")
def route(body: RouteIn, uid: str = Depends(user)):
    if body.profile not in PROFILES:
        raise HTTPException(400, "Unknown route type.")
    for lon, lat, *_ in body.coordinates:
        if not (-180 <= lon <= 180 and -90 <= lat <= 90):
            raise HTTPException(400, "Invalid coordinates.")
    if not ORS_API_KEY:
        raise HTTPException(503, "Routing isn't set up on the server.")
    coords = [[lon, lat] for lon, lat, *_ in body.coordinates]
    r = None
    # Elevation is limited to shorter routes by the API: ask with it, and without it if refused.
    for elevation in (True, False):
        with httpx.Client(timeout=httpx.Timeout(60.0, connect=8.0)) as c:
            r = c.post(f"{ORS_BASE}/v2/directions/{body.profile}/geojson",
                       headers={"Authorization": ORS_API_KEY, "Content-Type": "application/json",
                                "Accept": "application/json, application/geo+json"},
                       json={"coordinates": coords, "elevation": elevation, "instructions": True})
        if r.status_code == 200:
            break
        log.warning("ORS %s (elevation=%s): %s", r.status_code, elevation, r.text[:500])
        if r.status_code in (401, 403, 429):
            break
    if r.status_code != 200:
        raise HTTPException(502 if r.status_code >= 500 or r.status_code in (401, 403) else 400, _ors_error(r))
    f = r.json()["features"][0]
    props = f["properties"]
    steps = [{"distance": s["distance"], "duration": s["duration"], "from": s["way_points"][0], "to": s["way_points"][1]}
             for seg in props.get("segments", []) for s in seg.get("steps", [])]
    return {"coordinates": f["geometry"]["coordinates"], "distance": props["summary"].get("distance", 0),
            "duration": props["summary"].get("duration", 0), "steps": steps}


def _ors_error(r: httpx.Response) -> str:
    """A readable message from an OpenRouteService error response."""
    msg = ""
    try:
        j = r.json()
        e = j.get("error", j)
        msg = (e.get("message") or e.get("error") or "") if isinstance(e, dict) else str(e)
        if not msg and isinstance(j, dict):
            msg = str(j.get("message") or "")
    except ValueError:
        msg = r.text[:200]
    if r.status_code in (401, 403):
        return f"The routing service refused the key ({r.status_code}). {msg}".strip()
    if r.status_code == 429:
        return "The routing service's daily limit is reached. Try again tomorrow."
    return f"No route found ({r.status_code}). {msg}".strip()


@app.get("/api/health")
def health():
    return {"ok": True, "routing": bool(ORS_API_KEY), "photos": True, "heic": photos.HEIF, "video": photos.videos.AVAILABLE}


app.include_router(photos.make_router(photo_user))
import wall  # noqa: E402  (main page photo wall)
app.include_router(wall.make_router(photo_user))


# ---------------------------------------------------------------- music for journey videos

MUSIC_RATE_LIMIT = int(os.environ.get("MUSIC_RATE_LIMIT", "30"))
MUSIC_MAX_VIDEO = 300 * 1024 * 1024
MUSIC_MAX_AUDIO = 60 * 1024 * 1024


async def _save(upload: UploadFile, path: Path, limit: int, what: str):
    size = 0
    with open(path, "wb") as f:
        while chunk := await upload.read(1024 * 1024):
            size += len(chunk)
            if size > limit:
                raise HTTPException(413, f"The {what} is too large.")
            f.write(chunk)


@app.post("/api/video/music")
async def video_music(request: Request, video: UploadFile = File(...), music: UploadFile = File(...),
                      duration: float = Form(...), authorization: str = Header(default="")):
    """Adds a music track to a journey video made in the browser (for browsers that can't encode AAC,
    e.g. on iPhones). Nothing is kept: the result is sent back and the files are deleted."""
    who = _signed_in(authorization) if authorization else f"ip:{request.client.host if request.client else '?'}"
    _limit(who, "music", MUSIC_RATE_LIMIT, "videos with music")
    if not photos.videos.AVAILABLE:
        raise HTTPException(503, "Music can't be added right now.")
    if not 1 <= duration <= 600:
        raise HTTPException(400, "Unexpected video length.")
    tmp = Path(tempfile.mkdtemp(prefix="aerogps-music-"))
    try:
        v, m, out = tmp / "video.mp4", tmp / "music", tmp / "out.mp4"
        await _save(video, v, MUSIC_MAX_VIDEO, "video")
        await _save(music, m, MUSIC_MAX_AUDIO, "music file")
        try:
            await asyncio.to_thread(photos.videos.add_music, v, m, out, duration)
        except (ValueError, OSError, photos.videos.subprocess.TimeoutExpired) as e:
            log.warning("Adding music failed: %s", e)
            raise HTTPException(415, "Couldn't read the sound of the music file. Try an MP3, M4A or WAV file.") from e
    except BaseException:
        shutil.rmtree(tmp, ignore_errors=True)
        raise
    return FileResponse(out, media_type="video/mp4", filename="journey.mp4",
                        background=BackgroundTask(shutil.rmtree, tmp, ignore_errors=True))
