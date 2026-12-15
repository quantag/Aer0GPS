// AeroGPS journey player: a short animated story of a journey on the map – a cartoon vehicle
// travels each trip's real track, the camera glides between trips, stays drop a pin.
//
// Everything is drawn on one <canvas> by render(t), a pure function of the time t (seconds),
// so the same animation can later be encoded to a video frame by frame.
import * as M from "./model.js?v=202612151456";
import { API_BASE } from "./api-config.js?v=202612151456";

const TILE = 256;
const TILE_URL = (z, x, y) => `https://tile.openstreetmap.org/${z}/${x}/${y}.png`;
const ATTRIBUTION = "© OpenStreetMap contributors";

// ---------- Mercator ----------

const merc = (lat, lon) => {
  const s = Math.sin((Math.max(-85, Math.min(85, lat)) * Math.PI) / 180);
  return [(lon + 180) / 360, 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)];
};
const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);       // easeInOutCubic
const easeOut = (t) => 1 - (1 - t) ** 3;
const easeOutBack = (t) => { const c = 1.4; return 1 + (c + 1) * (t - 1) ** 3 + c * (t - 1) ** 2; };
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const lerp = (a, b, t) => a + (b - a) * t;

// ---------- Tiles ----------

class Tiles {
  constructor(onLoad) { this.cache = new Map(); this.onLoad = onLoad; }
  get(z, x, y) {
    const n = 1 << z;
    if (y < 0 || y >= n) return null;
    x = ((x % n) + n) % n;
    const k = `${z}/${x}/${y}`;
    let e = this.cache.get(k);
    if (!e) {
      const img = new Image();
      img.crossOrigin = "anonymous";          // keeps the canvas exportable to video
      e = { img, ok: false };
      img.onload = () => { e.ok = true; this.onLoad(); };
      img.onerror = () => { e.failed = true; };
      img.src = TILE_URL(z, x, y);
      this.cache.set(k, e);
    }
    return e.ok ? e.img : null;
  }
  /** Resolves when the tiles visible at cam are loaded (or failed), at most after `ms`. */
  ready(cam, W, H, ms = 10000) {
    const tz = clamp(Math.round(cam.z), 0, 18), scale = 2 ** (cam.z - tz), world = TILE * 2 ** tz;
    const cx = cam.mx * world, cy = cam.my * world, waits = [];
    for (let ty = Math.floor((cy - H / 2 / scale) / TILE); ty <= Math.floor((cy + H / 2 / scale) / TILE); ty++)
      for (let tx = Math.floor((cx - W / 2 / scale) / TILE); tx <= Math.floor((cx + W / 2 / scale) / TILE); tx++) {
        if (this.get(tz, tx, ty)) continue;
        const n = 1 << tz, e = this.cache.get(`${tz}/${((tx % n) + n) % n}/${ty}`);
        if (e && !e.failed) waits.push(new Promise((r) => { e.img.addEventListener("load", r, { once: true }); e.img.addEventListener("error", r, { once: true }); }));
      }
    if (!waits.length) return Promise.resolve();
    return Promise.race([Promise.all(waits), new Promise((r) => setTimeout(r, ms))]);
  }
  /** Draws the visible tiles at camera {mx, my, z}; missing tiles fall back to a parent tile. */
  draw(ctx, cam, W, H) {
    const tz = clamp(Math.round(cam.z), 0, 18);
    const scale = 2 ** (cam.z - tz), size = TILE * scale, world = TILE * 2 ** tz;
    const cx = cam.mx * world, cy = cam.my * world;               // camera centre in tile-zoom pixels
    const x0 = Math.floor((cx - W / 2 / scale) / TILE), x1 = Math.floor((cx + W / 2 / scale) / TILE);
    const y0 = Math.floor((cy - H / 2 / scale) / TILE), y1 = Math.floor((cy + H / 2 / scale) / TILE);
    for (let ty = y0; ty <= y1; ty++) for (let tx = x0; tx <= x1; tx++) {
      const sx = W / 2 + (tx * TILE - cx) * scale, sy = H / 2 + (ty * TILE - cy) * scale;
      let img = this.get(tz, tx, ty);
      if (img) { ctx.drawImage(img, sx, sy, size + 0.5, size + 0.5); continue; }
      // Parent tiles (up to 4 levels) while this one loads.
      for (let d = 1; d <= 4 && tz - d >= 0; d++) {
        const f = 2 ** d, px = Math.floor(tx / f), py = Math.floor(ty / f);
        const n = 1 << (tz - d);
        const e = this.cache.get(`${tz - d}/${((px % n) + n) % n}/${py}`);
        if (e && e.ok) {
          const sub = TILE / f, ox = (tx - px * f) * sub, oy = (ty - py * f) * sub;
          ctx.drawImage(e.img, ox, oy, sub, sub, sx, sy, size + 0.5, size + 0.5);
          break;
        }
      }
    }
  }
}

// ---------- Vehicles (drawn pointing east, centred on 0,0, size ~ s) ----------

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
}

