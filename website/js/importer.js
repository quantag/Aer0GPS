// Import a trip from a Google Maps directions link: the import service (server/app.py) reads the
// link and finds the route; here the trip type, date and time are chosen, a GPS track is simulated
// along the route, and the trip is saved in the app's format (so it syncs to the app).
import * as M from "./model.js?v=202612151456";
import { API_BASE } from "./api-config.js?v=202612151456";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const CHUNK = 4000;   // points per Firestore chunk, as in the app

/** Which route each trip type uses. */
const ROUTING = {
  car: { profile: "driving-car" }, bus: { profile: "driving-hgv" }, bike: { profile: "cycling-regular" },
  foot: { profile: "foot-walking" }, airplane: { flight: true }, train: { straight: 33 }, ship: { straight: 9 }, ski: { straight: 20 },
};
const FROM_GOOGLE = { car: "car", bike: "bike", foot: "foot", transit: "train", airplane: "airplane" };

async function api(path, body, token) {
  let r;
  try {
    r = await fetch(`${API_BASE}${path}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  } catch {
    throw new Error("The import service can't be reached. Check your connection and try again.");
  }
  let j = null;
  try { j = await r.json(); } catch { /* not JSON */ }
  if (!r.ok) throw new Error((j && j.detail) || `The import service answered with an error (${r.status}).`);
  return j;
}

// ---------- Geometry ----------

function bearing(a, b) {
  const r = Math.PI / 180, y = Math.sin((b.lon - a.lon) * r) * Math.cos(b.lat * r);
  const x = Math.cos(a.lat * r) * Math.sin(b.lat * r) - Math.sin(a.lat * r) * Math.cos(b.lat * r) * Math.cos((b.lon - a.lon) * r);
  return ((Math.atan2(y, x) / r) + 360) % 360;
}

/** Vertices [{lat, lon, ele?, t}] with times in seconds from the start. */
function timedFromRoute(route) {
  const c = route.coordinates.map(([lon, lat, ele]) => ({ lat, lon, ele: ele ?? null, t: 0 }));
  const seg = (i) => M.distance(c[i - 1].lat, c[i - 1].lon, c[i].lat, c[i].lon);
  let t = 0;
  const covered = new Set();
  for (const s of route.steps) {
    let len = 0;
    for (let i = s.from + 1; i <= s.to; i++) len += seg(i);
    for (let i = s.from + 1; i <= s.to; i++) {
      t += len > 0 ? (s.duration * seg(i)) / len : 0;
      c[i].t = t; covered.add(i);
    }
  }
  // Vertices not in any step (shouldn't happen): average speed.
  const v = route.distance > 0 && route.duration > 0 ? route.distance / route.duration : 15;
  for (let i = 1; i < c.length; i++) if (!covered.has(i)) c[i].t = c[i - 1].t + seg(i) / v;
  for (let i = 1; i < c.length; i++) if (c[i].t < c[i - 1].t) c[i].t = c[i - 1].t;
  return c;
}

function straightTimed(places, speed) {
  const out = [{ lat: places[0].lat, lon: places[0].lon, ele: null, t: 0 }];
  for (let k = 1; k < places.length; k++) {
    const a = places[k - 1], b = places[k], d = M.distance(a.lat, a.lon, b.lat, b.lon);
    const n = Math.max(8, Math.ceil(d / 2000));
    const gc = M.greatCircle([a.lat, a.lon], [b.lat, b.lon], n);
    for (let i = 1; i < gc.length; i++) {
      const p = out.at(-1), q = { lat: gc[i][0], lon: ((gc[i][1] + 540) % 360) - 180, ele: null };
      q.t = p.t + M.distance(p.lat, p.lon, q.lat, q.lon) / speed;
      out.push(q);
    }
  }
  return out;
}

/** A flight: taxi, climb, cruise, descent, taxi, along the great circle; altitude in m. */
function flightTimed(places) {
  const out = [];
  let t = 0;
  for (let k = 1; k < places.length; k++) {
    const a = places[k - 1], b = places[k], D = M.distance(a.lat, a.lon, b.lat, b.lon);
    const gc = M.greatCircle([a.lat, a.lon], [b.lat, b.lon], Math.max(16, Math.ceil(D / 5000)));
    const cum = [0];
    for (let i = 1; i < gc.length; i++) cum.push(cum[i - 1] + M.distance(gc[i - 1][0], gc[i - 1][1], gc[i][0], gc[i][1]));
    const at = (d) => {
      let i = 1; while (i < gc.length - 1 && cum[i] < d) i++;
      const f = (d - cum[i - 1]) / Math.max(1, cum[i] - cum[i - 1]);
      return { lat: gc[i - 1][0] + (gc[i][0] - gc[i - 1][0]) * f, lon: gc[i - 1][1] + (gc[i][1] - gc[i - 1][1]) * f };
    };
    const cruiseAlt = Math.min(11300, Math.max(3000, D / 11)), climbD = Math.min(D * 0.35, 170000), descD = Math.min(D * 0.4, 210000);
    const ground = (p, secs, spd) => { for (let s = 0; s < secs; s += 10) { out.push({ ...p, ele: 100, t, spd }); t += 10; } };
    ground(a, 480, 7);                                           // taxi out
    for (let d = 0; d < D;) {
      let v, alt;
      if (d < climbD) { const f = d / climbD; v = 80 + 155 * f; alt = cruiseAlt * f * (2 - f); }          // steepest at takeoff, ~2,000 ft/min
      else if (d > D - descD) { const f = (D - d) / descD; v = 75 + 160 * f; alt = cruiseAlt * f; }
      else { v = 235; alt = cruiseAlt; }
      out.push({ ...at(d), ele: 100 + alt, t, spd: v });
      d += v * 10; t += 10;
    }
    ground(b, 360, 6);                                           // taxi in
  }
  return out;
}

/** Samples a timed polyline every `dt` seconds into GPS points starting at `start` (Date). */
function samplePoints(timed, start, dt, scale) {
  const t0 = start.getTime() / 1000, total = timed.at(-1).t * scale, pts = [];
  let j = 1;
  const pos = (t) => {
    while (j < timed.length - 1 && timed[j].t * scale < t) j++;
    const a = timed[j - 1], b = timed[j], span = (b.t - a.t) * scale;
    const f = span > 0 ? Math.min(1, Math.max(0, (t - a.t * scale) / span)) : 1;
    return { lat: a.lat + (b.lat - a.lat) * f, lon: a.lon + (b.lon - a.lon) * f,
             ele: a.ele == null || b.ele == null ? null : a.ele + (b.ele - a.ele) * f, spd: b.spd };
  };
  const n = Math.max(2, Math.floor(total / dt) + 1);
  for (let i = 0; i < n; i++) {
    const t = Math.min(total, i * dt), p = pos(t);
    pts.push({ t: t0 + t, lat: p.lat, lon: p.lon, alt: p.ele ?? 0, hAcc: 5, vAcc: p.ele == null ? -1 : 8, spd: 0, spdAcc: 0.5, crs: -1, given: p.spd });
  }
  for (let i = 0; i < pts.length; i++) {
    const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)];
    const d = M.distance(a.lat, a.lon, b.lat, b.lon), span = b.t - a.t;
    pts[i].spd = pts[i].given != null ? pts[i].given / scale : span > 0 ? d / span : 0;
    pts[i].crs = d > 1 ? bearing(a, b) : (i ? pts[i - 1].crs : -1);
    delete pts[i].given;
  }
  return pts;
}

// ---------- The import panel ----------

/**
 * Opens the importer in `host` (an element). ctx = {getToken(), uid, db, fs, onCreated(tripRecord)}.
 */
export function openImporter(host, ctx) {
  let resolved = null, route = null, routeKey = "", map = null, busy = false;
  const today = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  host.innerHTML = `
    <h2>Import a trip from Google Maps</h2>
    <p class="small">In Google Maps, plan the route with <b>Directions</b>, tap <b>Share</b> and copy the link. AeroGPS creates the trip with a simulated GPS track along that route.</p>
    <div class="inline"><input id="imurl" placeholder="https://maps.app.goo.gl/…" inputmode="url" autocomplete="off">
      <button class="primary" id="imread">Read link</button></div>
    <div class="error" id="imerr" hidden></div>
    <div id="imform" hidden>
      <div class="implaces" id="implaces"></div>
      <div class="imgrid">
        <label class="field">Type<select class="sel" id="imkind">${M.KIND_ORDER.map((k) => `<option value="${k}">${M.KINDS[k].emoji} ${M.KINDS[k].name}</option>`).join("")}</select></label>
        <label class="field">Date<input type="date" id="imdate" value="${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}"></label>
        <label class="field">Departure<input type="time" id="imtime" value="09:00"></label>
        <label class="field">Duration (h:mm)<input id="imdur" placeholder="—" inputmode="numeric"></label>
      </div>
      <div class="imsum small" id="imsum"></div>
      <div class="immap" id="immap"></div>
      <div class="formacts"><button class="primary" id="imcreate" disabled>Create trip</button><button class="linkbtn" id="imcancel">Cancel</button></div>
    </div>`;
  const $ = (id) => host.querySelector("#" + id);
  const err = (msg) => { $("imerr").hidden = !msg; $("imerr").textContent = msg || ""; };
  const close = () => { if (map) { map.remove(); map = null; } host.hidden = true; host.innerHTML = ""; };
  $("imcancel").onclick = close;
  $("imurl").onkeydown = (e) => { if (e.key === "Enter") $("imread").click(); };
  $("imurl").focus();

  const parseDur = (s) => {
    const m = String(s).trim().match(/^(\d+)(?::(\d{1,2}))?$/);
    return m ? (+m[1]) * 3600 + (+(m[2] || 0)) * 60 : null;
  };
  const fmtDur = (sec) => `${Math.floor(sec / 3600)}:${pad(Math.round((sec % 3600) / 60) % 60)}`;

  $("imread").onclick = async () => {
    const url = $("imurl").value.trim();
    if (!url) return;
    err(""); $("imread").disabled = true; $("imread").textContent = "Reading…";
    try {
      resolved = await api("/import/resolve", { url }, await ctx.getToken());
      $("implaces").innerHTML = resolved.places.map((p, i) => `<div class="imp"><span class="imdot">${i === 0 ? "A" : i === resolved.places.length - 1 ? "B" : i}</span>${esc(p.name)}</div>`).join("");
      $("imkind").value = FROM_GOOGLE[resolved.mode] || "car";
      $("imform").hidden = false;
      await prepare();
    } catch (e) { err(e.message); }
    finally { $("imread").disabled = false; $("imread").textContent = "Read link"; }
  };
  $("imkind").onchange = () => prepare();
  $("imdur").onchange = () => summary();

  /** Gets the route for the chosen type (cached per type) and shows it. */
  async function prepare() {
    if (!resolved || busy) return;
    const kind = $("imkind").value, how = ROUTING[kind], key = `${kind}`;
    $("imcreate").disabled = true; err("");
    try {
      busy = true;
      if (routeKey !== key) {
        $("imsum").textContent = "Finding the route…";
        let timed;
        if (how.profile) {
          const r = await api("/import/route", { profile: how.profile, coordinates: resolved.places.map((p) => [p.lon, p.lat]) }, await ctx.getToken());
          timed = timedFromRoute(r);
        } else if (how.flight) timed = flightTimed(resolved.places);
        else timed = straightTimed(resolved.places, how.straight);
        route = { kind, timed, duration: timed.at(-1).t };
        routeKey = key;
        $("imdur").value = fmtDur(route.duration);
      }
      summary(); drawPreview();
      $("imcreate").disabled = false;
    } catch (e) { err(e.message); $("imsum").textContent = ""; }
    finally { busy = false; }
  }

  function summary() {
    if (!route) return;
    let d = 0;
    for (let i = 1; i < route.timed.length; i++) d += M.distance(route.timed[i - 1].lat, route.timed[i - 1].lon, route.timed[i].lat, route.timed[i].lon);
    const dur = parseDur($("imdur").value) || route.duration;
    const kind = $("imkind").value;
    const note = ROUTING[kind].straight ? " · straight line between the places" : ROUTING[kind].flight ? " · great-circle flight" : " · by road";
    $("imsum").textContent = `${M.group(d / 1000)} km · ${M.duration(dur)}${note}`;
  }

  function drawPreview() {
    if (map) { map.remove(); map = null; }
    map = L.map($("immap"), { preferCanvas: true, zoomControl: false, attributionControl: true });
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19, attribution: "&copy; OpenStreetMap contributors" }).addTo(map);
    if (ROUTING[route.kind].profile) map.attributionControl.addAttribution('Route &copy; <a href="https://openrouteservice.org">openrouteservice.org</a> by HeiGIT');
    const line = L.polyline(route.timed.map((p) => [p.lat, p.lon]), { color: M.KINDS[route.kind].color, weight: 4 }).addTo(map);
    resolved.places.forEach((p, i) => L.circleMarker([p.lat, p.lon], { radius: 6, color: "#fff", weight: 2, fillColor: i ? (i === resolved.places.length - 1 ? "#e5372b" : "#111d36") : "#30b955", fillOpacity: 1 }).addTo(map));
    map.fitBounds(line.getBounds(), { padding: [20, 20] });
  }

  $("imcreate").onclick = async () => {
    const b = $("imcreate");
    b.disabled = true; b.textContent = "Creating…"; err("");
    try {
      const [y, mo, d] = $("imdate").value.split("-").map(Number), [h, mi] = $("imtime").value.split(":").map(Number);
      const start = new Date(y, mo - 1, d, h || 0, mi || 0);
      if (isNaN(start)) throw new Error("Enter a valid date and time.");
      const dur = parseDur($("imdur").value) || route.duration;
      const rec = await createTrip(ctx, resolved.places, route, start, dur / route.duration);
      close();
      ctx.onCreated(rec);
    } catch (e) { console.error(e); err(e.message || "Couldn't create the trip."); b.disabled = false; b.textContent = "Create trip"; }
  };
}

/** Builds the trip in the app's format and saves it to users/{uid}/trips. */
async function createTrip(ctx, places, route, start, scale) {
  const kind = route.kind;
  const dt = kind === "airplane" ? 10 : kind === "foot" ? 3 : 5;
  const total = route.duration * scale;
  const pts = samplePoints(route.timed, start, Math.max(dt, Math.ceil(total / 60000)), scale);
  const stats = M.computeStats(pts, kind);

  const short = (n) => String(n).split(",")[0].trim();
  let from = short(places[0].name), to = short(places.at(-1).name);
  if (kind === "airplane") {
    const a = M.nearestAirport(places[0].lat, places[0].lon), b = M.nearestAirport(places.at(-1).lat, places.at(-1).lon);
    from = a ? a.iata : ""; to = b ? b.iata : "";
  }
  const now = new Date(Math.floor(Date.now() / 1000) * 1000);
  const id = crypto.randomUUID().toUpperCase();
  const statsJSON = {};
  for (const [k, v] of Object.entries(stats)) if (v != null) statsJSON[k] = v instanceof Date ? M.isoSec(v) : v;
  const via = places.length > 2 ? `Via ${places.slice(1, -1).map((p) => short(p.name)).join(", ")}. ` : "";
  const json = {
    aircraft: "", airline: "", autoFrom: false, autoTo: false, created: M.isoSec(now), flightNumber: "",
    from, id, imported: true, isRecording: false, kind, notes: `${via}Imported from Google Maps.`, seat: "",
    stats: statsJSON, to, tripNotes: [], updatedAt: M.isoSec(now), vehicle: "",
  };
  const lines = pts.map(M.pointLine);
  const { db, fs, uid } = ctx;
  const b = fs.writeBatch(db);
  const chunks = Math.ceil(lines.length / CHUNK);
  for (let i = 0; i < chunks; i++) {
    b.set(fs.doc(db, "users", uid, "trips", id, "chunks", String(i).padStart(5, "0")), { i, csv: lines.slice(i * CHUNK, (i + 1) * CHUNK).join("\n") });
  }
  b.set(fs.doc(db, "users", uid, "trips", id), {
    json: JSON.stringify(json, null, 2), updatedAt: now.getTime() / 1000, pointCount: pts.length, chunks,
    kind, date: (stats.firstFix || start).getTime() / 1000, deleted: false,
  });
  await b.commit();
  return { json, id, points: M.parsePoints(lines.join("\n")) };
}
