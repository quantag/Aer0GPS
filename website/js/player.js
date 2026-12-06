// AeroGPS journey player: a short animated story of a journey on the map – a cartoon vehicle
// travels each trip's real track, the camera glides between trips, stays drop a pin.
//
// Everything is drawn on one <canvas> by render(t), a pure function of the time t (seconds),
// so the same animation can later be encoded to a video frame by frame.
import * as M from "./model.js";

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

const VEHICLES = {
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
    const L = s * 1.3, W = s * 0.42;
    for (let i = 0; i < 2; i++) {
      const x = -L / 2 + i * L * 0.52;
      roundRect(ctx, x, -W / 2, L * 0.48, W, i ? W * 0.45 : 4); ctx.fillStyle = color; ctx.fill();
      ctx.lineWidth = 2; ctx.strokeStyle = "rgba(0,0,0,.35)"; ctx.stroke();
      ctx.fillStyle = "rgba(255,255,255,.75)";
      roundRect(ctx, x + L * 0.05, -W * 0.18, L * 0.34, W * 0.36, 3); ctx.fill();
    }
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
  ship(ctx, s, color) {
    const L = s * 1.2, W = s * 0.42;
    ctx.beginPath(); ctx.moveTo(L / 2, 0); ctx.quadraticCurveTo(L * 0.25, -W / 2, -L / 2, -W / 2);
    ctx.lineTo(-L / 2, W / 2); ctx.quadraticCurveTo(L * 0.25, W / 2, L / 2, 0); ctx.closePath();
    ctx.fillStyle = "#ffffff"; ctx.fill(); ctx.lineWidth = 2; ctx.strokeStyle = "rgba(0,0,0,.35)"; ctx.stroke();
    roundRect(ctx, -L * 0.3, -W * 0.28, L * 0.42, W * 0.56, 4); ctx.fillStyle = color; ctx.fill();
    ctx.fillStyle = "#e5372b"; ctx.beginPath(); ctx.arc(-L * 0.1, 0, W * 0.16, 0, 7); ctx.fill();
  },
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
    const line = [];
    for (let i = 0; i < pts.length; i += step) line.push(merc(pts[i].lat, pts[i].lon));
    if (pts.length && (pts.length - 1) % step) line.push(merc(pts.at(-1).lat, pts.at(-1).lon));
    if (line.length < 2) {                                   // no track: straight line between airports
      const a = M.fromAirport(t), b = M.toAirport(t);
      if (a && b) { line.length = 0; for (const [la, lo] of M.greatCircle([a.lat, a.lon], [b.lat, b.lon], 48)) line.push(merc(la, lo)); }
    }
    const cum = [0];
    for (let i = 1; i < line.length; i++) cum.push(cum[i - 1] + Math.hypot(line[i][0] - line[i - 1][0], line[i][1] - line[i - 1][1]));
    const km = (t.stats.distance || 0) / 1000;
    const from = (M.fromAirport(t) && (M.fromAirport(t).city || M.fromAirport(t).name)) || t.from;
    const to = (M.toAirport(t) && (M.toAirport(t).city || M.toAirport(t).name)) || t.to;
    return {
      t, line, cum, len: cum.at(-1) || 0, km, color: M.KINDS[t.kind].color,
      label: `${M.KINDS[t.kind].emoji} ${from && to ? `${from} → ${to}` : M.route(t)}`,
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
  const camFor = ([a, b], W, H, padTop, padBottom) => {
    const pad = W * 0.12;
    const dx = Math.max(b[0] - a[0], 1e-6), dy = Math.max(b[1] - a[1], 1e-6);
    const z = Math.log2(Math.min((W - 2 * pad) / (dx * TILE), (H - padTop - padBottom) / (dy * TILE)));
    const cz = clamp(z, 2, 15);
    // Centre shifted so the route sits between the top and bottom cards.
    const shift = (padTop - padBottom) / 2 / (TILE * 2 ** cz);
    return { mx: (a[0] + b[0]) / 2, my: (a[1] + b[1]) / 2 - shift, z: cz };
  };
  const allBounds = bounds(legs.map((l) => l.line));

  // Timeline: [{type, start, end, ...}]
  const seq = [];
  let T = 0;
  const add = (type, dur, extra = {}) => { seq.push({ type, start: T, end: T + dur, ...extra }); T += dur; };
  add("intro", 2.4);
  legs.forEach((l, i) => {
    add("fly", i ? 1.3 : 1.5, { leg: i });
    add("travel", clamp(2.2 + Math.log10(1 + l.km) * 1.1, 2.6, 6.5), { leg: i });
    const next = legs[i + 1];
    if (next) {
      const gap = (M.tripDate(next.t) - (l.t.stats.lastFix || M.tripDate(l.t))) / 1000;
      if (gap >= 3 * 3600) {
        const a = M.toAirport(l.t);
        add("stay", 1.5, { leg: i, place: (a && (a.city || a.name)) || l.t.to || M.fromAirport(next.t)?.city || next.t.from || "", gap });
      } else add("pause", 0.35, { leg: i });
    }
  });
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

  function render(ctx, W, H, t, tiles) {
    const s = Math.min(W, H) / 400;                           // UI scale (1 at 400 px wide)
    const top = 92 * s, bottom = 130 * s;
    const camAll = camFor(allBounds, W, H, top, bottom);
    const legCam = (i) => camFor(bounds([legs[i].line]), W, H, top, bottom);
    const seg = seq.find((x) => t < x.end) || seq.at(-1);
    const u = clamp((t - seg.start) / (seg.end - seg.start), 0, 1);

    // Camera
    let cam = camAll;
    const flyCam = (A, B, k) => {
      const e = ease(k);
      const zOut = Math.min(A.z, B.z) - clamp(Math.hypot(A.mx - B.mx, A.my - B.my) * 2 ** Math.min(A.z, B.z) * 1.5, 0, 2.5);
      const z = (1 - e) ** 2 * A.z + 2 * e * (1 - e) * zOut + e * e * B.z;
      return { mx: lerp(A.mx, B.mx, e), my: lerp(A.my, B.my, e), z };
    };
    if (seg.type === "fly") cam = flyCam(seg.leg ? legCam(seg.leg - 1) : camAll, legCam(seg.leg), u);
    else if (seg.type === "travel" || seg.type === "stay" || seg.type === "pause") cam = legCam(seg.leg);
    else if (seg.type === "outroFly") cam = flyCam(legs.length ? legCam(legs.length - 1) : camAll, camAll, u);

    // Map
    ctx.fillStyle = "#aad3df"; ctx.fillRect(0, 0, W, H);
    tiles.draw(ctx, cam, W, H);
    const world = TILE * 2 ** cam.z;
    const toS = (p) => [W / 2 + (p[0] - cam.mx) * world, H / 2 + (p[1] - cam.my) * world];

    // Trails
    const curLeg = seg.leg ?? (seg.type.startsWith("outro") ? legs.length : -1);
    const travelling = seg.type === "travel";
    const frac = travelling ? ease(u) : seg.type === "fly" ? 0 : 1;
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
      drawVehicle(ctx, l.t.kind, toS(at.p), ang, s, l.color, t, travelling ? Math.sin(Math.PI * frac) : 0);
    }

    // Cards
    const alpha = seg.type === "intro" ? 1 : 0.92;
    card(ctx, 12 * s, 12 * s, W - 24 * s, 64 * s, s, alpha, (x, y) => {
      text(ctx, title, x, y + 26 * s, 20 * s, "700", "#111d36", W - 48 * s);
      const sub = st.start ? `${M.dateText(st.start)} – ${M.dateText(st.end)} · ${days} day${days > 1 ? "s" : ""}` : "";
      text(ctx, sub, x, y + 48 * s, 13 * s, "500", "#56627f", W - 48 * s);
    });
    if (curLeg >= 0 && curLeg < legs.length) {
      const l = legs[curLeg], k = seg.type === "fly" ? easeOut(u) : 1;
      card(ctx, 12 * s, H - 104 * s + (1 - k) * 30 * s, W - 24 * s, 76 * s, s, k, (x, y) => {
        ctx.fillStyle = l.color; roundRect(ctx, x - 4 * s, y + 12 * s, 4 * s, 50 * s, 2 * s); ctx.fill();
        text(ctx, l.label, x + 8 * s, y + 32 * s, 18 * s, "700", "#111d36", W - 64 * s);
        text(ctx, `${l.sub}  ·  ${curLeg + 1}/${legs.length}`, x + 8 * s, y + 55 * s, 13 * s, "500", "#56627f", W - 64 * s);
      });
    }
    if (seg.type === "intro") {
      const k = easeOut(clamp(u * 2, 0, 1));
      centerCard(ctx, W, H, s, k, ["🧭", title, `${legs.length} trip${legs.length > 1 ? "s" : ""}`]);
    }
    if (seg.type === "outro") {
      const k = easeOut(clamp(u * 2.5, 0, 1));
      centerCard(ctx, W, H, s, k, ["🧭", `${M.group(st.km)} km`,
        `${legs.length} trip${legs.length > 1 ? "s" : ""} · ${days} day${days > 1 ? "s" : ""}` +
        (st.countries.size ? ` · ${st.countries.size} countr${st.countries.size > 1 ? "ies" : "y"}` : "")]);
    }
    // Brand + attribution
    text(ctx, "AeroGPS · aerogps.site", 16 * s, H - 10 * s, 11 * s, "600", "rgba(17,29,54,.7)", W);
    ctx.textAlign = "right";
    text(ctx, ATTRIBUTION, W - 16 * s, H - 10 * s, 10 * s, "500", "rgba(17,29,54,.6)", W);
    ctx.textAlign = "left";
  }

  return { duration, render, seq, empty: !legs.length };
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

function centerCard(ctx, W, H, s, k, [icon, big, small]) {
  if (k <= 0) return;
  ctx.save(); ctx.globalAlpha = k;
  ctx.fillStyle = "rgba(10,24,58,.35)"; ctx.fillRect(0, 0, W, H);
  const w = Math.min(W - 48 * s, 320 * s), h = 150 * s, x = (W - w) / 2, y = H / 2 - h / 2 + (1 - k) * 20 * s;
  ctx.shadowColor = "rgba(0,0,0,.3)"; ctx.shadowBlur = 24 * s;
  roundRect(ctx, x, y, w, h, 20 * s); ctx.fillStyle = "#ffffff"; ctx.fill(); ctx.shadowBlur = 0;
  ctx.textAlign = "center";
  text(ctx, icon, W / 2, y + 44 * s, 30 * s, "400", "#111d36");
  text(ctx, big, W / 2, y + 90 * s, 26 * s, "800", "#111d36", w - 32 * s);
  text(ctx, small, W / 2, y + 120 * s, 14 * s, "500", "#56627f", w - 32 * s);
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

function drawVehicle(ctx, kind, [x, y], ang, s, color, t, air) {
  const size = 40 * s;
  const draw = VEHICLES[kind] || VEHICLES.car;
  const lift = kind === "airplane" ? air * 26 * s : 0;
  const bounce = kind === "car" || kind === "bike" ? Math.abs(Math.sin(t * 18)) * 1.6 * s : 0;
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

// ---------- Player UI ----------

/** Opens the full-screen player. loadTrips() resolves to trips with .points. */
export async function openPlayer(title, loadTrips) {
  const el = document.createElement("div");
  el.className = "player";
  el.innerHTML = `<div class="pstage"><canvas></canvas><div class="pmsg">Preparing…</div></div>
    <div class="pbar"><button class="pbtn" data-a="play" aria-label="Play">▶</button>
      <div class="ptrack"><div class="pfill"></div></div>
      <button class="pbtn" data-a="close" aria-label="Close">✕</button></div>`;
  document.body.appendChild(el);
  document.body.style.overflow = "hidden";
  const canvas = el.querySelector("canvas"), ctx = canvas.getContext("2d");
  const btn = el.querySelector('[data-a="play"]'), fill = el.querySelector(".pfill"), track = el.querySelector(".ptrack");
  const msg = el.querySelector(".pmsg");
  let story = null, t = 0, playing = false, last = 0, raf = 0, closed = false;
  const tiles = new Tiles(() => { if (!playing) draw(); });

  const size = () => {
    const stage = el.querySelector(".pstage"), r = stage.getBoundingClientRect();
    let h = r.height, w = (h * 9) / 16;
    if (w > r.width) { w = r.width; h = (w * 16) / 9; }
    canvas.style.width = `${w}px`; canvas.style.height = `${h}px`;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
  };
  const draw = () => {
    if (!story) return;
    story.render(ctx, canvas.width, canvas.height, t, tiles);
    fill.style.width = `${(t / story.duration) * 100}%`;
  };
  const frame = (now) => {
    if (!playing || closed) return;
    t += Math.min(0.1, (now - last) / 1000); last = now;
    if (t >= story.duration) { t = story.duration; playing = false; btn.textContent = "↻"; }
    draw();
    if (playing) raf = requestAnimationFrame(frame);
  };
  const play = () => {
    if (!story) return;
    if (t >= story.duration) t = 0;
    playing = true; btn.textContent = "❚❚"; last = performance.now(); raf = requestAnimationFrame(frame);
  };
  const pause = () => { playing = false; btn.textContent = "▶"; cancelAnimationFrame(raf); };
  const close = () => {
    closed = true; pause(); el.remove(); document.body.style.overflow = "";
    window.removeEventListener("resize", onResize); document.removeEventListener("keydown", onKey);
  };
  const seek = (ev) => {
    if (!story) return;
    const r = track.getBoundingClientRect();
    t = clamp((ev.clientX - r.left) / r.width, 0, 1) * story.duration;
    draw();
  };
  const onResize = () => { size(); draw(); };
  const onKey = (e) => {
    if (e.key === "Escape") close();
    if (e.key === " ") { e.preventDefault(); playing ? pause() : play(); }
  };
  btn.onclick = () => (playing ? pause() : play());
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
    story = buildStory(title, trips);
    if (story.empty) { msg.textContent = "These trips have no track to show yet."; return; }
    msg.hidden = true;
    // Warm up the tiles of the opening view, then start.
    draw();
    setTimeout(() => { if (!closed) play(); }, 700);
  } catch (e) {
    console.error(e);
    msg.textContent = "Couldn't load the tracks. Check your connection and try again.";
  }
  return { close, story: () => story };
}
