"""The photo wall on aerogps.site's main page.

Nothing is on the wall unless its owner asks for it ("Show on the main page"), photo by photo, and
an admin approves it (ADMIN_UIDS). Photos added by an admin go up at once (the wall is seeded
with the admin's own photos while there are no others). The owner can take a photo down at any
time; deleting the photo takes it down too.

What the wall shows of a photo: the picture (its files are already metadata-free), the place at
city level and the name the owner typed when submitting, and an optional caption. Never the
coordinates, the time or the trip.

Served from here, not Firestore: the main page is the most visited page, and one cached JSON answer
costs nothing, where reading photo records for each visitor would eat the free Firestore quota.
"""
from __future__ import annotations

import os
import sqlite3
import threading
import time
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

import photos

ADMIN_UIDS = {u.strip() for u in os.environ.get("ADMIN_UIDS", "").split(",") if u.strip()}
WALL_SIZE = int(os.environ.get("WALL_SIZE", "60"))
CACHE_SECONDS = 60


class Wall:
    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(str(path), check_same_thread=False, isolation_level=None)
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("""CREATE TABLE IF NOT EXISTS wall (
            id TEXT PRIMARY KEY, uid TEXT NOT NULL, place TEXT NOT NULL, name TEXT NOT NULL, caption TEXT NOT NULL,
            kind TEXT NOT NULL, status TEXT NOT NULL, created REAL NOT NULL, reviewed REAL)""")
        self.db.execute("CREATE INDEX IF NOT EXISTS wall_status ON wall(status, reviewed)")
        # Journey animations shared to the feed: ref = "journey:<id>" (one per journey; sharing again replaces it).
        try:
            self.db.execute("ALTER TABLE wall ADD COLUMN ref TEXT")
        except sqlite3.OperationalError:
            pass                                               # already there
        # How a person appears with their public photos (from their profile): name, picture, and their
        # @username only while their profile is public (links to it).
        self.db.execute("CREATE TABLE IF NOT EXISTS people (uid TEXT PRIMARY KEY, name TEXT NOT NULL, avatar TEXT, username TEXT)")
        self.lock = threading.Lock()

    def rows(self, sql: str, args=()) -> list[dict]:
        with self.lock:
            cur = self.db.execute(sql, args)
            cols = [c[0] for c in cur.description]
            return [dict(zip(cols, r)) for r in cur.fetchall()]

    def run(self, sql: str, args=()):
        with self.lock:
            self.db.execute(sql, args)


_wall: Wall | None = None


def wall() -> Wall:
    global _wall
    if _wall is None:
        _wall = Wall(Path(os.environ.get("WALL_DB", str(photos.PHOTO_DB.parent / "wall.sqlite"))))
    return _wall


def removed(ids: list[str]):
    """Photos deleted: off the wall."""
    if ids:
        with wall().lock:
            wall().db.executemany("DELETE FROM wall WHERE id = ?", [(i,) for i in ids])
        _cache.clear()


def _clean(s: str, n: int) -> str:
    return " ".join((s or "").split())[:n]


def _item(r: dict) -> dict:
    out = {"id": r["id"], **photos.urls(r["id"]), "place": r["place"], "name": r.get("pname") or r["name"], "caption": r["caption"]}
    if r.get("avatar"):
        out["avatar"] = photos.urls(r["avatar"])["thumb"]
    if r.get("username"):
        out["user"] = r["username"]
    if r["kind"] in ("video", "animation"):
        out["kind"] = "video"
        out["video"] = photos.video_url(r["id"])
    if r["kind"] == "animation":
        out["animation"] = True                 # a journey animation made with AeroGPS
    return out


_cache: dict = {}


class Submit(BaseModel):
    id: str = Field(max_length=64)
    place: str = Field(default="", max_length=80)
    name: str = Field(max_length=40)
    caption: str = Field(default="", max_length=140)
    kind: str = Field(default="photo", max_length=10)          # photo | video | animation
    ref: str | None = Field(default=None, max_length=80)       # animation: "journey:<id>"
    # Only to look up the town it was taken in (not stored).
    lat: float | None = Field(default=None, ge=-90, le=90)
    lon: float | None = Field(default=None, ge=-180, le=180)


def town(lat: float, lon: float) -> str:
    """'Paris, France' for a position (OpenRouteService reverse geocoding), or '' when unknown."""
    import httpx
    from app import ORS_API_KEY, ORS_BASE
    if not ORS_API_KEY:
        return ""
    try:
        with httpx.Client(timeout=8) as c:
            r = c.get(f"{ORS_BASE}/geocode/reverse", params={"api_key": ORS_API_KEY, "point.lat": lat, "point.lon": lon,
                                                            "layers": "locality,localadmin,county", "size": 1})
        if r.status_code != 200:
            return ""
        feats = r.json().get("features") or []
        if not feats:
            return ""
        p = feats[0].get("properties") or {}
        name = p.get("locality") or p.get("localadmin") or p.get("county") or p.get("name") or ""
        return ", ".join(x for x in (name, p.get("country")) if x)
    except Exception:  # noqa: BLE001 — the client's own guess is used instead
        return ""


class Me(BaseModel):
    name: str = Field(default="", max_length=40)
    avatar: str | None = Field(default=None, max_length=64)
    username: str | None = Field(default=None, max_length=30)


_USER = __import__("re").compile(r"^[a-z0-9_.]{3,30}$")


class One(BaseModel):
    id: str = Field(max_length=64)


class Review(BaseModel):
    id: str = Field(max_length=64)
    approve: bool


