// Photos of trips. The image files live on our server (server/photos.py, served from /photos/);
// Firestore keeps one small record per photo under its trip:
//   users/{uid}/trips/{tripId}/photos/{photoId}
//   {url, thumb, width, height, takenAt, lat, lon, alt, placed: "gps"|"track"|null, caption, created, bytes}
// Shared trips and journeys show their photos (see firestore.rules).
import * as M from "./model.js?v=202612081905";
import { API_BASE } from "./api-config.js?v=202612081905";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/** Photos of a trip, oldest first. */
export async function load(fb, owner, tripId) {
  const snap = await fb.fs.getDocs(fb.fs.collection(fb.db, "users", owner, "trips", tripId, "photos"));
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
function tripZone(t) {
  const a = M.fromAirport(t);
  if (a && a.tz) return a.tz;
  const s = t.stats;
  if (s.startLat != null) { const n = M.nearestAirport(s.startLat, s.startLon, 400); if (n && n.tz) return n.tz; }
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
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
export function place(trip, points, info) {
  // A local time is read in the time zone of where the photo was taken (its GPS), else where the trip started.
  const here = info.lat != null ? M.nearestAirport(info.lat, info.lon, 400) : null;
  const zone = (here && here.tz) || tripZone(trip);
  let when = info.takenAt ? new Date(info.takenAt) : info.takenLocal ? localToUTC(info.takenLocal, zone) : null;
  if (when && isNaN(when)) when = null;
  const rec = { url: info.url, thumb: info.thumb, width: info.width || null, height: info.height || null, bytes: info.bytes || 0,
    takenAt: when ? M.isoSec(when) : null, caption: "", created: M.isoSec(new Date()), lat: null, lon: null, alt: null, placed: null };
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

export async function remove(ctx, tripId, ids) {
  if (!ids.length) return;
  await call("/photos/delete", await ctx.getToken(), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ids }) });
  const b = ctx.fb.fs.writeBatch(ctx.fb.db);
  for (const id of ids) b.delete(ctx.fb.fs.doc(ctx.fb.db, "users", ctx.uid, "trips", tripId, "photos", id));
  await b.commit();
}

export async function setCaption(ctx, tripId, photo, caption) {
  const { id, ...rec } = photo;
  await ctx.fb.fs.setDoc(ctx.fb.fs.doc(ctx.fb.db, "users", ctx.uid, "trips", tripId, "photos", id), { ...rec, caption });
}

// ---------- Display ----------

export function stripHTML(photos, { canAdd }) {
  if (!photos.length && !canAdd) return "";
  return `<div class="ph-head"><h2>Photos${photos.length ? ` <span class="ph-n">${photos.length}</span>` : ""}</h2>
      ${canAdd ? '<label class="linkbtn ph-add">＋ Add photos<input type="file" accept="image/*,.heic,.heif" multiple hidden></label>' : ""}</div>
    <div class="ph-prog small" hidden></div>
    ${photos.length ? `<div class="ph-grid">${photos.map((p, i) => `<button class="ph-th" data-i="${i}" title="${esc(p.caption || when(p))}">
        <img src="${esc(p.thumb)}" alt="${esc(p.caption || "Photo")}" loading="lazy">${p.lat == null ? "" : '<span class="ph-pin">📍</span>'}</button>`).join("")}</div>`
      : `<div class="small">Add the photos you took on this trip. Each one is placed on the map by its GPS position, or by its time on your track.</div>`}`;
}

const when = (p) => (p.takenAt ? new Date(p.takenAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "");

/** A small round photo marker for Leaflet. */
export function marker(p, onClick) {
  return L.marker([p.lat, p.lon], {
    icon: L.divIcon({ className: "", html: `<div class="ph-mk"><img src="${esc(p.thumb)}" alt=""></div>`, iconSize: [40, 40], iconAnchor: [20, 20] }),
    zIndexOffset: 900, title: p.caption || when(p),
  }).on("click", onClick);
}

/**
 * Full-screen viewer. opts = {canEdit, onCaption(photo, text), onDelete(photo), onShow(photo)}.
 */
export function openViewer(photos, start, opts = {}) {
  let i = start;
  const el = document.createElement("div");
  el.className = "ph-view";
  document.body.appendChild(el);
  document.body.style.overflow = "hidden";
  const close = () => { el.remove(); document.body.style.overflow = ""; document.removeEventListener("keydown", key); };
  const key = (e) => {
    if (e.target.tagName === "INPUT") { if (e.key === "Escape") e.target.blur(); return; }
    if (e.key === "Escape") close();
    if (e.key === "ArrowLeft") go(-1);
    if (e.key === "ArrowRight") go(1);
  };
  const go = (d) => { i = (i + d + photos.length) % photos.length; draw(); };
  function draw() {
    const p = photos[i];
    if (!p) return close();
    const meta = [when(p), p.placed === "track" ? "placed by time on the track" : p.placed === "gps" ? "photo's GPS position" : "no position"].filter(Boolean).join(" · ");
    el.innerHTML = `<button class="ph-x" aria-label="Close">✕</button>
      ${photos.length > 1 ? '<button class="ph-nav ph-prev" aria-label="Previous">‹</button><button class="ph-nav ph-next" aria-label="Next">›</button>' : ""}
      <figure><img src="${esc(p.url)}" alt="${esc(p.caption || "Photo")}">
        <figcaption>
          ${opts.canEdit ? `<input class="ph-cap" maxlength="300" placeholder="Add a caption…" value="${esc(p.caption || "")}">` : p.caption ? `<div class="ph-captxt">${esc(p.caption)}</div>` : ""}
          <div class="ph-meta">${esc(meta)} · ${i + 1}/${photos.length}
            ${p.lat != null && opts.onShow ? ' · <button class="ph-link" data-a="map">Show on map</button>' : ""}
            ${opts.canEdit ? ' · <button class="ph-link ph-del" data-a="del">Delete</button>' : ""}</div>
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
      if (!window.confirm("Delete this photo? This can't be undone.")) return;
      await opts.onDelete(p);
      photos.splice(i, 1);
      if (!photos.length) return close();
      i = Math.min(i, photos.length - 1); draw();
    };
    const sm = el.querySelector('[data-a="map"]');
    if (sm) sm.onclick = () => { close(); opts.onShow(p); };
  }
  document.addEventListener("keydown", key);
  draw();
}
