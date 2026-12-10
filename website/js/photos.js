// Photos of trips. The image files live on our server (server/photos.py, served from /photos/);
// Firestore keeps one small record per photo under its trip:
//   users/{uid}/trips/{tripId}/photos/{photoId}
//   {url, thumb, width, height, takenAt, lat, lon, alt, placed: "gps"|"track"|null, caption, created, bytes}
//   Short videos have the same record (url = poster frame) plus {kind: "video", video: <mp4 url>, duration}.
// Photos taken between the trips of a journey (a day in the city you flew to) belong to the journey:
//   users/{uid}/journeys/{journeyId}/photos/{photoId}   same record, plus optional `after`:
//   the trip id they follow ("" = before the first trip), set when the user moves a photo.
// Without `after` a journey photo's place is worked out from its time.
// Shared trips and journeys show their photos (see firestore.rules).
import * as M from "./model.js?v=202612101040";
import { API_BASE } from "./api-config.js?v=202612101040";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// Where photos are stored: a trip id (string) or {journey: id}.
const col = (where) => (typeof where === "string" ? ["trips", where] : ["journeys", where.journey]);

/** Photos of a trip (or of a journey: where = {journey: id}), oldest first. */
export async function load(fb, owner, where) {
  const snap = await fb.fs.getDocs(fb.fs.collection(fb.db, "users", owner, ...col(where), "photos"));
  const out = [];
  snap.forEach((d) => out.push({ id: d.id, ...d.data() }));
  return sortPhotos(out);
}

export const sortPhotos = (list) => list.sort((a, b) => (Date.parse(a.takenAt || a.created) || 0) - (Date.parse(b.takenAt || b.created) || 0));

// ---------- Where a photo belongs ----------

/** Offset (ms) of a time zone at a moment: local time − UTC. */
function tzOffset(ms, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit",
    day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second) - ms;
}

/** "2026-11-28T14:32:10" in a time zone → Date. */
function localToUTC(local, tz) {
  const m = local.match(/^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)/);
  if (!m) return null;
  const naive = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  if (!tz) return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  try {
    let utc = naive - tzOffset(naive, tz);
    utc = naive - tzOffset(utc, tz);
    return new Date(utc);
  } catch { return new Date(naive); }
}