def make_router(user_dep) -> APIRouter:
    r = APIRouter(prefix="/api/wall")

    def admin(uid: str = Depends(user_dep)) -> str:
        if uid not in ADMIN_UIDS:
            raise HTTPException(403, "Only an admin can do this.")
        return uid

    @r.get("")
    def show():
        """The wall: approved photos, newest first. Public, cached."""
        now = time.time()
        if _cache.get("t", 0) > now - CACHE_SECONDS:
            items = _cache["items"]
        else:
            items = [_item(x) for x in wall().rows(
                "SELECT w.*, p.name AS pname, p.avatar, p.username FROM wall w LEFT JOIN people p ON p.uid = w.uid "
                "WHERE w.status = 'approved' ORDER BY w.reviewed DESC LIMIT ?", (WALL_SIZE,))]
            _cache.update(t=now, items=items)
        return JSONResponse({"items": items}, headers={"Cache-Control": f"public, max-age={CACHE_SECONDS}"})

    @r.get("/user/{username}")
    def of_user(username: str):
        """A public profile's public photos (approved), newest first."""
        rows = wall().rows("SELECT w.*, p.name AS pname, p.avatar, p.username FROM wall w JOIN people p ON p.uid = w.uid "
                           "WHERE p.username = ? AND w.status = 'approved' ORDER BY w.created DESC LIMIT 200", (username.lower()[:30],))
        return JSONResponse({"items": [_item(x) for x in rows]}, headers={"Cache-Control": "public, max-age=30"})

    @r.post("/me")
    def me(body: Me, uid: str = Depends(user_dep)):
        """How I appear with my public photos: name, profile picture (one of my photos), @username if public."""
        avatar = body.avatar if body.avatar and photos.index().owned(uid, [body.avatar]) else None
        username = body.username.lower() if body.username and _USER.match(body.username.lower()) else None
        name = _clean(body.name, 40) or "A traveller"
        wall().run("INSERT OR REPLACE INTO people VALUES (?, ?, ?, ?)", (uid, name, avatar, username))
        _cache.clear()
        return {"ok": True}

    @r.post("/submit")
    def submit(body: Submit, uid: str = Depends(user_dep)):
        if not photos.index().owned(uid, [body.id]):
            raise HTTPException(404, "Photo not found.")
        name = _clean(body.name, 40)
        if not name:
            raise HTTPException(400, "Enter the name to show.")
        place = _clean(body.place, 80)
        if body.lat is not None and body.lon is not None:
            place = _clean(town(body.lat, body.lon), 80) or place
        is_admin = uid in ADMIN_UIDS
        status = "approved" if is_admin else "pending"
        kind = body.kind if body.kind in ("video", "animation") else "photo"
        ref = _clean(body.ref or "", 80) if kind == "animation" else None
        if ref:
            # A new animation of the same journey replaces the one in the feed (its files too).
            old = [x["id"] for x in wall().rows("SELECT id FROM wall WHERE uid = ? AND ref = ? AND id != ?", (uid, ref, body.id))]
            if old:
                photos.delete_files(photos.index().owned(uid, old))
                removed(old)
        wall().run("INSERT OR REPLACE INTO wall (id, uid, place, name, caption, kind, status, created, reviewed, ref) "
                   "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                   (body.id, uid, place, name, _clean(body.caption, 140),
                    kind, status, time.time(), time.time() if is_admin else None, ref))
        _cache.clear()
        return {"status": status}

    @r.post("/withdraw")
    def withdraw(body: One, uid: str = Depends(user_dep)):
        wall().run("DELETE FROM wall WHERE id = ? AND uid = ?", (body.id, uid))
        _cache.clear()
        return {"ok": True}

    @r.post("/mine")
    def mine(uid: str = Depends(user_dep)):
        """Status of the user's own photos on the wall: {id: pending|approved|rejected};
        animations: {ref: {id, status}}."""
        rows = wall().rows("SELECT id, status, ref FROM wall WHERE uid = ?", (uid,))
        return {"items": {x["id"]: x["status"] for x in rows},
                "animations": {x["ref"]: {"id": x["id"], "status": x["status"]} for x in rows if x["ref"]},
                "admin": uid in ADMIN_UIDS}

    @r.post("/unshare")
    def unshare(body: One, uid: str = Depends(user_dep)):
        """Takes an animation out of the feed and deletes its video (it exists only for the feed)."""
        rows = wall().rows("SELECT id FROM wall WHERE id = ? AND uid = ? AND kind = 'animation'", (body.id, uid))
        if rows:
            photos.delete_files(photos.index().owned(uid, [body.id]))
            removed([body.id])
        return {"ok": True}

    @r.post("/pending")
    def pending(_: str = Depends(admin)):
        rows = wall().rows("SELECT * FROM wall WHERE status = 'pending' ORDER BY created LIMIT 200")
        return {"items": [{**_item(x), "uid": x["uid"], "created": x["created"]} for x in rows]}

    @r.post("/review")
    def review(body: Review, _: str = Depends(admin)):
        wall().run("UPDATE wall SET status = ?, reviewed = ? WHERE id = ?",
                   ("approved" if body.approve else "rejected", time.time(), body.id))
        _cache.clear()
        return {"ok": True}

    @r.post("/remove")
    def remove(body: One, _: str = Depends(admin)):
        """An admin takes a photo down (it stays the owner's photo)."""
        wall().run("UPDATE wall SET status = 'rejected', reviewed = ? WHERE id = ?", (time.time(), body.id))
        _cache.clear()
        return {"ok": True}

    return r