export const VEHICLES = {
  car(ctx, s, color) {
    const L = s, W = s * 0.55;
    ctx.fillStyle = "#1b1f2a";                                        // wheels
    for (const [x, y] of [[-L * 0.3, -W / 2], [L * 0.3, -W / 2], [-L * 0.3, W / 2], [L * 0.3, W / 2]]) {
      roundRect(ctx, x - L * 0.11, y - W * 0.12, L * 0.22, W * 0.24, 2); ctx.fill();
    }
    roundRect(ctx, -L / 2, -W / 2, L, W, W * 0.35); ctx.fillStyle = color; ctx.fill();
    ctx.lineWidth = 2; ctx.strokeStyle = "rgba(0,0,0,.35)"; ctx.stroke();
    roundRect(ctx, -L * 0.12, -W * 0.36, L * 0.38, W * 0.72, W * 0.2); ctx.fillStyle = "#cfe7ff"; ctx.fill();   // windscreen + roof
    roundRect(ctx, -L * 0.22, -W * 0.33, L * 0.3, W * 0.66, W * 0.18); ctx.fillStyle = color; ctx.fill();
    ctx.fillStyle = "#fff6b0";                                        // headlights
    ctx.beginPath(); ctx.arc(L * 0.46, -W * 0.3, W * 0.09, 0, 7); ctx.arc(L * 0.46, W * 0.3, W * 0.09, 0, 7); ctx.fill();
  },
  airplane(ctx, s, color) {
    const L = s;
    ctx.fillStyle = "#ffffff"; ctx.strokeStyle = "rgba(0,0,0,.35)"; ctx.lineWidth = 2;
    ctx.beginPath();                                                  // wings
    ctx.moveTo(L * 0.08, 0); ctx.lineTo(-L * 0.12, -L * 0.5); ctx.lineTo(-L * 0.24, -L * 0.5); ctx.lineTo(-L * 0.12, 0);
    ctx.lineTo(-L * 0.24, L * 0.5); ctx.lineTo(-L * 0.12, L * 0.5); ctx.closePath(); ctx.fill(); ctx.stroke();
    ctx.beginPath();                                                  // tail
    ctx.moveTo(-L * 0.36, 0); ctx.lineTo(-L * 0.46, -L * 0.2); ctx.lineTo(-L * 0.52, -L * 0.2); ctx.lineTo(-L * 0.46, 0);
    ctx.lineTo(-L * 0.52, L * 0.2); ctx.lineTo(-L * 0.46, L * 0.2); ctx.closePath(); ctx.fill(); ctx.stroke();
    ctx.beginPath(); ctx.ellipse(0, 0, L * 0.5, L * 0.09, 0, 0, 7); ctx.fill(); ctx.stroke();   // fuselage
    ctx.fillStyle = color;
    ctx.beginPath(); ctx.ellipse(-L * 0.05, 0, L * 0.38, L * 0.035, 0, 0, 7); ctx.fill();      // stripe
    ctx.fillStyle = "#1b1f2a"; ctx.beginPath(); ctx.ellipse(L * 0.4, 0, L * 0.05, L * 0.045, 0, 0, 7); ctx.fill();
  },
  train(ctx, s, color) {
    // Top-down: a locomotive with a rounded nose pulling two carriages.
    const car = s * 0.62, W = s * 0.4, gap = s * 0.05, n = 3;
    const outline = () => { ctx.lineWidth = Math.max(1.5, s * 0.05); ctx.strokeStyle = "rgba(0,0,0,.4)"; ctx.stroke(); };
    const x0 = (n * car + (n - 1) * gap) / 2;
    for (let i = n - 1; i >= 0; i--) {
      const x = x0 - (i + 1) * car - i * gap;                       // i = 0 is the locomotive (front, east)
      if (i < n - 1) { ctx.fillStyle = "#3b4253"; ctx.fillRect(x - gap - 1, -W * 0.18, gap + 2, W * 0.36); }   // coupling
      ctx.beginPath();
      if (i === 0) {                                                // nose
        ctx.moveTo(x, -W / 2); ctx.lineTo(x + car * 0.62, -W / 2);
        ctx.quadraticCurveTo(x + car, -W / 2, x + car, 0); ctx.quadraticCurveTo(x + car, W / 2, x + car * 0.62, W / 2);
        ctx.lineTo(x, W / 2); ctx.closePath();
      } else roundRect(ctx, x, -W / 2, car, W, W * 0.22);
      ctx.fillStyle = color; ctx.fill(); outline();
      ctx.fillStyle = "rgba(255,255,255,.88)";                      // roof stripe
      roundRect(ctx, x + car * 0.1, -W * 0.12, car * (i === 0 ? 0.5 : 0.8), W * 0.24, W * 0.1); ctx.fill();
      if (i === 0) {                                                // windscreen
        ctx.fillStyle = "#cfe7ff";
        ctx.beginPath(); ctx.moveTo(x + car * 0.7, -W * 0.36); ctx.quadraticCurveTo(x + car * 0.95, 0, x + car * 0.7, W * 0.36);
        ctx.lineTo(x + car * 0.64, W * 0.3); ctx.quadraticCurveTo(x + car * 0.84, 0, x + car * 0.64, -W * 0.3); ctx.closePath(); ctx.fill();
      }
    }
    ctx.fillStyle = "#fff6b0";                                      // headlight
    ctx.beginPath(); ctx.arc(x0 - s * 0.03, 0, W * 0.09, 0, 7); ctx.fill();
  },
  bus(ctx, s, color) {
    const L = s * 1.25, W = s * 0.5;
    ctx.fillStyle = "#1b1f2a";                                      // wheels
    for (const x of [-L * 0.32, L * 0.28]) for (const y of [-W / 2, W / 2]) { roundRect(ctx, x - L * 0.07, y - W * 0.1, L * 0.14, W * 0.2, 2); ctx.fill(); }
    roundRect(ctx, -L / 2, -W / 2, L, W, W * 0.22); ctx.fillStyle = color; ctx.fill();
    ctx.lineWidth = Math.max(1.5, s * 0.05); ctx.strokeStyle = "rgba(0,0,0,.4)"; ctx.stroke();
    ctx.fillStyle = "rgba(255,255,255,.9)";                         // roof: AC units
    roundRect(ctx, -L * 0.3, -W * 0.22, L * 0.18, W * 0.44, 3); ctx.fill();
    roundRect(ctx, -L * 0.02, -W * 0.22, L * 0.18, W * 0.44, 3); ctx.fill();
    ctx.fillStyle = "#cfe7ff";                                      // windscreen
    roundRect(ctx, L * 0.36, -W * 0.4, L * 0.1, W * 0.8, 3); ctx.fill();
    ctx.fillStyle = "#fff6b0";
    ctx.beginPath(); ctx.arc(L * 0.49, -W * 0.33, W * 0.07, 0, 7); ctx.arc(L * 0.49, W * 0.33, W * 0.07, 0, 7); ctx.fill();
  },
  bike(ctx, s, color) {
    const L = s * 0.85;
    ctx.strokeStyle = "#1b1f2a"; ctx.lineWidth = s * 0.09; ctx.lineCap = "round";
    ctx.beginPath(); ctx.moveTo(-L / 2, 0); ctx.lineTo(L / 2, 0); ctx.stroke();
    ctx.lineWidth = s * 0.06; ctx.beginPath(); ctx.moveTo(L * 0.3, -L * 0.25); ctx.lineTo(L * 0.3, L * 0.25); ctx.stroke();
    ctx.fillStyle = color; ctx.beginPath(); ctx.ellipse(-L * 0.05, 0, L * 0.22, L * 0.2, 0, 0, 7); ctx.fill();
    ctx.lineWidth = 2; ctx.strokeStyle = "rgba(0,0,0,.35)"; ctx.stroke();
    ctx.fillStyle = "#f2c79a"; ctx.beginPath(); ctx.arc(L * 0.08, 0, L * 0.11, 0, 7); ctx.fill(); ctx.stroke();
  },
  foot(ctx, s, color, t) {
    const L = s * 0.7, step = Math.sin(t * 14) * L * 0.18;
    ctx.fillStyle = "#1b1f2a";
    ctx.beginPath(); ctx.ellipse(step, -L * 0.16, L * 0.13, L * 0.08, 0, 0, 7); ctx.ellipse(-step, L * 0.16, L * 0.13, L * 0.08, 0, 0, 7); ctx.fill();
    ctx.fillStyle = color; ctx.beginPath(); ctx.ellipse(0, 0, L * 0.2, L * 0.38, 0, 0, 7); ctx.fill();
    ctx.lineWidth = 2; ctx.strokeStyle = "rgba(0,0,0,.35)"; ctx.stroke();
    ctx.fillStyle = "#f2c79a"; ctx.beginPath(); ctx.arc(L * 0.02, 0, L * 0.17, 0, 7); ctx.fill(); ctx.stroke();
  },
  ski(ctx, s, color, t) {
    // A skier from above: two skis, poles, the jacket in the trip colour, a helmet.
    const L = s * 0.95, carve = Math.sin(t * 6) * 0.12;
    ctx.save(); ctx.rotate(carve);
    ctx.strokeStyle = "#1b1f2a"; ctx.lineCap = "round"; ctx.lineWidth = s * 0.07;
    for (const y of [-L * 0.1, L * 0.1]) { ctx.beginPath(); ctx.moveTo(-L * 0.5, y); ctx.lineTo(L * 0.5, y); ctx.stroke(); }
    ctx.lineWidth = s * 0.025; ctx.strokeStyle = "#555";
    ctx.beginPath(); ctx.moveTo(L * 0.05, -L * 0.2); ctx.lineTo(-L * 0.3, -L * 0.3); ctx.moveTo(L * 0.05, L * 0.2); ctx.lineTo(-L * 0.3, L * 0.3); ctx.stroke();
    ctx.fillStyle = color; ctx.beginPath(); ctx.ellipse(-L * 0.02, 0, L * 0.16, L * 0.22, 0, 0, 7); ctx.fill();
    ctx.lineWidth = 2; ctx.strokeStyle = "rgba(0,0,0,.35)"; ctx.stroke();
    ctx.fillStyle = "#e5372b"; ctx.beginPath(); ctx.arc(L * 0.06, 0, L * 0.1, 0, 7); ctx.fill(); ctx.stroke();
    ctx.restore();
  },
  ship(ctx, s, color) {
    const L = s * 1.2, W = s * 0.42;
    ctx.beginPath(); ctx.moveTo(L / 2, 0); ctx.quadraticCurveTo(L * 0.25, -W / 2, -L / 2, -W / 2);
    ctx.lineTo(-L / 2, W / 2); ctx.quadraticCurveTo(L * 0.25, W / 2, L / 2, 0); ctx.closePath();
    ctx.fillStyle = "#ffffff"; ctx.fill(); ctx.lineWidth = 2; ctx.strokeStyle = "rgba(0,0,0,.35)"; ctx.stroke();
    roundRect(ctx, -L * 0.3, -W * 0.28, L * 0.42, W * 0.56, 4); ctx.fillStyle = color; ctx.fill();
    ctx.fillStyle = "#e5372b"; ctx.beginPath(); ctx.arc(-L * 0.1, 0, W * 0.16, 0, 7); ctx.fill();
  },
};

// ---------- Layout ----------

/**
 * Safe area for TikTok / Reels / Shorts on phones: the 9:16 video is zoomed to fill taller
 * screens (≈ 9 % cut off left and right), and the app's own controls cover the top (status bar,
 * search), the right (like / comment buttons) and the bottom (caption, music). Cards and the
 * route are kept inside the rest. Fractions of the video size.
 */
const SAFE = { top: 0.135, bottom: 0.25, left: 0.1, right: 0.1, rightButtons: 0.2 };
const layout = (W, H) => {
  const s = Math.min(W, H) / 440;                                 // UI scale (1 at 440 px wide)
  const L = { s, top: H * SAFE.top, bottom: H * SAFE.bottom, left: W * SAFE.left, right: W * SAFE.right,
              rightButtons: W * SAFE.rightButtons };
  L.topCardH = 64 * s; L.legCardH = 72 * s;
  L.padTop = L.top + L.topCardH + 24 * s;                          // route stays clear of the cards
  L.padBottom = L.bottom + L.legCardH + 22 * s;
  L.padX = L.left + 18 * s;
  L.padRight = L.rightButtons + 6 * s;
  return L;
};

// ---------- Story ----------

/**
 * trips: trips in order, each with .points loaded. Returns {duration, render(ctx, W, H, t)}.
 */