/** The time zone the trip started in (for photos that only know their local time). */
export function tripZone(t) {
  const a = M.fromAirport(t);
  if (a && a.tz) return a.tz;
  const s = t.stats;
  if (s.startLat != null) { const n = M.nearestAirport(s.startLat, s.startLon, 400); if (n && n.tz) return n.tz; }
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/** The time zone the trip ended in. */
export function arrivalZone(t, points) {
  const a = M.toAirport(t);
  if (a && a.tz) return a.tz;
  const p = points && points.filter((x) => x.hAcc >= 0 && x.hAcc <= 1000).at(-1);
  if (p) { const n = M.nearestAirport(p.lat, p.lon, 400); if (n && n.tz) return n.tz; }
  return tripZone(t);
}

/** When a photo was taken (Date or null). A local time is read in `zone`, unless the photo's GPS says where it was. */
export function timeOf(info, zone) {
  const here = info.lat != null ? M.nearestAirport(info.lat, info.lon, 400) : null;
  const z = (here && here.tz) || zone;
  const when = info.takenAt ? new Date(info.takenAt) : info.takenLocal ? localToUTC(info.takenLocal, z) : null;
  return when && !isNaN(when) ? when : null;
}

/** Position on the track at time t (Date), or null when the trip wasn't recording then. */
export function positionAt(points, when) {
  if (!points || !points.length || !when) return null;
  const t = when.getTime() / 1000;
  if (t < points[0].t - 300 || t > points.at(-1).t + 300) return null;
  let lo = 0, hi = points.length - 1;
  while (lo < hi) { const m = (lo + hi) >> 1; if (points[m].t < t) lo = m + 1; else hi = m; }
  const b = points[lo], a = points[Math.max(0, lo - 1)];
  if (Math.abs(b.t - t) > 600 && Math.abs(a.t - t) > 600) return null;          // GPS was off around then
  const span = b.t - a.t, f = span > 0 ? Math.min(1, Math.max(0, (t - a.t) / span)) : 0;
  return { lat: a.lat + (b.lat - a.lat) * f, lon: a.lon + (b.lon - a.lon) * f, alt: a.vAcc >= 0 ? a.alt + (b.alt - a.alt) * f : null };
}

/** The record for an uploaded photo: time in UTC, position from its GPS or from the track. */
export function place(trip, points, info, when = timeOf(info, tripZone(trip))) {
  // A local time is read in the time zone of where the photo was taken (its GPS), else where the trip started.
  const rec = { url: info.url, thumb: info.thumb, width: info.width || null, height: info.height || null, bytes: info.bytes || 0,
    takenAt: when ? M.isoSec(when) : null, caption: "", created: M.isoSec(new Date()), lat: null, lon: null, alt: null, placed: null };
  if (info.kind === "video") Object.assign(rec, { kind: "video", video: info.video, duration: info.duration || null });
  if (info.lat != null && info.lon != null) Object.assign(rec, { lat: info.lat, lon: info.lon, alt: info.alt ?? null, placed: "gps" });
  else {
    const p = positionAt(points, when);
    if (p) Object.assign(rec, { lat: p.lat, lon: p.lon, alt: p.alt, placed: "track" });
  }
  return rec;
}

// ---------- Server ----------

async function call(path, token, init) {
  let r;
  try { r = await fetch(`${API_BASE}${path}`, { ...init, headers: { ...(init.headers || {}), Authorization: `Bearer ${token}` } }); }
  catch { throw new Error("The photo service can't be reached. Check your connection."); }
  let j = null;
  try { j = await r.json(); } catch { /* not JSON */ }
  if (!r.ok) throw new Error((j && j.detail) || `The photo service answered with an error (${r.status}).`);
  return j;
}

/** Uploads one picture that isn't part of a trip (a profile picture). Returns {id, url, thumb, …}. */
export async function uploadFile(ctx, file) {
  const fd = new FormData();
  fd.append("file", file, file.name);
  return call("/photos", await ctx.getToken(), { method: "POST", body: fd });
}

/** Uploads a journey animation (MP4 made by the player) for the feed. Returns {id, url, thumb, video, …}.
 *  onProgress(0…1) while sending; one retry if the connection drops. */
export async function uploadAnimation(ctx, blob, onProgress) {
  // A copy held in memory: Safari/WebKit can fail to upload a Blob that came from a fetch() answer
  // (the music added on the server), dropping the connection right after it starts.
  const data = new Blob([await blob.arrayBuffer()], { type: "video/mp4" });
  const send = (token) => new Promise((resolve, reject) => {
    const fd = new FormData();
    fd.append("file", data, "animation.mp4");
    const x = new XMLHttpRequest();
    x.open("POST", `${API_BASE}/photos?animation=true`);
    x.setRequestHeader("Authorization", `Bearer ${token}`);
    x.timeout = 15 * 60 * 1000;
    x.upload.onprogress = (e) => { if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total); };
    x.onload = () => {
      let j = null;
      try { j = JSON.parse(x.responseText); } catch { /* not JSON */ }
      if (x.status >= 200 && x.status < 300 && j) resolve(j);
      else { const e = new Error((j && j.detail) || `The photo service answered with an error (${x.status}).`); e.status = x.status; reject(e); }
    };
    const lost = (why) => () => reject(Object.assign(new Error(why), { network: true }));
    x.onerror = lost("The connection to aerogps.site dropped during the upload.");
    x.ontimeout = lost("The upload took too long.");
    x.send(fd);
  });
  try { return await send(await ctx.getToken()); }
  catch (e) {
    if (!e.network) throw e;
    onProgress && onProgress(0);
    return send(await ctx.getToken());              // once more: mobile connections drop
  }
}

/** Deletes files on the server only (pictures with no Firestore record, like an old profile picture). */
export async function removeFiles(ctx, ids) {
  return call("/photos/delete", await ctx.getToken(), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ids }) });
}

// ---------- Main page photo wall (server/wall.py) ----------

