"""Short videos for AeroGPS (part of the photo service, see photos.py).

An uploaded clip (iPhone .mov, .mp4, …) is converted with ffmpeg to a small web MP4:
H.264 + AAC, longest side VIDEO_SIZE px (720p), at most VIDEO_MAX_SECONDS, 30 fps, no metadata,
"faststart" so it plays while loading. A still frame becomes the poster (served like a photo).
When and where it was filmed is read from the original first and returned to the client.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import threading
from datetime import datetime, timedelta, timezone
from pathlib import Path

FFMPEG = shutil.which("ffmpeg")
FFPROBE = shutil.which("ffprobe")
AVAILABLE = bool(FFMPEG and FFPROBE)

MAX_SECONDS = float(os.environ.get("VIDEO_MAX_SECONDS", "60"))
# Journey animations shared to the feed (made by the web player) may be longer.
ANIMATION_MAX_SECONDS = float(os.environ.get("ANIMATION_MAX_SECONDS", "300"))
SIZE = int(os.environ.get("VIDEO_SIZE", "1280"))            # longest side: 1280 = 720p
RATE = os.environ.get("VIDEO_BITRATE", "2500k")
TIMEOUT = int(os.environ.get("VIDEO_TIMEOUT", "240"))
# ffmpeg is heavy: at most this many conversions at once (others wait).
_slots = threading.BoundedSemaphore(int(os.environ.get("VIDEO_PARALLEL", "2")))


class VideoError(ValueError):
    pass


def probe(path: Path) -> dict:
    """ffprobe → {duration, width, height, rotation, hdr, has_audio, tags}. Raises VideoError if it isn't a video."""
    try:
        r = subprocess.run([FFPROBE, "-v", "error", "-print_format", "json", "-show_format", "-show_streams", str(path)],
                           capture_output=True, timeout=30, check=False)
        j = json.loads(r.stdout or b"{}")
    except (subprocess.TimeoutExpired, json.JSONDecodeError) as e:
        raise VideoError("not a video") from e
    streams = j.get("streams") or []
    v = next((s for s in streams if s.get("codec_type") == "video" and not (s.get("disposition") or {}).get("attached_pic")), None)
    fmt = j.get("format") or {}
    if not v or "image" in (fmt.get("format_name") or "") or fmt.get("format_name") in ("png_pipe", "jpeg_pipe", "gif"):
        raise VideoError("not a video")
    try:
        duration = float(fmt.get("duration") or v.get("duration") or 0)
    except ValueError:
        duration = 0.0
    if duration <= 0:
        raise VideoError("not a video")
    rot = 0
    for sd in v.get("side_data_list") or []:
        if "rotation" in sd:
            rot = int(float(sd["rotation"]))
    if not rot and (v.get("tags") or {}).get("rotate"):
        rot = int(float(v["tags"]["rotate"]))
    tags = {}
    for src in (fmt.get("tags") or {}, v.get("tags") or {}):
        for k, val in src.items():
            tags.setdefault(k.lower(), val)
    return {
        "duration": duration, "width": int(v.get("width") or 0), "height": int(v.get("height") or 0), "rotation": rot,
        "hdr": v.get("color_transfer") in ("arib-std-b67", "smpte2084"),
        "has_audio": any(s.get("codec_type") == "audio" for s in streams), "tags": tags,
    }


_ISO6709 = re.compile(r"^([+-]\d+(?:\.\d+)?)([+-]\d+(?:\.\d+)?)([+-]\d+(?:\.\d+)?)?")