export function buildStory(title, trips, opts = {}) {
  const legs = trips.map((t) => {
    // Track in Mercator, downsampled, with cumulative length.
    const pts = (t.points || []).filter((p) => p.hAcc >= 0 && p.hAcc <= 1000);
    const step = Math.max(1, Math.floor(pts.length / 1500));
    const line = [], times = [];
    for (let i = 0; i < pts.length; i += step) { line.push(merc(pts[i].lat, pts[i].lon)); times.push(pts[i].t); }
    if (pts.length && (pts.length - 1) % step) { line.push(merc(pts.at(-1).lat, pts.at(-1).lon)); times.push(pts.at(-1).t); }
    if (line.length < 2) {                                   // no track: straight line between airports
      const a = M.fromAirport(t), b = M.toAirport(t);
      if (a && b) { line.length = 0; times.length = 0; for (const [la, lo] of M.greatCircle([a.lat, a.lon], [b.lat, b.lon], 48)) line.push(merc(la, lo)); }
    }
    const cum = [0];
    for (let i = 1; i < line.length; i++) cum.push(cum[i - 1] + Math.hypot(line[i][0] - line[i - 1][0], line[i][1] - line[i - 1][1]));
    const km = (t.stats.distance || 0) / 1000;
    const from = (M.fromAirport(t) && (M.fromAirport(t).city || M.fromAirport(t).name)) || t.from;
    const to = (M.toAirport(t) && (M.toAirport(t).city || M.toAirport(t).name)) || t.to;
    return {
      t, line, times, cum, len: cum.at(-1) || 0, km, color: M.KINDS[t.kind].color, vehicle: vehicleOf(t),
      label: `${vehicleOf(t) === "bus" ? "🚌" : M.KINDS[t.kind].emoji} ${from && to ? `${from} → ${to}` : M.route(t)}`,
      sub: [M.dateText(M.tripDate(t)), km >= 1 ? `${M.group(km)} km` : null].filter(Boolean).join(" · "),
    };
  }).filter((l) => l.line.length >= 2);

  const st = { km: 0, countries: new Set(), start: null, end: null };
  for (const l of legs) {
    st.km += l.km;
    for (const a of [M.fromAirport(l.t), M.toAirport(l.t)]) if (a && a.country) st.countries.add(a.country);
    const a = M.tripDate(l.t), b = l.t.stats.lastFix || a;
    if (!st.start || a < st.start) st.start = a;
    if (!st.end || b > st.end) st.end = b;
  }
  const days = st.start ? Math.round((Date.UTC(st.end.getFullYear(), st.end.getMonth(), st.end.getDate()) -
    Date.UTC(st.start.getFullYear(), st.start.getMonth(), st.start.getDate())) / 86400000) + 1 : 0;

  const bounds = (lines) => {
    let a = [Infinity, Infinity], b = [-Infinity, -Infinity];
    for (const ln of lines) for (const p of ln) { a = [Math.min(a[0], p[0]), Math.min(a[1], p[1])]; b = [Math.max(b[0], p[0]), Math.max(b[1], p[1])]; }
    return [a, b];
  };
  const camFor = ([a, b], W, H) => {
    const L = layout(W, H);
    const dx = Math.max(b[0] - a[0], 1e-6), dy = Math.max(b[1] - a[1], 1e-6);
    const z = Math.log2(Math.min((W - L.padX - L.padRight) / (dx * TILE), (H - L.padTop - L.padBottom) / (dy * TILE)));
    const cz = clamp(z, 2, 15);
    // Centre shifted so the route sits in the free area between the cards and the side controls.
    const world = TILE * 2 ** cz;
    const shiftY = (L.padTop - L.padBottom) / 2 / world, shiftX = (L.padX - L.padRight) / 2 / world;
    return { mx: (a[0] + b[0]) / 2 - shiftX, my: (a[1] + b[1]) / 2 - shiftY, z: cz };
  };
  const allBounds = bounds(legs.map((l) => l.line));

  // Photos: where along its trip each one was taken (fraction of the track). By time on the
  // track when it was taken during the trip, else by the nearest point to its position;
  // photos taken after the trip ended show at its end (with the stay that follows).
  const images = opts.images || new Map();
  const clips = opts.clips || new Map();          // video url → <video> (short clips play like live photos)
  const shown = [];
  if (opts.photos) {
    for (const l of legs) {
      l.photos = [];
      l.stopPhotos = [];                                   // taken after this trip, before the next one
      for (const ph of l.t.photos || []) {
        const img = images.get(ph.url);
        if (!img || !img.naturalWidth) continue;
        const clip = ph.kind === "video" ? clips.get(ph.video) : null;
        const media = clip ? { clip, clipLen: Math.min(CLIP_SECONDS, clip.duration || ph.duration || CLIP_SECONDS) } : {};
        if (ph.stop === "after") { l.stopPhotos.push({ ph, img, ...media, f: 1, when: Date.parse(ph.takenAt || ph.created) || 0 }); continue; }
        if (ph.stop === "before") { l.photos.push({ ph, img, ...media, f: 0 }); continue; }
        const when = ph.takenAt ? Date.parse(ph.takenAt) / 1000 : NaN;
        let f = null;
        if (l.times.length && !isNaN(when) && when >= l.times[0] && when <= l.times.at(-1)) {
          let lo = 0, hi = l.times.length - 1;
          while (lo < hi) { const m = (lo + hi) >> 1; if (l.times[m] < when) lo = m + 1; else hi = m; }
          f = l.len ? l.cum[lo] / l.len : 0;
        } else if (ph.lat != null) {
          const q = merc(ph.lat, ph.lon);
          let best = 0, bd = Infinity;
          l.line.forEach((p, k) => { const d = (p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2; if (d < bd) { bd = d; best = k; } });
          f = l.len ? l.cum[best] / l.len : 0;
        } else if (!isNaN(when)) f = l.times.length && when < l.times[0] ? 0 : 1;
        if (f != null) l.photos.push({ ph, img, ...media, f: clamp(f, 0, 1) });
      }
      l.photos.sort((a, b) => a.f - b.f);
      l.stopPhotos.sort((a, b) => a.when - b.when);
      shown.push(...l.photos, ...l.stopPhotos);
    }
    // At most MAX_PHOTOS in the whole story, spread evenly.
    const MAX_PHOTOS = 14;
    if (shown.length > MAX_PHOTOS) {
      const keep = new Set(Array.from({ length: MAX_PHOTOS }, (_, k) => shown[Math.round((k * (shown.length - 1)) / (MAX_PHOTOS - 1))]));
      for (const l of legs) { l.photos = l.photos.filter((x) => keep.has(x)); l.stopPhotos = l.stopPhotos.filter((x) => keep.has(x)); }
    }
  }
  const PHOTO_HOLD = 2.3;
  // A clip plays between the pop-in and the fade-out of its polaroid.
  const holdOf = (x) => (x.clip ? x.clipLen / 0.7 : PHOTO_HOLD);

  // Timeline: [{type, start, end, ...}]
  const seq = [];
  let T = 0;
  const add = (type, dur, extra = {}) => { seq.push({ type, start: T, end: T + dur, ...extra }); T += dur; };
  add("intro", 2.4);
  legs.forEach((l, i) => {
    add("fly", i ? 1.3 : 1.5, { leg: i });
    const total = clamp(2.2 + Math.log10(1 + l.km) * 1.1, 2.6, 6.5);
    let f0 = 0;
    for (const x of l.photos || []) {                    // travel to each photo, stop, show it
      if (x.f > f0 + 0.02) add("travel", Math.max(0.6, total * (x.f - f0)), { leg: i, f0, f1: x.f });
      f0 = Math.max(f0, x.f);
      add("photo", holdOf(x), { leg: i, f: f0, photo: x });
    }
    if (f0 < 0.999) add("travel", Math.max(0.6, total * (1 - f0)), { leg: i, f0, f1: 1 });
    const next = legs[i + 1];
    const stops = l.stopPhotos || [];
    if (next) {
      const gap = (M.tripDate(next.t) - (l.t.stats.lastFix || M.tripDate(l.t))) / 1000;
      if (gap >= 3 * 3600) {
        const a = M.toAirport(l.t);
        add("stay", 1.5, { leg: i, place: (a && (a.city || a.name)) || l.t.to || M.fromAirport(next.t)?.city || next.t.from || "", gap });
      } else if (!stops.length) add("pause", 0.35, { leg: i });
    }
    for (const x of stops) add("photo", holdOf(x), { leg: i, f: 1, photo: x });   // at the destination
  });
  // Keep the story short (about 40 s plus the photos, good for TikTok/Reels): squeeze the
  // middle part, but never the photos.
  const photoTime = seq.filter((x) => x.type === "photo").reduce((a, x) => a + (x.end - x.start), 0);
  const budget = 40 - 2.4, moving = T - 2.4 - photoTime;
  if (moving > budget) {
    const k = budget / moving;
    T = 2.4;
    for (const x of seq.slice(1)) { const d = (x.end - x.start) * (x.type === "photo" ? 1 : k); x.start = T; x.end = T + d; T += d; }
  }
  add("outroFly", 1.6);
  add("outro", 3.6);
  const duration = T;

  const stayText = (s) => (s < 86400 ? `${Math.round(s / 3600)}h` : `${Math.floor(s / 86400)} day${s >= 172800 ? "s" : ""}${Math.round((s % 86400) / 3600) ? ` ${Math.round((s % 86400) / 3600)}h` : ""}`);

  const pointAt = (l, f) => {
    const d = f * l.len;
    let lo = 0, hi = l.cum.length - 1;
    while (lo < hi) { const m = (lo + hi) >> 1; if (l.cum[m] < d) lo = m + 1; else hi = m; }
    const i = Math.max(1, lo), a = l.line[i - 1], b = l.line[i];
    const seg = l.cum[i] - l.cum[i - 1] || 1, k = clamp((d - l.cum[i - 1]) / seg, 0, 1);
    return { p: [lerp(a[0], b[0], k), lerp(a[1], b[1], k)], i };
  };

  function cameraAt(W, H, t) {
    const camAll = camFor(allBounds, W, H);
    const legCam = (i) => camFor(bounds([legs[i].line]), W, H);
    const seg = seq.find((x) => t < x.end) || seq.at(-1);
    const u = clamp((t - seg.start) / (seg.end - seg.start), 0, 1);
    let cam = camAll;
    const flyCam = (A, B, k) => {
      const e = ease(k);
      const zOut = Math.min(A.z, B.z) - clamp(Math.hypot(A.mx - B.mx, A.my - B.my) * 2 ** Math.min(A.z, B.z) * 1.5, 0, 2.5);
      const z = (1 - e) ** 2 * A.z + 2 * e * (1 - e) * zOut + e * e * B.z;
      return { mx: lerp(A.mx, B.mx, e), my: lerp(A.my, B.my, e), z };
    };
    if (seg.type === "fly") cam = flyCam(seg.leg ? legCam(seg.leg - 1) : camAll, legCam(seg.leg), u);
    else if (seg.type === "travel" || seg.type === "photo" || seg.type === "stay" || seg.type === "pause") cam = legCam(seg.leg);
    else if (seg.type === "outroFly") cam = flyCam(legs.length ? legCam(legs.length - 1) : camAll, camAll, u);
    return cam;
  }

  function render(ctx, W, H, t, tiles) {
    const L = layout(W, H), s = L.s;
    const seg = seq.find((x) => t < x.end) || seq.at(-1);
    const u = clamp((t - seg.start) / (seg.end - seg.start), 0, 1);
    const cam = cameraAt(W, H, t);

    // Map
    ctx.fillStyle = "#aad3df"; ctx.fillRect(0, 0, W, H);
    tiles.draw(ctx, cam, W, H);
    const world = TILE * 2 ** cam.z;
    const toS = (p) => [W / 2 + (p[0] - cam.mx) * world, H / 2 + (p[1] - cam.my) * world];

    // Trails
    const curLeg = seg.leg ?? (seg.type.startsWith("outro") ? legs.length : -1);
    const travelling = seg.type === "travel" || seg.type === "photo";
    const frac = seg.type === "travel" ? lerp(seg.f0 ?? 0, seg.f1 ?? 1, ease(u)) : seg.type === "photo" ? seg.f : seg.type === "fly" ? 0 : 1;
    ctx.lineCap = "round"; ctx.lineJoin = "round";
    const stroke = (l, upto, width, color, alpha = 1) => {
      ctx.beginPath();
      const n = upto == null ? l.line.length : upto.i;
      for (let k = 0; k < n; k++) { const [x, y] = toS(l.line[k]); k ? ctx.lineTo(x, y) : ctx.moveTo(x, y); }
      if (upto) { const [x, y] = toS(upto.p); ctx.lineTo(x, y); }
      ctx.globalAlpha = alpha; ctx.lineWidth = width; ctx.strokeStyle = color; ctx.stroke(); ctx.globalAlpha = 1;
    };
    legs.forEach((l, i) => {
      if (i > curLeg || (i === curLeg && seg.type === "fly")) {         // still ahead: faint dashed
        ctx.setLineDash([4 * s, 6 * s]); stroke(l, null, 2.2 * s, "#1b1f2a", 0.28); ctx.setLineDash([]);
        return;
      }
      const upto = i === curLeg && travelling ? pointAt(l, frac) : null;
      stroke(l, upto, 7.5 * s, "#ffffff", 0.9);
      stroke(l, upto, 4.2 * s, l.color);
    });

    // Stay pin
    if (seg.type === "stay") {
      const l = legs[seg.leg], [x, y] = toS(l.line.at(-1)), k = easeOut(Math.min(1, u * 3));
      ctx.save(); ctx.translate(x, y - (1 - k) * 30 * s);
      ctx.fillStyle = "#e5372b"; ctx.strokeStyle = "#fff"; ctx.lineWidth = 2.5 * s;
      ctx.beginPath(); ctx.arc(0, -22 * s, 10 * s, Math.PI * 0.85, Math.PI * 0.15); ctx.lineTo(0, 0); ctx.closePath(); ctx.fill(); ctx.stroke();
      ctx.fillStyle = "#fff"; ctx.beginPath(); ctx.arc(0, -22 * s, 3.8 * s, 0, 7); ctx.fill();
      ctx.restore();
      bubble(ctx, x, y - 44 * s, `🛏 ${seg.place ? `${seg.place} · ` : ""}${stayText(seg.gap)}`, s, k);
    }

    // Vehicle
    if (curLeg >= 0 && curLeg < legs.length && seg.type !== "fly") {
      const l = legs[curLeg], at = pointAt(l, frac);
      const ahead = pointAt(l, clamp(frac + 0.015, 0, 1)), behind = pointAt(l, clamp(frac - 0.015, 0, 1));
      const [ax, ay] = toS(ahead.p), [bx, by] = toS(behind.p);
      const ang = Math.hypot(ax - bx, ay - by) > 0.5 ? Math.atan2(ay - by, ax - bx) : (l.ang ?? 0);
      l.ang = ang;
      drawVehicle(ctx, l.vehicle, toS(at.p), ang, s, l.color, t, travelling ? Math.sin(Math.PI * frac) : 0);
    }

    // Cards
    const alpha = seg.type === "intro" ? 1 : 0.92;
    const topW = W - L.left - L.right;
    card(ctx, L.left, L.top, topW, L.topCardH, s, alpha, (x, y) => {
      text(ctx, title, x, y + 27 * s, 19 * s, "700", "#111d36", topW - 32 * s);
      const sub = st.start ? `${M.dateText(st.start)} – ${M.dateText(st.end)} · ${days} day${days > 1 ? "s" : ""}` : "";
      text(ctx, sub, x, y + 49 * s, 12.5 * s, "500", "#56627f", topW - 32 * s);
    });
    // Map credit, just under the top card (the bottom of the video is covered by captions).
    ctx.textAlign = "right";
    halo(ctx, ATTRIBUTION, W - L.right - 4 * s, L.top + L.topCardH + 15 * s, 9.5 * s, "rgba(17,29,54,.75)");
    ctx.textAlign = "left";
    if (curLeg >= 0 && curLeg < legs.length) {
      const l = legs[curLeg], k = seg.type === "fly" ? easeOut(u) : 1;
      const legW = W - L.left - L.rightButtons;
      card(ctx, L.left, H - L.bottom - L.legCardH + (1 - k) * 30 * s, legW, L.legCardH, s, k, (x, y) => {
        ctx.fillStyle = l.color; roundRect(ctx, x - 4 * s, y + 12 * s, 4 * s, L.legCardH - 24 * s, 2 * s); ctx.fill();
        text(ctx, l.label, x + 8 * s, y + 31 * s, 17 * s, "700", "#111d36", legW - 40 * s);
        text(ctx, `${l.sub}  ·  ${curLeg + 1}/${legs.length}`, x + 8 * s, y + 53 * s, 12.5 * s, "500", "#56627f", legW - 40 * s);
      });
    }
    if (seg.type === "intro") {
      const k = easeOut(clamp(u * 2, 0, 1));
      centerCard(ctx, W, H, L, k, ["🧭", title, `${legs.length} trip${legs.length > 1 ? "s" : ""}`]);
    }
    if (seg.type === "outro") {
      const k = easeOut(clamp(u * 2.5, 0, 1));
      centerCard(ctx, W, H, L, k, ["🧭", `${M.group(st.km)} km`,
        `${legs.length} trip${legs.length > 1 ? "s" : ""} · ${days} day${days > 1 ? "s" : ""}` +
        (st.countries.size ? ` · ${st.countries.size} countr${st.countries.size > 1 ? "ies" : "y"}` : "")]);
    }
    if (seg.type === "photo") drawPhoto(ctx, W, H, L, seg.photo, u);

    // Brand, under the trip card (still in the free area).
    halo(ctx, "AeroGPS · aerogps.site", L.left + 4 * s, H - L.bottom + 16 * s, 11 * s, "rgba(17,29,54,.85)", "700");
  }

  /** The clip playing at time t: {el, time} (time in the clip), or null. */
  function clipAt(t) {
    const seg = seq.find((x) => t < x.end) || seq.at(-1);
    if (!seg || seg.type !== "photo" || !seg.photo.clip) return null;
    const u = clamp((t - seg.start) / (seg.end - seg.start), 0, 1);
    return { el: seg.photo.clip, time: clipTime(seg.photo, u) };
  }
  /** Before drawing frame t of an export: the clip shows exactly the right frame. */
  async function prepareFrame(t) {
    const c = clipAt(t);
    if (!c || Math.abs(c.el.currentTime - c.time) < 0.001) return;
    await new Promise((res) => {
      const done = () => { c.el.removeEventListener("seeked", done); res(); };
      c.el.addEventListener("seeked", done);
      c.el.currentTime = c.time;
      setTimeout(done, 1500);
    });
  }
  const clips_ = [...new Set(seq.filter((x) => x.type === "photo" && x.photo.clip).map((x) => x.photo.clip))];
  return { duration, render, cameraAt, seq, empty: !legs.length, clipAt, prepareFrame, clips: clips_,
    photoCount: seq.filter((x) => x.type === "photo").length };
}

// ---------- Drawing helpers ----------

const FONT = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, "Apple Color Emoji", "Segoe UI Emoji", sans-serif';

function text(ctx, str, x, y, size, weight, color, maxW) {
  ctx.font = `${weight} ${size}px ${FONT}`;
  ctx.fillStyle = color;
  let s = String(str);
  if (maxW && ctx.measureText(s).width > maxW) {
    while (s.length > 1 && ctx.measureText(s + "…").width > maxW) s = s.slice(0, -1);
    s += "…";
  }
  ctx.fillText(s, x, y);
}

function card(ctx, x, y, w, h, s, alpha, body) {
  if (alpha <= 0) return;
  ctx.save(); ctx.globalAlpha = alpha;
  ctx.shadowColor = "rgba(10,24,58,.25)"; ctx.shadowBlur = 14 * s; ctx.shadowOffsetY = 3 * s;
  roundRect(ctx, x, y, w, h, 14 * s); ctx.fillStyle = "rgba(255,255,255,.96)"; ctx.fill();
  ctx.restore();
  ctx.save(); ctx.globalAlpha = alpha; body(x + 16 * s, y); ctx.restore();
}

/** A photo popping up as a polaroid in the free area, with caption and time. u: 0…1 of its hold. */
const CLIP_SECONDS = 3;
/** Time in the clip at fraction u of its photo segment (plays from 15 % to 85 %). */
const clipTime = (x, u) => clamp((u - 0.15) / 0.7, 0, 1) * Math.max(0, x.clipLen - 0.05);

function drawPhoto(ctx, W, H, L, x, u) {
  const s = L.s, ph = x.ph;
  const live = x.clip && x.clip.readyState >= 2 && x.clip.videoWidth;
  const img = live ? x.clip : x.img;
  const k = u < 0.18 ? easeOutBack(u / 0.18) : u > 0.86 ? 1 - ease((u - 0.86) / 0.14) : 1;
  if (k <= 0) return;
  const free = W - L.left - L.rightButtons, top = L.top + L.topCardH + 18 * s, bottom = H - L.bottom - L.legCardH - 18 * s;
  const maxW = free * 0.86, maxH = (bottom - top) * 0.9;
  const cap = ph.caption || "";
  const when = ph.takenAt ? new Date(ph.takenAt).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "";
  const pad = 10 * s, capH = (cap ? 46 : 30) * s;
  const ar = live ? x.clip.videoWidth / x.clip.videoHeight : img.naturalWidth / img.naturalHeight;
  let iw = maxW - 2 * pad, ih = iw / ar;
  if (ih > maxH - pad - capH) { ih = maxH - pad - capH; iw = ih * ar; }
  const cw = iw + 2 * pad, ch = ih + pad + capH;
  const cx = L.left + free / 2, cy = (top + bottom) / 2;
  ctx.save();
  ctx.globalAlpha = Math.min(1, k * 1.4);
  ctx.translate(cx, cy);
  ctx.rotate(((ph.id ? ph.id.charCodeAt(0) % 7 : 3) - 3) * 0.012);           // a slight, stable tilt
  ctx.scale(0.6 + 0.4 * k, 0.6 + 0.4 * k);
  ctx.shadowColor = "rgba(0,0,0,.35)"; ctx.shadowBlur = 24 * s; ctx.shadowOffsetY = 8 * s;
  ctx.fillStyle = "#fff"; roundRect(ctx, -cw / 2, -ch / 2, cw, ch, 6 * s); ctx.fill();
  ctx.shadowColor = "transparent";
  ctx.drawImage(img, -iw / 2, -ch / 2 + pad, iw, ih);
  ctx.textAlign = "center";
  const ty = -ch / 2 + pad + ih;
  const icon = x.clip ? "🎬" : "📷";
  if (cap) {
    text(ctx, cap, 0, ty + 22 * s, 15 * s, "700", "#111d36", cw - 24 * s);
    text(ctx, `${icon} ${when}`, 0, ty + 39 * s, 11 * s, "500", "#56627f", cw - 24 * s);
  } else text(ctx, `${icon} ${when}`, 0, ty + 20 * s, 12 * s, "600", "#56627f", cw - 24 * s);
  ctx.textAlign = "left";
  ctx.restore();
}

function halo(ctx, str, x, y, size, color, weight = "600") {
  ctx.save();
  ctx.font = `${weight} ${size}px ${FONT}`;
  ctx.lineWidth = size * 0.35; ctx.strokeStyle = "rgba(255,255,255,.85)"; ctx.lineJoin = "round";
  ctx.strokeText(str, x, y);
  ctx.fillStyle = color; ctx.fillText(str, x, y);
  ctx.restore();
}

function centerCard(ctx, W, H, L, k, [icon, big, small]) {
  if (k <= 0) return;
  const s = L.s;
  ctx.save(); ctx.globalAlpha = k;
  ctx.fillStyle = "rgba(10,24,58,.35)"; ctx.fillRect(0, 0, W, H);
  // Centred in the free area (between the top and bottom controls, clear of the side crop).
  const free = W - L.left - L.rightButtons;                       // clear of the like / comment buttons
  const w = Math.min(free - 8 * s, 300 * s), h = 150 * s, x = L.left + (free - w) / 2, cx = x + w / 2;
  const midY = (L.top + (H - L.bottom)) / 2;
  const y = midY - h / 2 + (1 - k) * 20 * s;
  ctx.shadowColor = "rgba(0,0,0,.3)"; ctx.shadowBlur = 24 * s;
  roundRect(ctx, x, y, w, h, 20 * s); ctx.fillStyle = "#ffffff"; ctx.fill(); ctx.shadowBlur = 0;
  ctx.textAlign = "center";
  text(ctx, icon, cx, y + 44 * s, 30 * s, "400", "#111d36");
  text(ctx, big, cx, y + 90 * s, 26 * s, "800", "#111d36", w - 32 * s);
  text(ctx, small, cx, y + 120 * s, 14 * s, "500", "#56627f", w - 32 * s);
  ctx.textAlign = "left"; ctx.restore();
}

function bubble(ctx, x, y, str, s, k) {
  ctx.save(); ctx.globalAlpha = k;
  ctx.font = `600 ${13 * s}px ${FONT}`;
  const w = ctx.measureText(str).width + 20 * s, h = 28 * s;
  ctx.shadowColor = "rgba(0,0,0,.25)"; ctx.shadowBlur = 8 * s;
  roundRect(ctx, x - w / 2, y - h, w, h, 14 * s); ctx.fillStyle = "#fff"; ctx.fill(); ctx.shadowBlur = 0;
  ctx.fillStyle = "#111d36"; ctx.textAlign = "center"; ctx.fillText(str, x, y - 9 * s); ctx.textAlign = "left";
  ctx.restore();
}

/** The drawing for a trip: its kind, or a bus for car trips whose vehicle is a bus / coach. */
export function vehicleOf(trip) {
  if (trip.kind === "bus") return "bus";
  if (trip.kind === "car" && /bus\b|\bcoach\b|автобус/i.test(trip.vehicle || "")) return "bus";
  return trip.kind;
}

function drawVehicle(ctx, kind, [x, y], ang, s, color, t, air) {
  const size = 40 * s;
  const draw = VEHICLES[kind] || VEHICLES.car;
  if (kind === "bus") color = "#f5a623";                       // buses are yellow, whatever the trip colour
  const lift = kind === "airplane" ? air * 26 * s : 0;
  const bounce = kind === "car" || kind === "bus" || kind === "bike" ? Math.abs(Math.sin(t * 18)) * 1.6 * s : 0;
  const scale = kind === "airplane" ? 1 + air * 0.35 : 1;
  // Shadow
  ctx.save(); ctx.translate(x + lift * 0.35, y + lift * 0.5); ctx.rotate(ang);
  ctx.globalAlpha = kind === "airplane" ? 0.25 - air * 0.1 : 0.3; ctx.fillStyle = "#000";
  ctx.beginPath(); ctx.ellipse(0, 0, size * 0.5 * scale, size * (kind === "airplane" ? 0.45 : 0.3) * scale, 0, 0, 7); ctx.fill();
  ctx.restore();
  // Vehicle
  ctx.save(); ctx.translate(x, y - lift - bounce); ctx.rotate(ang); ctx.scale(scale, scale);
  draw(ctx, size, color, t);
  ctx.restore();
}

// ---------- Video export (MP4, H.264, via WebCodecs) ----------

export const canMakeVideo = () => typeof window.VideoEncoder === "function" && typeof window.VideoFrame === "function";

/**
 * Renders the story frame by frame into an MP4 (1080×1920, 30 fps). Waits for the map tiles of
 * every frame, so the video never shows half-loaded maps. Returns a Blob.
 */
// ---------- Music ----------

/** Reads an audio file (MP3, M4A, AAC, WAV…) chosen by the user. Stays in the browser. */
export async function loadMusic(file) {
  const ctx = new (window.AudioContext || window.webkitAudioContext)();
  try {
    const buffer = await ctx.decodeAudioData(await file.arrayBuffer());
    return { buffer, file, name: file.name.replace(/\.[a-z0-9]+$/i, "") };
  } finally { ctx.close && ctx.close(); }
}

const FADE_IN = 0.4, FADE_OUT = 2.0;

/** The music as it sounds in the video: looped to the length, faded in and out. */
async function renderMusic(music, duration, sampleRate = 48000) {
  const len = Math.ceil(duration * sampleRate);
  const off = new OfflineAudioContext(2, len, sampleRate);
  const src = off.createBufferSource();
  src.buffer = music.buffer;
  src.loop = music.buffer.duration < duration;
  const gain = off.createGain();
  gain.gain.setValueAtTime(0, 0);
  gain.gain.linearRampToValueAtTime(1, FADE_IN);
  gain.gain.setValueAtTime(1, Math.max(FADE_IN, duration - FADE_OUT));
  gain.gain.linearRampToValueAtTime(0, duration);
  src.connect(gain).connect(off.destination);
  src.start(0);
  return off.startRendering();
}

// Safari and every iPhone browser (WebKit): their AAC output doesn't always play everywhere.
const WEBKIT = /AppleWebKit/.test(navigator.userAgent) && !/Chrome\/|Edg\//.test(navigator.userAgent);

/** AAC (plays on every phone and in every app). Opus in MP4 is silent on iPhones, so it isn't used. */
async function audioConfig(sampleRate) {
  if (WEBKIT || typeof AudioEncoder === "undefined") return null;
  const c = { codec: "mp4a.40.2", sampleRate, numberOfChannels: 2, bitrate: 192_000 };
  try { if ((await AudioEncoder.isConfigSupported(c)).supported) return { config: c, muxCodec: "aac" }; } catch { /* no */ }
  return null;
}

/** 16-bit stereo WAV of an AudioBuffer. */
function wav(buf) {
  const n = buf.length, out = new DataView(new ArrayBuffer(44 + n * 4));
  const str = (o, t) => { for (let i = 0; i < t.length; i++) out.setUint8(o + i, t.charCodeAt(i)); };
  str(0, "RIFF"); out.setUint32(4, 36 + n * 4, true); str(8, "WAVE"); str(12, "fmt ");
  out.setUint32(16, 16, true); out.setUint16(20, 1, true); out.setUint16(22, 2, true);
  out.setUint32(24, buf.sampleRate, true); out.setUint32(28, buf.sampleRate * 4, true);
  out.setUint16(32, 4, true); out.setUint16(34, 16, true); str(36, "data"); out.setUint32(40, n * 4, true);
  const L = buf.getChannelData(0), R = buf.getChannelData(buf.numberOfChannels > 1 ? 1 : 0);
  for (let i = 0, o = 44; i < n; i++, o += 4) {
    out.setInt16(o, Math.max(-1, Math.min(1, L[i])) * 0x7fff, true);
    out.setInt16(o + 2, Math.max(-1, Math.min(1, R[i])) * 0x7fff, true);
  }
  return new Blob([out], { type: "audio/wav" });
}

/** Browsers without an AAC encoder: our server puts the music in (ffmpeg); nothing is kept there. */
async function addMusicOnServer(video, music, duration) {
  const fd = new FormData();
  fd.append("video", video, "journey.mp4");
  // A small audio file goes as it is; anything else (a video, a huge file) as the soundtrack already made here.
  const small = /^audio\//.test(music.file.type) && music.file.size < 20 * 1048576;
  if (small) fd.append("music", music.file, music.file.name || "music");
  else fd.append("music", wav(await renderMusic(music, duration, 44100)), "music.wav");
  fd.append("duration", String(duration));
  let r;
  try { r = await fetch(`${API_BASE}/video/music`, { method: "POST", body: fd }); }
  catch { throw new Error("the server can't be reached"); }
  if (!r.ok) {
    let d = ""; try { d = (await r.json()).detail || ""; } catch { /* not JSON */ }
    throw new Error(d || `server error ${r.status}`);
  }
  return r.blob();
}

export async function makeVideo(story, opts = {}) {
  const { music = null, fps = 30, onProgress, onStage } = opts;
  const audio = music ? await audioConfig(48000) : null;
  if (!music || audio) return encodeVideo(story, { ...opts, music, audio });
  const silent = await encodeVideo(story, { ...opts, music: null, audio: null, onProgress: (f) => onProgress && onProgress(f * 0.9) });
  onStage && onStage("Adding the music…");
  try {
    const blob = await addMusicOnServer(silent, music, (Math.ceil(story.duration * fps) + fps) / fps);
    onProgress && onProgress(1);
    return blob;
  } catch (e) {
    window.alert(`Couldn't add the music (${e.message}). Your video is ready without music.`);
    return silent;
  }
}

async function encodeVideo(story, { width = 1080, height = 1920, fps = 30, bitrate = 8_000_000, onProgress, signal, music = null, audio = null } = {}) {
  const { Muxer, ArrayBufferTarget } = await import("../vendor/mp4-muxer/mp4-muxer.mjs");
  let config = null;
  for (const codec of ["avc1.640033", "avc1.640028", "avc1.4d0033", "avc1.42003e"]) {
    const c = { codec, width, height, bitrate, framerate: fps, avc: { format: "avc" } };
    try { if ((await VideoEncoder.isConfigSupported(c)).supported) { config = c; break; } } catch { /* next */ }
  }
  if (!config) throw new Error("This browser can't encode H.264 video.");

  const frames = Math.ceil(story.duration * fps) + fps;          // + 1 s on the last frame
  const muxer = new Muxer({ target: new ArrayBufferTarget(), video: { codec: "avc", width, height, frameRate: fps },
    ...(audio ? { audio: { codec: audio.muxCodec, sampleRate: 48000, numberOfChannels: 2 } } : {}),
    fastStart: "in-memory", firstTimestampBehavior: "offset" });
  let failure = null;
  if (audio) {
    // The whole soundtrack first (it's quick), then the pictures.
    const pcm = await renderMusic(music, frames / fps, 48000);
    const aenc = new AudioEncoder({ output: (chunk, meta) => muxer.addAudioChunk(chunk, meta), error: (e) => { failure = e; } });
    aenc.configure(audio.config);
    const L = pcm.getChannelData(0), R = pcm.getChannelData(1), N = 1024;
    for (let i = 0; i < pcm.length; i += N) {
      const n = Math.min(N, pcm.length - i), data = new Float32Array(n * 2);
      data.set(L.subarray(i, i + n), 0); data.set(R.subarray(i, i + n), n);
      const ad = new AudioData({ format: "f32-planar", sampleRate: 48000, numberOfFrames: n, numberOfChannels: 2,
        timestamp: Math.round((i * 1e6) / 48000), data });
      aenc.encode(ad); ad.close();
      if (aenc.encodeQueueSize > 20) await new Promise((r) => setTimeout(r, 0));
    }
    await aenc.flush();
    aenc.close();
    if (failure) throw failure;
  }
  const encoder = new VideoEncoder({ output: (chunk, meta) => muxer.addVideoChunk(chunk, meta), error: (e) => { failure = e; } });
  encoder.configure(config);

  const canvas = document.createElement("canvas");
  canvas.width = width; canvas.height = height;
  const ctx = canvas.getContext("2d");
  const tiles = new Tiles(() => {});
  for (let i = 0; i < frames; i++) {
    if (signal && signal.aborted) { encoder.close(); throw new DOMException("Cancelled", "AbortError"); }
    if (failure) throw failure;
    const t = Math.min(story.duration, i / fps);
    await tiles.ready(story.cameraAt(width, height, t), width, height);
    if (story.prepareFrame) await story.prepareFrame(t);
    story.render(ctx, width, height, t, tiles);
    const frame = new VideoFrame(canvas, { timestamp: Math.round((i * 1e6) / fps), duration: Math.round(1e6 / fps) });
    encoder.encode(frame, { keyFrame: i % (fps * 2) === 0 });
    frame.close();
    while (encoder.encodeQueueSize > 4) await new Promise((r) => setTimeout(r, 5));
    if (i % 5 === 0) { onProgress && onProgress(i / frames); await new Promise((r) => setTimeout(r, 0)); }
  }
  await encoder.flush();
  if (failure) throw failure;
  muxer.finalize();
  onProgress && onProgress(1);
  return new Blob([muxer.target.buffer], { type: "video/mp4" });
}

// ---------- Player UI ----------

/** Opens the full-screen player. loadTrips() resolves to trips with .points. */
export async function openPlayer(title, loadTrips, opts = {}) {
  const el = document.createElement("div");
  el.className = "player";
  el.innerHTML = `<div class="pstage"><canvas></canvas><div class="pmsg">Preparing…</div></div>
    <div class="pbar"><button class="pbtn" data-a="play" aria-label="Play">▶</button>
      <div class="ptrack"><div class="pfill"></div></div>
      <button class="pvid ghost2" data-a="photos" hidden title="Show the photos taken on the way">📷 Photos</button>
      <button class="pvid ghost2" data-a="music" title="Add music to the video: an audio file, or a video whose sound you want">🎵 Music</button>
      <input type="file" accept="audio/*,video/*,.mp3,.m4a,.aac,.wav,.ogg,.mp4,.mov" data-r="musicfile" hidden>
      ${opts.link ? '<button class="pvid ghost2" data-a="link" disabled>🔗 Link</button>' : ""}
      ${opts.feed ? '<button class="pvid ghost2" data-a="feed" disabled title="Share this animation in the AeroGPS feed">🌍 Feed</button>' : ""}
      <button class="pvid" data-a="video" disabled>⤓ Video</button>
      <button class="pbtn" data-a="close" aria-label="Close">✕</button></div>
    <div class="pmake" hidden><div class="pmk"><b>Making video…</b><div class="pprog"><div></div></div>
      <span class="small" data-r="pct">0%</span><button class="linkbtn" data-a="cancel">Cancel</button></div></div>
    <div class="pmake" data-r="done" hidden><div class="pmk"><b>Your video is ready</b><span class="small" data-r="info"></span>
      <button class="primary" data-a="sharefile" hidden>Save to Photos / Share…</button>
      <button class="primary" data-a="save">⤓ Download</button>
      <button class="linkbtn" data-a="donex">Close</button></div></div>
    <div class="pmake" data-r="feed" hidden><div class="pmk"><b>Share in the feed</b>
      <span class="small" data-r="fstate"></span>
      <span class="small">Everyone sees the animation in the AeroGPS app's feed and on aerogps.site, with your name and the journey's name.
        It shows the journey's route on the map and its photos. Your other trips and photos stay private.</span>
      <input data-r="fcap" maxlength="140" placeholder="Say something about this journey (optional)">
      <button class="primary" data-a="fshare">🌍 Share in the feed</button>
      <button class="linkbtn" data-a="fremove" hidden>Remove from the feed</button>
      <button class="linkbtn" data-a="fx">Close</button></div></div>
    <div class="pmake" data-r="link" hidden><div class="pmk"><b>Share the animation</b>
      <span class="small">Anyone with this link can watch this journey's animation and see its trips.</span>
      <div class="sharelink"><input readonly data-r="url"><button class="primary" data-a="copy">Copy</button></div>
      <button class="linkbtn" data-a="linkx">Close</button></div></div>`;
  document.body.appendChild(el);
  document.body.style.overflow = "hidden";
  const canvas = el.querySelector("canvas"), ctx = canvas.getContext("2d");
  const btn = el.querySelector('[data-a="play"]'), fill = el.querySelector(".pfill"), track = el.querySelector(".ptrack");
  const msg = el.querySelector(".pmsg");
  let story = null, t = 0, playing = false, last = 0, raf = 0, closed = false;
  // Music: plays along in the preview, goes into the exported video.
  let music = null, actx = null, msrc = null;
  const stopMusic = () => { if (msrc) { try { msrc.stop(); } catch { /* stopped */ } msrc = null; } };
  const startMusic = () => {
    stopMusic();
    if (!music || !story) return;
    actx = actx || new (window.AudioContext || window.webkitAudioContext)();
    actx.resume && actx.resume();
    const src = actx.createBufferSource(), g = actx.createGain();
    src.buffer = music.buffer;
    src.loop = music.buffer.duration < story.duration + 1;
    const now = actx.currentTime, left = story.duration + 1 - t;
    g.gain.setValueAtTime(t < FADE_IN ? 0 : 1, now);
    if (t < FADE_IN) g.gain.linearRampToValueAtTime(1, now + FADE_IN - t);
    if (left > FADE_OUT) g.gain.setValueAtTime(1, now + left - FADE_OUT);
    g.gain.linearRampToValueAtTime(0, now + Math.max(0.05, left));
    src.connect(g).connect(actx.destination);
    src.start(0, src.loop ? t % music.buffer.duration : Math.min(t, music.buffer.duration));
    msrc = src;
  };
  const tiles = new Tiles(() => { if (!playing) draw(); });

  const size = () => {
    const stage = el.querySelector(".pstage"), r = stage.getBoundingClientRect();
    let h = r.height, w = (h * 9) / 16;
    if (w > r.width) { w = r.width; h = (w * 16) / 9; }
    canvas.style.width = `${w}px`; canvas.style.height = `${h}px`;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
  };
  // Clips: play along while playing; when paused or seeking, show the right frame.
  const syncClips = () => {
    const c = story.clipAt ? story.clipAt(t) : null;
    for (const v of story.clips || []) if (!c || v !== c.el) { if (!v.paused) v.pause(); }
    if (!c) return;
    if (playing) {
      if (Math.abs(c.el.currentTime - c.time) > 0.3) c.el.currentTime = c.time;
      if (c.el.paused) c.el.play().catch(() => {});
    } else {
      if (!c.el.paused) c.el.pause();
      if (Math.abs(c.el.currentTime - c.time) > 0.04) c.el.currentTime = c.time;
    }
  };
  const draw = () => {
    if (!story) return;
    syncClips();
    story.render(ctx, canvas.width, canvas.height, t, tiles);
    fill.style.width = `${(t / story.duration) * 100}%`;
  };
  const frame = (now) => {
    if (!playing || closed) return;
    t += Math.min(0.1, (now - last) / 1000); last = now;
    if (t >= story.duration) { t = story.duration; playing = false; btn.textContent = "↻"; setTimeout(stopMusic, 1000); }
    draw();
    if (playing) raf = requestAnimationFrame(frame);
  };
  const play = () => {
    if (!story) return;
    if (t >= story.duration) t = 0;
    playing = true; btn.textContent = "❚❚"; last = performance.now(); raf = requestAnimationFrame(frame);
    startMusic();
  };
  const pause = () => { playing = false; btn.textContent = "▶"; cancelAnimationFrame(raf); stopMusic(); if (story) syncClips(); };
  const close = () => {
    if (abort) abort.abort();
    closed = true; pause(); el.remove(); document.body.style.overflow = "";
    if (actx && actx.close) actx.close();
    for (const v of (story && story.clips) || []) { v.pause(); URL.revokeObjectURL(v.src); v.removeAttribute("src"); v.load(); }
    window.removeEventListener("resize", onResize); document.removeEventListener("keydown", onKey);
  };
  const seek = (ev) => {
    if (!story) return;
    const r = track.getBoundingClientRect();
    t = clamp((ev.clientX - r.left) / r.width, 0, 1) * story.duration;
    draw();
    if (playing) startMusic();
  };
  const onResize = () => { size(); draw(); };
  const onKey = (e) => {
    if (e.key === "Escape") { if (!el.querySelector(".pmake:not([hidden])")) close(); }
    if (e.key === " ") { e.preventDefault(); playing ? pause() : play(); }
  };
  btn.onclick = () => (playing ? pause() : play());
  const vbtn = el.querySelector('[data-a="video"]'), make = el.querySelector(".pmake");
  let abort = null, lastVideo = null;
  vbtn.onclick = async () => {
    if (!story) return;
    if (!canMakeVideo()) { window.alert("This browser can't make videos. Try a current Chrome, Edge or Safari."); return; }
    pause();
    abort = new AbortController();
    make.hidden = false;
    make.querySelector("b").textContent = "Making video…";
    const bar = make.querySelector(".pprog div"), pct = make.querySelector('[data-r="pct"]');
    try {
      const blob = await makeVideo(story, { music, signal: abort.signal, onStage: (txt) => { make.querySelector("b").textContent = txt; }, onProgress: (f) => { bar.style.width = `${f * 100}%`; pct.textContent = `${Math.round(f * 100)}%`; } });
      lastVideo = { blob, music };
      showDone(blob);
    } catch (e) {
      if (e.name !== "AbortError") { console.error(e); window.alert(`Couldn't make the video: ${e.message || e}`); }
    } finally { make.hidden = true; abort = null; }
  };
  make.querySelector('[data-a="cancel"]').onclick = () => abort && abort.abort();

  const mbtn = el.querySelector('[data-a="music"]'), mfile = el.querySelector('[data-r="musicfile"]');
  const showMusic = () => {
    mbtn.classList.toggle("on", !!music);
    mbtn.textContent = music ? `🎵 ${music.name.length > 12 ? `${music.name.slice(0, 11)}…` : music.name} ✕` : "🎵 Music";
    mbtn.title = music ? "Remove the music" : "Add music to the video: an audio file, or a video whose sound you want";
  };
  mbtn.onclick = () => {
    if (music) { music = null; stopMusic(); showMusic(); return; }
    mfile.click();
  };
  mfile.onchange = async () => {
    const f = mfile.files[0];
    mfile.value = "";
    if (!f) return;
    mbtn.disabled = true; mbtn.textContent = "🎵 Loading…";
    try {
      music = await loadMusic(f);
      if (playing) startMusic();
    } catch (e) {
      console.warn(e);
      window.alert("Couldn't read the sound of this file. Try an MP3, M4A or WAV file, or an MP4 / MOV video with sound.");
    }
    mbtn.disabled = false; showMusic();
  };

  // Finished video: download, or share the file (phones: TikTok, Instagram, Messages… via the share sheet).
  const done = el.querySelector('[data-r="done"]');
  const fileName = `${(title || "journey").replace(/[\\/:*?"<>|]+/g, "_").trim() || "journey"} – AeroGPS.mp4`;
  function showDone(blob) {
    const file = new File([blob], fileName, { type: "video/mp4" });
    done.querySelector('[data-r="info"]').textContent = `MP4 · ${Math.round(story.duration)} s · ${(blob.size / 1048576).toFixed(1)} MB`;
    const sh = done.querySelector('[data-a="sharefile"]');
    let canShare = false;
    try { canShare = !!(navigator.canShare && navigator.canShare({ files: [file] })); } catch { /* no */ }
    sh.hidden = !canShare;
    done.querySelector('[data-a="save"]').className = canShare ? "linkbtn" : "primary";   // phones: sharing first
    sh.onclick = () => navigator.share({ files: [file], title: title || "Journey" }).catch((e) => { if (e.name !== "AbortError") console.warn(e); });
    done.querySelector('[data-a="save"]').onclick = () => {
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob); a.download = fileName;
      document.body.appendChild(a); a.click();
      setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
    };
    done.hidden = false;
  }
  done.querySelector('[data-a="donex"]').onclick = () => { done.hidden = true; };

  // Feed: the animation as a video post everyone can see (made at 720p unless a video was already made).
  const fbtn = el.querySelector('[data-a="feed"]'), feedBox = el.querySelector('[data-r="feed"]');
  let feedNow = null;          // {id, status} of this journey's animation in the feed
  const showFeed = () => {
    const st = feedBox.querySelector('[data-r="fstate"]');
    st.textContent = !feedNow ? "" : feedNow.status === "approved" ? "✓ This journey's animation is in the feed. Sharing again replaces it."
      : feedNow.status === "pending" ? "⏳ Shared — it appears in the feed after a quick review. Sharing again replaces it."
      : "This animation wasn't accepted for the feed.";
    feedBox.querySelector('[data-a="fshare"]').textContent = feedNow ? "🌍 Share this version" : "🌍 Share in the feed";
    feedBox.querySelector('[data-a="fremove"]').hidden = !feedNow;
    if (fbtn) { fbtn.classList.toggle("on", !!feedNow); fbtn.textContent = feedNow ? "🌍 In feed" : "🌍 Feed"; }
  };
  if (fbtn) fbtn.onclick = async () => {
    pause();
    try { feedNow = await opts.feed.status(); } catch (e) { console.warn(e); }
    showFeed();
    feedBox.hidden = false;
  };
  feedBox.querySelector('[data-a="fx"]').onclick = () => { feedBox.hidden = true; };
  feedBox.querySelector('[data-a="fremove"]').onclick = async (ev) => {
    if (!feedNow || !window.confirm("Remove this animation from the feed?")) return;
    ev.target.disabled = true;
    try { await opts.feed.remove(feedNow.id); feedNow = null; showFeed(); }
    catch (e) { window.alert(e.message || String(e)); }
    ev.target.disabled = false;
  };
  feedBox.querySelector('[data-a="fshare"]').onclick = async () => {
    if (!canMakeVideo()) { window.alert("This browser can't make videos. Try a current Chrome, Edge or Safari."); return; }
    const caption = feedBox.querySelector('[data-r="fcap"]').value.trim();
    feedBox.hidden = true;
    abort = new AbortController();
    make.hidden = false;
    const head = make.querySelector("b"), bar = make.querySelector(".pprog div"), pct = make.querySelector('[data-r="pct"]');
    const prog = (f) => { bar.style.width = `${f * 100}%`; pct.textContent = `${Math.round(f * 100)}%`; };
    try {
      let blob = lastVideo && lastVideo.music === music ? lastVideo.blob : null;
      if (!blob) {
        head.textContent = "Making the video…";
        blob = await makeVideo(story, { music, width: 720, height: 1280, bitrate: 4_000_000, signal: abort.signal,
          onStage: (txt) => { head.textContent = txt; }, onProgress: (f) => prog(f * 0.8) });
      }
      head.textContent = `Uploading… ${(blob.size / 1048576).toFixed(0)} MB`; prog(0.8);
      feedNow = await opts.feed.share(blob, caption, (f) => {
        prog(0.8 + f * 0.15);
        if (f >= 1) head.textContent = "Preparing it for the feed…";
      });
      prog(1);
      showFeed();
      feedBox.hidden = false;
    } catch (e) {
      if (e.name !== "AbortError") { console.error(e); window.alert(`Couldn't share the animation: ${e.message || e}`); }
    } finally { make.hidden = true; abort = null; head.textContent = "Making video…"; }
  };

  // Link to the animation (shares the journey).
  const lbtn = el.querySelector('[data-a="link"]'), linkBox = el.querySelector('[data-r="link"]');
  if (lbtn) lbtn.onclick = async () => {
    pause();
    let url = null;
    try { url = await opts.link(); } catch (e) { console.error(e); window.alert("Couldn't create the link. Try again."); }
    if (!url) return;
    linkBox.querySelector('[data-r="url"]').value = url;
    linkBox.hidden = false;
  };
  linkBox.querySelector('[data-a="copy"]').onclick = async (ev) => {
    const input = linkBox.querySelector('[data-r="url"]');
    try { await navigator.clipboard.writeText(input.value); } catch { input.select(); document.execCommand("copy"); }
    ev.target.textContent = "Copied"; setTimeout(() => (ev.target.textContent = "Copy"), 1500);
  };
  linkBox.querySelector('[data-a="linkx"]').onclick = () => { linkBox.hidden = true; };
  el.querySelector('[data-a="close"]').onclick = close;
  el.addEventListener("click", (e) => { if (e.target === el) close(); });
  track.addEventListener("pointerdown", (e) => { seek(e); track.setPointerCapture(e.pointerId); });
  track.addEventListener("pointermove", (e) => { if (e.buttons) seek(e); });
  window.addEventListener("resize", onResize);
  document.addEventListener("keydown", onKey);
  size();

  try {
    const trips = await loadTrips();
    if (closed) return;
    // Photos of the trips: load them before playing (same-origin, so the video can use them).
    const urls = [...new Set(trips.flatMap((t) => (t.photos || []).map((p) => p.url)))];
    const images = new Map();
    if (urls.length) {
      msg.textContent = "Loading photos…";
      await Promise.all(urls.map((u) => new Promise((res) => {
        const im = new Image();
        im.crossOrigin = "anonymous";
        im.onload = () => { images.set(u, im); res(); };
        im.onerror = () => res();
        im.src = u;
        setTimeout(res, 15000);
      })));
      if (closed) return;
    }
    // Short videos: a few seconds play in the polaroid (muted, like a live photo).
    const clips = new Map();
    const vids = [...new Set(trips.flatMap((t) => (t.photos || []).filter((p) => p.kind === "video" && p.video).map((p) => p.video)))];
    if (vids.length) {
      msg.textContent = "Loading videos…";
      // Loaded whole (as a blob) so every frame can be reached exactly when making the video.
      await Promise.all(vids.map(async (u) => {
        let src;
        try { src = URL.createObjectURL(await (await fetch(u)).blob()); } catch { return; }
        await new Promise((res) => {
          const v = document.createElement("video");
          v.muted = true; v.playsInline = true; v.preload = "auto";
          v.setAttribute("playsinline", ""); v.setAttribute("muted", "");
          v.onloadeddata = () => { clips.set(u, v); res(); };
          v.onerror = () => { URL.revokeObjectURL(src); res(); };
          v.addEventListener("seeked", () => { if (!playing) draw(); });
          v.src = src;
          v.load();
          setTimeout(res, 15000);
        });
      }));
      if (closed) return;
    }
    let withPhotos = images.size > 0;
    const pbtn = el.querySelector('[data-a="photos"]');
    const rebuild = () => {
      story = buildStory(title, trips, { photos: withPhotos, images, clips });
      pbtn.classList.toggle("on", withPhotos);
      pbtn.textContent = withPhotos ? `📷 Photos ${story.photoCount}` : "📷 Photos off";
    };
    rebuild();
    if (images.size) {
      pbtn.hidden = false;
      pbtn.onclick = () => { withPhotos = !withPhotos; const was = playing; pause(); t = 0; rebuild(); draw(); if (was) play(); };
    }
    if (story.empty) { msg.textContent = "These trips have no track to show yet."; return; }
    msg.hidden = true;
    vbtn.disabled = false;
    if (lbtn) lbtn.disabled = false;
    if (fbtn) fbtn.disabled = false;
    // Warm up the tiles of the opening view, then start.
    draw();
    setTimeout(() => { if (!closed) play(); }, 700);
  } catch (e) {
    console.error(e);
    msg.textContent = "Couldn't load the tracks. Check your connection and try again.";
  }
  return { close, story: () => story };
}