const json = (body) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
export const wall = {
  /** {items: {photoId: "pending"|"approved"|"rejected"}, admin} */
  mine: async (ctx) => call("/wall/mine", await ctx.getToken(), { method: "POST" }),
  submit: async (ctx, p, f) => (await call("/wall/submit", await ctx.getToken(),
    json({ id: p.id, name: f.name, place: f.place, caption: f.caption, kind: isVideo(p) ? "video" : "photo",
      ...(p.lat != null ? { lat: p.lat, lon: p.lon } : {}) }))).status,
  withdraw: async (ctx, p) => call("/wall/withdraw", await ctx.getToken(), json({ id: p.id })),
  /** Journey animation into the feed (replaces the journey's previous one). */
  shareAnimation: async (ctx, id, f) => (await call("/wall/submit", await ctx.getToken(),
    json({ id, name: f.name, place: f.place, caption: f.caption, kind: "animation", ref: f.ref }))).status,
  /** Out of the feed, video deleted. */
  unshare: async (ctx, id) => call("/wall/unshare", await ctx.getToken(), json({ id })),
  pending: async (ctx) => (await call("/wall/pending", await ctx.getToken(), { method: "POST" })).items,
  review: async (ctx, id, approve) => call("/wall/review", await ctx.getToken(), json({ id, approve })),
  remove: async (ctx, id) => call("/wall/remove", await ctx.getToken(), json({ id })),
};

/** City-level place of a photo, for the wall: "Tromsø, Norway" (never coordinates). */
export function placeName(p, fallback = "") {
  if (p.lat == null) return fallback;
  const a = M.nearestAirport(p.lat, p.lon, 80);
  if (!a) return fallback;
  let country = a.country;
  try { country = new Intl.DisplayNames(["en"], { type: "region" }).of(a.country) || a.country; } catch { /* old browser */ }
  return [a.city || a.name, country].filter(Boolean).join(", ");
}

/**
 * Uploads files to a trip. ctx = {fb, uid, getToken}. onEach(file, record | Error) after each file.
 * Three at a time.
 */