def info_of(p: dict) -> dict:
    """Time and place the clip was filmed, in the same form as photos (takenAt / takenLocal, lat, lon, alt)."""
    out: dict = {}
    t = p["tags"]
    # iPhone: "2026-11-27T10:00:00+0300" (local time with offset); others: creation_time in UTC.
    local = t.get("com.apple.quicktime.creationdate")
    m = re.match(r"^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.\d+)?([+-]\d\d):?(\d\d)$", local or "")
    if m:
        lt = datetime.strptime(m.group(1), "%Y-%m-%dT%H:%M:%S")
        sign = -1 if m.group(2)[0] == "-" else 1
        off = timedelta(hours=int(m.group(2)[1:]), minutes=int(m.group(3)))
        out["takenLocal"] = m.group(1)
        out["takenAt"] = (lt - sign * off).replace(tzinfo=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    else:
        ct = t.get("creation_time")
        try:
            d = datetime.fromisoformat(ct.replace("Z", "+00:00")) if ct else None
            if d and d.year > 2000:
                out["takenAt"] = d.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        except ValueError:
            pass
    loc = t.get("com.apple.quicktime.location.iso6709") or t.get("location") or t.get("location-eng")
    m = _ISO6709.match(loc or "")
    if m:
        lat, lon = float(m.group(1)), float(m.group(2))
        if -90 <= lat <= 90 and -180 <= lon <= 180 and not (lat == 0 and lon == 0):
            out["lat"], out["lon"] = round(lat, 7), round(lon, 7)
            if m.group(3):
                out["alt"] = round(float(m.group(3)), 1)
    return out


def _run(args: list[str]):
    r = subprocess.run(args, capture_output=True, timeout=TIMEOUT, check=False)
    if r.returncode != 0:
        raise VideoError((r.stderr or b"").decode("utf-8", "replace")[-600:])


def convert(src: Path, out_mp4: Path, out_poster: Path, p: dict, max_seconds: float = MAX_SECONDS,
            poster_at: float | None = None) -> dict:
    """src → web MP4 + poster JPEG (full size frame). Returns {duration, width, height}."""
    duration = min(p["duration"], max_seconds)
    scale = f"scale='if(gte(iw,ih),min({SIZE},iw),-2)':'if(gte(iw,ih),-2,min({SIZE},ih))'"
    sdr = "format=yuv420p"
    if p["hdr"]:      # iPhone HDR (HLG / PQ) → normal colours
        sdr = ("zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=hable:desat=0,"
               "zscale=t=bt709:m=bt709:r=tv,format=yuv420p")
    base = [FFMPEG, "-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-i", str(src), "-t", f"{duration:.2f}",
            "-map", "0:v:0", "-map", "0:a:0?", "-map_metadata", "-1", "-map_chapters", "-1", "-sn", "-dn"]
    enc = ["-c:v", "libx264", "-preset", "veryfast", "-crf", "26", "-maxrate", RATE, "-bufsize", "5000k",
           "-r", "30", "-pix_fmt", "yuv420p", "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709",
           "-c:a", "aac", "-b:a", "128k", "-ac", "2", "-movflags", "+faststart",
           str(out_mp4)]
    with _slots:
        try:
            _run(base + ["-vf", f"{sdr},{scale},setsar=1"] + enc)
        except VideoError:
            if not p["hdr"]:
                raise
            _run(base + ["-vf", f"format=yuv420p,{scale},setsar=1"] + enc)     # no zscale: plain conversion
        at = min(0.5, duration / 3) if poster_at is None else min(poster_at, duration * 0.9)
        _run([FFMPEG, "-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-ss", f"{at:.2f}", "-i", str(out_mp4),
              "-frames:v", "1", "-q:v", "2", str(out_poster)])
    q = probe(out_mp4)
    return {"duration": round(q["duration"], 2), "width": q["width"], "height": q["height"]}


def add_music(video: Path, music: Path, out: Path, duration: float, fade_in: float = 0.4, fade_out: float = 2.0):
    """Journey video (no sound) + a music file (or a video whose sound is wanted) → MP4 with AAC sound.
    The music is looped or cut to the video's length and faded in and out; the pictures are copied as they are."""
    d = max(1.0, duration)
    af = f"afade=t=in:st=0:d={fade_in:.2f},afade=t=out:st={max(0.0, d - fade_out):.2f}:d={fade_out:.2f}"
    with _slots:
        _run([FFMPEG, "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
              "-i", str(video), "-stream_loop", "-1", "-i", str(music),
              "-map", "0:v:0", "-map", "1:a:0", "-map_metadata", "-1",
              "-c:v", "copy", "-af", af, "-c:a", "aac", "-b:a", "192k", "-ac", "2", "-ar", "48000",
              "-t", f"{d:.3f}", "-movflags", "+faststart", str(out)])