export async function upload(ctx, trip, points, files, onEach) {
  const queue = [...files];
  const worker = async () => {
    while (queue.length) {
      const f = queue.shift();
      try {
        const fd = new FormData();
        fd.append("file", f, f.name);
        const info = await call("/photos", await ctx.getToken(), { method: "POST", body: fd });
        const rec = place(trip, points, info);
        await ctx.fb.fs.setDoc(ctx.fb.fs.doc(ctx.fb.db, "users", ctx.uid, "trips", trip.docId, "photos", info.id), rec);
        onEach(f, { id: info.id, ...rec });
      } catch (e) { onEach(f, e); }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
}

/**
 * Uploads photos to a journey: each one goes to the trip it was taken on (within 10 minutes of its
 * track), else to the journey itself, between the trips. trips = the journey's trips, oldest first;
 * pointsOf(trip) → Promise of its points. onEach(file, record | Error); record.trip = the trip or null.
 */
export async function uploadJourney(ctx, journeyId, trips, pointsOf, files, onEach) {
  const SLACK = 600 * 1000;
  const start = (t) => M.tripDate(t).getTime(), end = (t) => (t.stats.lastFix || M.tripDate(t)).getTime();
  const pts = new Map();
  const points = async (t) => { if (!pts.has(t)) pts.set(t, await pointsOf(t).catch(() => [])); return pts.get(t); };
  const queue = [...files];
  const worker = async () => {
    while (queue.length) {
      const f = queue.shift();
      try {
        const fd = new FormData();
        fd.append("file", f, f.name);
        const info = await call("/photos", await ctx.getToken(), { method: "POST", body: fd });
        // Taken during one of the trips? (its local time read in that trip's start zone)
        let trip = null, when = null;
        for (const t of trips) {
          const w = timeOf(info, tripZone(t));
          if (w && w.getTime() >= start(t) - SLACK && w.getTime() <= end(t) + SLACK) { trip = t; when = w; break; }
        }
        let rec;
        if (trip) {
          rec = place(trip, await points(trip), info, when);
          await ctx.fb.fs.setDoc(ctx.fb.fs.doc(ctx.fb.db, "users", ctx.uid, "trips", trip.docId, "photos", info.id), rec);
        } else {
          // Between trips: local time read where the previous trip ended.
          when = null;
          for (let k = trips.length - 1; k >= 0 && !when; k--) {
            const w = timeOf(info, arrivalZone(trips[k], await points(trips[k])));
            if (w && w.getTime() >= end(trips[k])) when = w;
          }
          if (!when && trips.length) when = timeOf(info, tripZone(trips[0]));
          rec = place(trips[0] || { stats: {} }, [], info, when);
          await ctx.fb.fs.setDoc(ctx.fb.fs.doc(ctx.fb.db, "users", ctx.uid, "journeys", journeyId, "photos", info.id), rec);
        }
        onEach(f, { id: info.id, ...rec, trip });
      } catch (e) { onEach(f, e); }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
}

export async function remove(ctx, where, ids) {
  if (!ids.length) return;
  await call("/photos/delete", await ctx.getToken(), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ids }) });
  const b = ctx.fb.fs.writeBatch(ctx.fb.db);
  for (const id of ids) b.delete(ctx.fb.fs.doc(ctx.fb.db, "users", ctx.uid, ...col(where), "photos", id));
  await b.commit();
}

/** Saves a photo record with changes (caption, or `after` for journey photos). */
export async function update(ctx, where, photo, changes) {
  const { id, trip, stop, slot, slotValue, stopLabel, ...rec } = photo;
  await ctx.fb.fs.setDoc(ctx.fb.fs.doc(ctx.fb.db, "users", ctx.uid, ...col(where), "photos", id), { ...rec, ...changes });
}

export const setCaption = (ctx, where, photo, caption) => update(ctx, where, photo, { caption });

// ---------- Display ----------

export function stripHTML(photos, { canAdd, empty }) {
  if (!photos.length && !canAdd) return "";
  return `<div class="ph-head"><h2>Photos${photos.length ? ` <span class="ph-n">${photos.length}</span>` : ""}</h2>
      ${canAdd ? '<label class="linkbtn ph-add">＋ Add photos &amp; videos<input type="file" accept="image/*,video/*,.heic,.heif,.mov,.mp4" multiple hidden></label>' : ""}</div>
    <div class="ph-prog small" hidden></div>
    ${photos.length ? `<div class="ph-grid">${photos.map((p, i) => `<button class="ph-th" data-i="${i}" title="${esc(p.caption || when(p))}">
        <img src="${esc(p.thumb)}" alt="${esc(p.caption || "Photo")}" loading="lazy">${isVideo(p) ? `<span class="ph-vid">▶ ${esc(clipLength(p))}</span>` : ""}${p.lat == null ? "" : '<span class="ph-pin">📍</span>'}</button>`).join("")}</div>`
      : `<div class="small">${empty || "Add the photos you took on this trip. Each one is placed on the map by its GPS position, or by its time on your track."}</div>`}`;
}

export const isVideo = (p) => p.kind === "video" && !!p.video;
export const clipLength = (p) => { const s = Math.round(p.duration || 0); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };

const when = (p) => (p.takenAt ? new Date(p.takenAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "");

/** A small round photo marker for Leaflet. */
export function marker(p, onClick) {
  return L.marker([p.lat, p.lon], {
    icon: L.divIcon({ className: "", html: `<div class="ph-mk${isVideo(p) ? " ph-mkv" : ""}"><img src="${esc(p.thumb)}" alt=""></div>`, iconSize: [40, 40], iconAnchor: [20, 20] }),
    zIndexOffset: 900, title: p.caption || when(p),
  }).on("click", onClick);
}

/**
 * Full-screen viewer. opts = {canEdit, onCaption(photo, text), onDelete(photo), onShow(photo)}.
 */
/** Private / public: public means the photo may be shown to everyone (main page of aerogps.site). */
function wallHTML(status) {
  const pub = !!status;
  return `<div class="ph-wall"><span class="ph-vis ${pub ? "pub" : ""}">${pub ? "🌍 Public" : "🔒 Private"}</span>
    <button class="ph-link" data-w="toggle">${pub ? "Make private" : "Make public"}</button>
    ${pub ? "" : `<span class="ph-hint">Public photos can be shown on aerogps.site with your first name and the city.</span>`}</div>`;
}

function wireWall(el, p, w, redraw) {
  const b = el.querySelector('[data-w="toggle"]');
  if (!b) return;
  b.onclick = async () => {
    b.disabled = true;
    try { await w.setPublic(p, !w.status(p)); redraw(); }
    catch (e) { window.alert(e.message); b.disabled = false; }
  };
}

export function openViewer(photos, start, opts = {}) {
  let i = start;
  const el = document.createElement("div");
  el.className = "ph-view";
  document.body.appendChild(el);
  document.body.style.overflow = "hidden";
  const close = () => { el.remove(); document.body.style.overflow = ""; document.removeEventListener("keydown", key); if (opts.onClose) opts.onClose(); };
  const key = (e) => {
    if (e.target.tagName === "INPUT" || e.target.tagName === "SELECT") { if (e.key === "Escape") e.target.blur(); return; }
    if (e.key === "Escape") close();
    if (e.key === "ArrowLeft") go(-1);
    if (e.key === "ArrowRight") go(1);
  };
  const go = (d) => { i = (i + d + photos.length) % photos.length; draw(); };
  function draw() {
    const p = photos[i];
    if (!p) return close();
    const meta = [when(p), p.stop && p.stopLabel ? p.stopLabel : null,
      p.placed === "track" ? "placed by time on the track" : p.placed === "gps" ? "photo's GPS position" : "no position"].filter(Boolean).join(" · ");
    el.innerHTML = `<button class="ph-x" aria-label="Close">✕</button>
      ${photos.length > 1 ? '<button class="ph-nav ph-prev" aria-label="Previous">‹</button><button class="ph-nav ph-next" aria-label="Next">›</button>' : ""}
      <figure>${isVideo(p)
        ? `<video src="${esc(p.video)}" poster="${esc(p.url)}" controls autoplay playsinline preload="metadata"></video>`
        : `<img src="${esc(p.url)}" alt="${esc(p.caption || "Photo")}">`}
        <figcaption>
          ${opts.canEdit ? `<input class="ph-cap" maxlength="300" placeholder="Add a caption…" value="${esc(p.caption || "")}">` : p.caption ? `<div class="ph-captxt">${esc(p.caption)}</div>` : ""}
          <div class="ph-meta">${esc(meta)} · ${i + 1}/${photos.length}
            ${p.lat != null && opts.onShow ? ' · <button class="ph-link" data-a="map">Show on map</button>' : ""}
            ${opts.canEdit ? ' · <button class="ph-link ph-del" data-a="del">Delete</button>' : ""}</div>
          ${opts.canEdit && opts.wall ? wallHTML(opts.wall.status(p)) : ""}
          ${opts.canEdit && opts.moves && p.stop ? `<label class="ph-mv">Show in the journey: <select>${opts.moves.map((m) =>
            `<option value="${esc(m.value)}"${m.value === p.slotValue ? " selected" : ""}>${esc(m.label)}</option>`).join("")}</select></label>` : ""}
        </figcaption></figure>`;
    el.querySelector(".ph-x").onclick = close;
    const prev = el.querySelector(".ph-prev"), next = el.querySelector(".ph-next");
    if (prev) { prev.onclick = () => go(-1); next.onclick = () => go(1); }
    el.querySelector("figure").onclick = (e) => e.stopPropagation();
    el.onclick = close;
    const cap = el.querySelector(".ph-cap");
    if (cap) cap.onchange = () => opts.onCaption && opts.onCaption(p, cap.value.trim());
    const del = el.querySelector('[data-a="del"]');
    if (del) del.onclick = async () => {
      if (!window.confirm(isVideo(p) ? "Delete this video? This can't be undone." : "Delete this photo? This can't be undone.")) return;
      await opts.onDelete(p);
      photos.splice(i, 1);
      if (!photos.length) return close();
      i = Math.min(i, photos.length - 1); draw();
    };
    const mv = el.querySelector(".ph-mv select");
    if (mv) mv.onchange = () => opts.onMove && opts.onMove(p, mv.value);
    const sm = el.querySelector('[data-a="map"]');
    if (sm) sm.onclick = () => { close(); opts.onShow(p); };
    if (opts.canEdit && opts.wall) wireWall(el, p, opts.wall, draw);
  }
  document.addEventListener("keydown", key);
  draw();
}
