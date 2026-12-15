// AeroGPS trip model for the web: the same data, labels and formats as the iOS app
// (Trip.swift, TripNote.swift, CompleteGPX.swift). Pure functions, no DOM except parseGPX (DOMParser).

export const KINDS = {
  airplane: { name: "Airplane", plural: "Flights",     filter: "Flights", untitled: "Flight",     emoji: "✈️", color: "#0a84ff", travel: "Air time" },
  car:      { name: "Car",      plural: "Drives",      filter: "Car",     untitled: "Drive",      emoji: "🚗", color: "#30b955", travel: "Driving time" },
  bus:      { name: "Bus",      plural: "Bus rides",   filter: "Bus",     untitled: "Bus ride",   emoji: "🚌", color: "#e0a800", travel: "Travel time" },
  train:    { name: "Train",    plural: "Train rides", filter: "Train",   untitled: "Train ride", emoji: "🚆", color: "#a55cd6", travel: "Travel time" },
  bike:     { name: "Bike",     plural: "Bike rides",  filter: "Bike",    untitled: "Bike ride",  emoji: "🚲", color: "#f08a00", travel: "Riding time" },
  foot:     { name: "Walk",     plural: "Walks",       filter: "Walks",   untitled: "Walk",       emoji: "🚶", color: "#26a7bd", travel: "Walking time" },
  ship:     { name: "Ship",     plural: "Ship trips",  filter: "Ship",    untitled: "Ship trip",  emoji: "⛴️", color: "#3a9fe0", travel: "Sailing time" },
  ski:      { name: "Ski",      plural: "Ski days",    filter: "Ski",     untitled: "Ski day",    emoji: "⛷️", color: "#3d4b5f", travel: "Skiing time" },
};
export const KIND_ORDER = ["airplane", "car", "bus", "train", "bike", "foot", "ship", "ski"];
export const NOTE_KINDS = {
  generic: { name: "Generic", emoji: "📝" },
  fuel:    { name: "Fueling", emoji: "⛽" },
  food:    { name: "Food",    emoji: "🍴" },
};

// ---------- Airports ----------

let airports = {};
export function setAirports(a) { airports = a || {}; }
/** {iata, name, city, country, tz} or null */
export function airport(code) {
  const c = (code || "").trim().toUpperCase();
  const a = airports[c];
  return a ? { iata: c, name: a[0], city: a[1], country: a[2], tz: a[3], lat: a[4], lon: a[5] } : null;
}

/** Nearest airport to a position, within maxKm, or null. */
export function nearestAirport(lat, lon, maxKm = 60) {
  let best = null, bd = maxKm * 1000;
  for (const [code, a] of Object.entries(airports)) {
    if (a[4] == null || Math.abs(a[4] - lat) > 1.5) continue;
    const d = distance(lat, lon, a[4], a[5]);
    if (d < bd) { bd = d; best = code; }
  }
  return best ? airport(best) : null;
}

// ---------- Trips ----------

const date = (v) => (v == null || v === "" ? null : new Date(v));
const num = (v) => (v == null || v === "" || isNaN(+v) ? null : +v);
const str = (v) => (v == null ? "" : String(v));

function normalizeNote(n) {
  return {
    id: str(n.id), date: date(n.date) || new Date(0),
    kind: NOTE_KINDS[n.kind] ? n.kind : "generic",
    text: str(n.text), lat: num(n.lat), lon: num(n.lon), alt: num(n.alt),
    price: num(n.price), currency: str(n.currency), amount: num(n.amount),
    fuelType: str(n.fuelType), food: str(n.food),
  };
}

/** A trip from the app's JSON (Firestore field `json`). Missing keys get the app's defaults. */
export function parseTripJSON(text) {
  const j = typeof text === "string" ? JSON.parse(text) : text;
  const s = j.stats || {};
  const raw = JSON.parse(JSON.stringify(j));        // the app's JSON as it is, for editing on the web
  const startedAirborne = !!s.startedAirborne, endedAirborne = !!s.endedAirborne;
  const airborneStart = date(s.airborneStart), airborneEnd = date(s.airborneEnd);
  return normalizeTrip({
    ...j,
    stats: {
      pointCount: s.pointCount || 0,
      firstFix: date(s.firstFix), lastFix: date(s.lastFix),
      takeoff: startedAirborne ? null : airborneStart,
      landing: endedAirborne ? null : airborneEnd,
      airTime: airborneStart && airborneEnd ? (airborneEnd - airborneStart) / 1000 : null,
      partialAir: startedAirborne || endedAirborne,
      distance: num(s.distance) || 0, maxSpeed: num(s.maxSpeed) || 0,
      maxAltitude: num(s.maxAltitude), minAltitude: num(s.minAltitude),
      maxClimb: num(s.maxClimb) || 0, maxDescent: num(s.maxDescent) || 0,
      longestGap: num(s.longestGap) || 0, movingTime: num(s.movingTime),
      ascent: num(s.ascent), descent: num(s.descent),
      startLat: num(s.startLat), startLon: num(s.startLon),
    },
  }, raw);
}

function normalizeTrip(j, raw = null) {
  const t = {
    raw,
    id: str(j.id).toUpperCase(), created: date(j.created) || new Date(0),
    kind: KINDS[j.kind] ? j.kind : "airplane",
    from: str(j.from), to: str(j.to), flightNumber: str(j.flightNumber), airline: str(j.airline),
    aircraft: str(j.aircraft), seat: str(j.seat), vehicle: str(j.vehicle), notes: str(j.notes),
    tripNotes: (j.tripNotes || []).map(normalizeNote).sort((a, b) => a.date - b.date),
    autoFrom: !!j.autoFrom, autoTo: !!j.autoTo, updatedAt: date(j.updatedAt), imported: !!j.imported,
    isRecording: !!j.isRecording, stats: j.stats,
  };
  const s = t.stats;
  s.duration = s.firstFix && s.lastFix ? (s.lastFix - s.firstFix) / 1000 : null;
  return t;
}

export const isFlight = (t) => t.kind === "airplane";
export const tripDate = (t) => t.stats.firstFix || t.created;
export const fromAirport = (t) => (isFlight(t) ? airport(t.from) : null);
export const toAirport = (t) => (isFlight(t) ? airport(t.to) : null);
export const travelTime = (t) => (isFlight(t) ? t.stats.airTime : t.stats.movingTime);

export function route(t) {
  if (isFlight(t)) return `${t.from ? t.from.toUpperCase() : "???"} → ${t.to ? t.to.toUpperCase() : "???"}`;
  if (!t.from && !t.to) return KINDS[t.kind].untitled;
  return `${t.from || "…"} → ${t.to || "…"}`;
}
export function title(t) {
  return isFlight(t) && t.flightNumber ? `${route(t)}  ${t.flightNumber.toUpperCase()}` : route(t);
}
export function routeDistance(t) {
  const a = fromAirport(t), b = toAirport(t);
  return a && b ? distance(a.lat, a.lon, b.lat, b.lon) : null;
}

/** "2026-11-14 BGO-AMS DY604" (the app's file name). */
export function fileName(t) {
  const parts = [isoDay(tripDate(t))];
  if (isFlight(t)) {
    if (t.from || t.to) parts.push(`${t.from || "XXX"}-${t.to || "XXX"}`);
    if (t.flightNumber) parts.push(t.flightNumber);
  } else {
    parts.push(!t.from && !t.to ? KINDS[t.kind].untitled : `${t.from || "start"}-${t.to || "end"}`);
  }
  const n = parts.join(" ");
  return (isFlight(t) ? n.toUpperCase() : n).replace(/[\/\\:*?"<>|]/g, "_");
}

// ---------- Points ----------

/** Points from the app's CSV lines: t,lat,lon,alt,hAcc,vAcc,spd,spdAcc,crs (negative = invalid). */
export function parsePoints(csv) {
  const out = [];
  for (const line of csv.split("\n")) {
    const f = line.split(",");
    if (f.length < 9) continue;
    const v = f.map(Number);
    if (v.slice(0, 9).some((x) => isNaN(x))) continue;
    out.push({ t: v[0], lat: v[1], lon: v[2], alt: v[3], hAcc: v[4], vAcc: v[5], spd: v[6], spdAcc: v[7], crs: v[8] });
  }
  return out;
}

export function distance(lat1, lon1, lat2, lon2) {
  const R = 6371008.8, r = Math.PI / 180;
  const dLat = (lat2 - lat1) * r, dLon = (lon2 - lon1) * r;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** Great-circle points from a to b (for the dashed planned route of a flight). */
export function greatCircle(a, b, n = 64) {
  const r = Math.PI / 180;
  const [φ1, λ1, φ2, λ2] = [a[0] * r, a[1] * r, b[0] * r, b[1] * r];
  const d = 2 * Math.asin(Math.sqrt(Math.sin((φ2 - φ1) / 2) ** 2 + Math.cos(φ1) * Math.cos(φ2) * Math.sin((λ2 - λ1) / 2) ** 2));
  if (d < 1e-9) return [a, b];
  const out = [];
  let prevLon = null;
  for (let i = 0; i <= n; i++) {
    const f = i / n, A = Math.sin((1 - f) * d) / Math.sin(d), B = Math.sin(f * d) / Math.sin(d);
    const x = A * Math.cos(φ1) * Math.cos(λ1) + B * Math.cos(φ2) * Math.cos(λ2);
    const y = A * Math.cos(φ1) * Math.sin(λ1) + B * Math.cos(φ2) * Math.sin(λ2);
    const z = A * Math.sin(φ1) + B * Math.sin(φ2);
    let lon = Math.atan2(y, x) / r;
    if (prevLon != null) while (lon - prevLon > 180) lon -= 360;
    if (prevLon != null) while (lon - prevLon < -180) lon += 360;
    prevLon = lon;
    out.push([Math.atan2(z, Math.hypot(x, y)) / r, lon]);
  }
  return out;
}

// ---------- Notes ----------

export const noteUnit = (n) => (n.fuelType === "Electric" ? "kWh" : "L");
export const noteHasPosition = (n) => n.lat != null && n.lon != null;

export function noteHeadline(n) {
  const priceText = n.price != null ? money(n.price, n.currency) : null;
  if (n.kind === "fuel") {
    const parts = [];
    const what = [n.amount != null ? `${decimal(n.amount)} ${noteUnit(n)}` : null, n.fuelType || null].filter(Boolean).join(" ");
    if (what) parts.push(what);
    if (priceText) {
      const up = n.price != null && n.amount > 0 ? n.price / n.amount : null;
      parts.push(up != null ? `${priceText} (${money(up, n.currency, 3)}/${noteUnit(n)})` : priceText);
    }
    return parts.length ? parts.join(" · ") : "Fueling";
  }
  if (n.kind === "food") {
    const parts = [n.food || null, priceText].filter(Boolean);
    return parts.length ? parts.join(" · ") : "Food";
  }
  return n.text || "Note";
}
export const noteDetail = (n) => (n.kind === "generic" || !n.text ? null : n.text);

/** {fuel, food, total: {currency: sum}, fuelAmount: {unit: sum}} */
export function noteCosts(notes) {
  const c = { fuel: {}, food: {}, fuelAmount: {}, total: {} };
  const add = (o, k, v) => (o[k] = (o[k] || 0) + v);
  for (const n of notes) {
    if (n.kind === "fuel") {
      if (n.price != null) { add(c.fuel, n.currency, n.price); add(c.total, n.currency, n.price); }
      if (n.amount != null) add(c.fuelAmount, noteUnit(n), n.amount);
    } else if (n.kind === "food" && n.price != null) {
      add(c.food, n.currency, n.price); add(c.total, n.currency, n.price);
    }
  }
  return c;
}
export const sumsText = (o) => {
  const k = Object.keys(o).sort();
  return k.length ? k.map((c) => money(o[c], c)).join(" + ") : "—";
};

// ---------- Formatting (Fmt) ----------

const grp = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
export const group = (v) => grp.format(Math.round(v));
export const decimal = (v) => new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(v);

export function money(v, currency, decimals = 2) {
  const code = (currency || "").trim().toUpperCase();
  if (/^[A-Z]{3}$/.test(code)) {
    try {
      return new Intl.NumberFormat(undefined, { style: "currency", currency: code,
        minimumFractionDigits: decimals, maximumFractionDigits: decimals }).format(v);
    } catch { /* unknown code */ }
  }
  const n = v.toFixed(decimals);
  return code ? `${n} ${currency}` : n;
}

export function duration(s) {
  if (s == null || s < 0) return "—";
  const total = Math.round(s), h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60);
  if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`;
  if (m > 0) return `${m}m`;
  return `${total}s`;
}
export function speed(mps, kind = "airplane") {
  if (!(mps > 0)) return "—";
  return kind === "airplane"
    ? `${(mps * 1.943844).toFixed(0)} kt  (${(mps * 3.6).toFixed(0)} km/h)`
    : `${(mps * 3.6).toFixed(0)} km/h  (${(mps * 2.236936).toFixed(0)} mph)`;
}
export function altitude(m, kind = "airplane") {
  if (m == null) return "—";
  return kind === "airplane" ? `${group(m * 3.28084)} ft  (${group(m)} m)` : `${group(m)} m  (${group(m * 3.28084)} ft)`;
}
export const speedShort = (mps, kind) => (mps > 0 ? (kind === "airplane" ? `${group(mps * 1.943844)} kt` : `${group(mps * 3.6)} km/h`) : "—");
export const altitudeShort = (m, kind) => (m == null ? "—" : kind === "airplane" ? `${group(m * 3.28084)} ft` : `${group(m)} m`);
export const distanceText = (m) => (m > 0 ? `${group(m / 1000)} km  (${group(m / 1852)} nm)` : "—");
export const vspeed = (mps) => (mps > 0 ? `${group(mps * 196.85)} ft/min` : "—");

export const isoDay = (d) => {
  const p = (x) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};
export const dateText = (d) => d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
export const dateTimeText = (d) => d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
export const timeText = (d) => d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });

/** "HH:mm CET" in the airport's time zone when known. */
export function localTime(d, ap) {
  const o = { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "short" };
  if (ap && ap.tz) o.timeZone = ap.tz;
  try { return new Intl.DateTimeFormat("en-GB", o).format(d); }
  catch { delete o.timeZone; return new Intl.DateTimeFormat("en-GB", o).format(d); }
}

// ---------- Complete GPX (same output as CompleteGPX.swift) ----------

export const NS = "https://quantag-it.com/xmlns/aerogps/1";
const xml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const iso = (d) => d.toISOString().replace(/\.\d{3}Z$/, "Z");
const isoFrac = (t) => new Date(Math.round(t * 1000)).toISOString();
const fx = (v, n) => (Object.is(+v, -0) ? "-" : "") + (+v).toFixed(n);  // keeps "-0.0" like Swift

function noteElement(n) {
  let s = `<ag:note id="${xml(n.id)}" kind="${n.kind}" time="${iso(n.date)}"`;
  if (n.price != null) s += ` price="${fx(n.price, 2)}"`;
  if (n.price != null && n.currency) s += ` currency="${xml(n.currency)}"`;
  if (n.kind === "fuel") {
    if (n.amount != null) s += ` amount="${fx(n.amount, 2)}"`;
    if (n.fuelType) s += ` fuelType="${xml(n.fuelType)}" unit="${noteUnit(n)}"`;
  }
  s += ">";
  if (n.text) s += `<ag:text>${xml(n.text)}</ag:text>`;
  if (n.kind === "food" && n.food) s += `<ag:food>${xml(n.food)}</ag:food>`;
  return s + "</ag:note>";
}

function statsAttributes(s) {
  const d = (v) => (v ? iso(v) : null), f = (v, n) => (v == null ? null : fx(v, n));
  const pairs = [
    ["firstFix", d(s.firstFix)], ["lastFix", d(s.lastFix)], ["takeoff", d(s.takeoff)], ["landing", d(s.landing)],
    ["airTime", f(s.airTime, 0)], ["movingTime", f(s.movingTime, 0)], ["distance", f(s.distance, 0)],
    ["maxSpeed", f(s.maxSpeed, 2)], ["maxAltitude", f(s.maxAltitude, 1)], ["minAltitude", f(s.minAltitude, 1)],
    ["maxClimb", f(s.maxClimb, 2)], ["maxDescent", f(s.maxDescent, 2)], ["ascent", f(s.ascent, 0)],
    ["descent", f(s.descent, 0)], ["longestGap", f(s.longestGap, 0)], ["pointCount", String(s.pointCount)],
  ];
  return pairs.filter(([, v]) => v != null).map(([k, v]) => ` ${k}="${v}"`).join("");
}

export function makeCompleteGPX(t, pts) {
  const o = [];
  const name = xml(title(t));
  o.push('<?xml version="1.0" encoding="UTF-8"?>\n');
  o.push(`<gpx version="1.1" creator="AeroGPS" xmlns="http://www.topografix.com/GPX/1/1" xmlns:ag="${NS}">\n`);
  o.push("  <metadata>\n", `    <name>${name}</name>\n`);
  const desc = [t.airline, t.aircraft, t.vehicle, t.notes].filter(Boolean).join(" · ");
  if (desc) o.push(`    <desc>${xml(desc)}</desc>\n`);
  o.push(`    <time>${iso(tripDate(t))}</time>\n`);
  if (pts.length) {
    let a = pts[0].lat, b = pts[0].lat, c = pts[0].lon, d = pts[0].lon;
    for (const p of pts) { a = Math.min(a, p.lat); b = Math.max(b, p.lat); c = Math.min(c, p.lon); d = Math.max(d, p.lon); }
    o.push(`    <bounds minlat="${fx(a, 7)}" minlon="${fx(c, 7)}" maxlat="${fx(b, 7)}" maxlon="${fx(d, 7)}"/>\n`);
  }
  o.push("    <extensions>\n");
  let tr = `      <ag:trip version="1" id="${xml(t.id)}" kind="${t.kind}" created="${iso(t.created)}"`;
  if (t.updatedAt) tr += ` updated="${iso(t.updatedAt)}"`;
  if (t.autoFrom) tr += ' autoFrom="true"';
  if (t.autoTo) tr += ' autoTo="true"';
  if (t.imported) tr += ' imported="true"';
  o.push(tr + ">\n");
  for (const [tag, v] of [["from", t.from], ["to", t.to], ["flightNumber", t.flightNumber], ["airline", t.airline],
    ["aircraft", t.aircraft], ["seat", t.seat], ["vehicle", t.vehicle], ["comment", t.notes]]) {
    if (v) o.push(`        <ag:${tag}>${xml(v)}</ag:${tag}>\n`);
  }
  o.push(`        <ag:stats${statsAttributes(t.stats)}/>\n`);
  for (const n of t.tripNotes) if (!noteHasPosition(n)) o.push(`        ${noteElement(n)}\n`);
  o.push("      </ag:trip>\n", "    </extensions>\n", "  </metadata>\n");
  for (const n of t.tripNotes) {
    if (!noteHasPosition(n)) continue;
    let w = `  <wpt lat="${fx(n.lat, 7)}" lon="${fx(n.lon, 7)}">`;
    if (n.alt != null) w += `<ele>${fx(n.alt, 1)}</ele>`;
    w += `<time>${iso(n.date)}</time><name>${xml(NOTE_KINDS[n.kind].emoji + " " + noteHeadline(n))}</name>`;
    const dt = noteDetail(n);
    if (dt) w += `<desc>${xml(dt)}</desc>`;
    o.push(w + `<type>${NOTE_KINDS[n.kind].name}</type><extensions>${noteElement(n)}</extensions></wpt>\n`);
  }
  o.push("  <trk>\n", `    <name>${name}</name>\n`, `    <type>${t.kind}</type>\n`, "    <trkseg>\n");
  for (const p of pts) {
    let s = `      <trkpt lat="${fx(p.lat, 7)}" lon="${fx(p.lon, 7)}">`;
    if (p.vAcc >= 0) s += `<ele>${fx(p.alt, 1)}</ele>`;
    s += `<time>${isoFrac(p.t)}</time><extensions><ag:p`;
    if (p.spd >= 0) s += ` s="${fx(p.spd, 2)}"`;
    if (p.crs >= 0) s += ` c="${fx(p.crs, 1)}"`;
    if (p.hAcc >= 0) s += ` h="${fx(p.hAcc, 1)}"`;
    s += p.vAcc >= 0 ? ` v="${fx(p.vAcc, 1)}"` : ` a="${fx(p.alt, 1)}"`;
    if (p.spdAcc >= 0) s += ` sa="${fx(p.spdAcc, 2)}"`;
    o.push(s + "/></extensions></trkpt>\n");
  }
  o.push("    </trkseg>\n", "  </trk>\n", "</gpx>\n");
  return o.join("");
}

// ---------- Reading a GPX file (Complete GPX, or any GPX track) ----------

/** {trip, points} from a GPX file. AeroGPS Complete GPX restores everything; other GPX files give the track. */
export function parseGPX(text, fallbackName = "") {
  const doc = new DOMParser().parseFromString(text, "application/xml");
  if (doc.getElementsByTagName("parsererror").length || doc.documentElement.localName !== "gpx") {
    throw new Error("This is not a GPX file.");
  }
  const kids = (el, name, ns) => [...el.children].filter((c) => c.localName === name && (!ns || c.namespaceURI === ns));
  const first = (el, name, ns) => (el ? kids(el, name, ns)[0] || null : null);
  const textOf = (el) => (el ? el.textContent : "");

  const notes = [];
  const noteFrom = (el, pos) => {
    const g = (k) => el.getAttribute(k);
    return normalizeNote({
      id: g("id"), kind: g("kind"), date: g("time"), price: g("price"), currency: g("currency"),
      amount: g("amount"), fuelType: g("fuelType"),
      text: textOf(first(el, "text", NS)), food: textOf(first(el, "food", NS)), ...pos,
    });
  };

  const points = [];
  for (const trk of doc.getElementsByTagNameNS("*", "trkpt")) {
    const ele = first(trk, "ele"), time = first(trk, "time");
    const p = first(first(trk, "extensions"), "p", NS);
    const a = (k) => (p && p.hasAttribute(k) ? +p.getAttribute(k) : -1);
    const t = time ? Date.parse(textOf(time)) / 1000 : NaN;
    if (isNaN(t)) continue;
    points.push({
      t, lat: +trk.getAttribute("lat"), lon: +trk.getAttribute("lon"),
      alt: ele ? +textOf(ele) : (p && p.hasAttribute("a") ? +p.getAttribute("a") : 0),
      hAcc: p ? a("h") : 5, vAcc: ele ? (p ? a("v") : 5) : -1,
      spd: a("s"), spdAcc: a("sa"), crs: a("c"),
    });
  }
  points.sort((x, y) => x.t - y.t);

  const meta = first(doc.documentElement, "metadata");
  const agTrip = first(first(meta, "extensions"), "trip", NS);
  if (agTrip) {
    for (const w of kids(doc.documentElement, "wpt")) {
      const n = first(first(w, "extensions"), "note", NS);
      const ele = first(w, "ele");
      if (n) notes.push(noteFrom(n, { lat: w.getAttribute("lat"), lon: w.getAttribute("lon"), alt: ele ? textOf(ele) : null }));
    }
    for (const n of kids(agTrip, "note", NS)) notes.push(noteFrom(n, {}));
    const f = (k) => textOf(first(agTrip, k, NS));
    const st = first(agTrip, "stats", NS);
    const sa = (k) => (st && st.hasAttribute(k) ? st.getAttribute(k) : null);
    const takeoff = date(sa("takeoff")), landing = date(sa("landing")), airTime = num(sa("airTime"));
    const trip = normalizeTrip({
      id: agTrip.getAttribute("id"), kind: agTrip.getAttribute("kind"), created: agTrip.getAttribute("created"),
      updatedAt: agTrip.getAttribute("updated"), autoFrom: agTrip.getAttribute("autoFrom") === "true",
      autoTo: agTrip.getAttribute("autoTo") === "true", imported: agTrip.getAttribute("imported") === "true",
      from: f("from"), to: f("to"), flightNumber: f("flightNumber"), airline: f("airline"), aircraft: f("aircraft"),
      seat: f("seat"), vehicle: f("vehicle"), notes: f("comment"), tripNotes: notes,
      stats: {
        pointCount: num(sa("pointCount")) ?? points.length,
        firstFix: date(sa("firstFix")), lastFix: date(sa("lastFix")), takeoff, landing, airTime,
        partialAir: airTime != null && (!takeoff || !landing),
        distance: num(sa("distance")) || 0, maxSpeed: num(sa("maxSpeed")) || 0,
        maxAltitude: num(sa("maxAltitude")), minAltitude: num(sa("minAltitude")),
        maxClimb: num(sa("maxClimb")) || 0, maxDescent: num(sa("maxDescent")) || 0,
        longestGap: num(sa("longestGap")) || 0, movingTime: num(sa("movingTime")),
        ascent: num(sa("ascent")), descent: num(sa("descent")),
      },
    });
    return { trip, points };
  }

  // Any other GPX: the track with basic statistics.
  if (!points.length) throw new Error("The file has no track points.");
  let dist = 0, maxSpd = 0, maxAlt = null, minAlt = null, gap = 0;
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (p.vAcc >= 0) { maxAlt = maxAlt == null ? p.alt : Math.max(maxAlt, p.alt); minAlt = minAlt == null ? p.alt : Math.min(minAlt, p.alt); }
    if (i) {
      const q = points[i - 1], d = distance(q.lat, q.lon, p.lat, p.lon), dt = p.t - q.t;
      dist += d; gap = Math.max(gap, dt);
      maxSpd = Math.max(maxSpd, p.spd >= 0 ? p.spd : dt > 0 ? d / dt : 0);
    }
  }
  const trkType = textOf(first(first(doc.documentElement, "trk"), "type"));
  const name = textOf(first(first(doc.documentElement, "trk"), "name")) || textOf(first(meta, "name")) || fallbackName;
  return {
    trip: normalizeTrip({
      id: crypto.randomUUID().toUpperCase(), kind: KINDS[trkType] ? trkType : "car", created: new Date(points[0].t * 1000), from: name,
      stats: {
        pointCount: points.length, firstFix: new Date(points[0].t * 1000), lastFix: new Date(points.at(-1).t * 1000),
        takeoff: null, landing: null, airTime: null, partialAir: false, distance: dist, maxSpeed: maxSpd,
        maxAltitude: maxAlt, minAltitude: minAlt, maxClimb: 0, maxDescent: 0, longestGap: gap,
        movingTime: null, ascent: null, descent: null,
      },
    }),
    points,
  };
}

// ---------- Statistics (same algorithm as TripStats.compute in the app, version 2) ----------

export const MOVING_SPEED = { foot: 0.4, bike: 1.0 };   // m/s; everything else 1.5
const AIRBORNE_SPEED = 35;

/** Trip statistics as the app stores them (dates as Date). */
export function computeStats(pts, kind) {
  const movingSpeed = MOVING_SPEED[kind] ?? 1.5;
  const s = { version: 2, pointCount: pts.length, startedAirborne: false, endedAirborne: false, distance: 0,
              maxSpeed: 0, maxClimb: 0, maxDescent: 0, longestGap: 0 };
  if (!pts.length) return s;
  const D = (t) => new Date(t * 1000);
  s.firstFix = D(pts[0].t); s.lastFix = D(pts.at(-1).t);
  for (let i = 1; i < pts.length; i++) s.longestGap = Math.max(s.longestGap, pts[i].t - pts[i - 1].t);

  const goodPos = (p) => p.hAcc >= 0 && p.hAcc <= 100, goodAlt = (p) => p.vAcc >= 0 && p.vAcc <= 50;
  const good = pts.filter(goodPos);
  if (good.length) { s.startLat = good[0].lat; s.startLon = good[0].lon; s.endLat = good.at(-1).lat; s.endLon = good.at(-1).lon; }
  let prev = null, rejected = 0;
  for (const p of good) {
    if (!prev) { prev = p; continue; }
    const d = distance(prev.lat, prev.lon, p.lat, p.lon), dt = p.t - prev.t;
    if (dt > 0 && d / dt < 400) { s.distance += d; prev = p; rejected = 0; }
    else if (++rejected >= 5) { prev = p; rejected = 0; }
  }
  for (const p of pts) if (p.spd >= 0 && p.spd < 400 && goodPos(p) && (p.spdAcc < 0 || p.spdAcc <= 5)) s.maxSpeed = Math.max(s.maxSpeed, p.spd);

  const alts = pts.filter(goodAlt);
  if (alts.length) {
    s.maxAltitude = Math.max(...alts.map((p) => p.alt)); s.minAltitude = Math.min(...alts.map((p) => p.alt));
    let ref = alts[0].alt, up = 0, down = 0;
    for (const p of alts) { if (p.alt > ref + 10) { up += p.alt - ref; ref = p.alt; } else if (p.alt < ref - 10) { down += ref - p.alt; ref = p.alt; } }
    s.ascent = up; s.descent = down;
  }
  let moving = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i], dt = b.t - a.t;
    if (dt > 0 && dt <= 30 && a.spd >= movingSpeed && b.spd >= movingSpeed) moving += dt;
  }
  s.movingTime = moving;
  for (let i = 0, j = 0; i < alts.length; i++) {
    if (j < i) j = i;
    while (j < alts.length - 1 && alts[j].t - alts[i].t < 30) j++;
    const dt = alts[j].t - alts[i].t;
    if (dt < 30 || dt > 90) continue;
    const rate = (alts[j].alt - alts[i].alt) / dt;
    if (Math.abs(rate) >= 100) continue;
    s.maxClimb = Math.max(s.maxClimb, rate); s.maxDescent = Math.max(s.maxDescent, -rate);
  }
  const sp = pts.filter((p) => p.spd >= 0), fast = (k) => sp[k].spd >= AIRBORNE_SPEED;
  const sustained = (k, fwd) => {
    let n = 0, f = 0;
    for (let m = k; m >= 0 && m < sp.length && Math.abs(sp[m].t - sp[k].t) <= 120; m += fwd ? 1 : -1) { n++; if (fast(m)) f++; }
    return f >= 0.75 * n;
  };
  let a = -1, b = -1;
  for (let k = 0; k < sp.length; k++) if (fast(k) && sustained(k, true)) { a = k; break; }
  for (let k = sp.length - 1; k >= 0; k--) if (fast(k) && sustained(k, false)) { b = k; break; }
  if (a >= 0 && b >= 0 && a <= b) {
    s.airborneStart = D(sp[a].t); s.airborneEnd = D(sp[b].t);
    s.startedAirborne = a === 0; s.endedAirborne = b === sp.length - 1;
    if (!s.startedAirborne) { s.takeoffLat = sp[a].lat; s.takeoffLon = sp[a].lon; }
    if (!s.endedAirborne) { s.landingLat = sp[b].lat; s.landingLon = sp[b].lon; }
  }
  return s;
}

/** ISO 8601 without fractions, as the app's JSONEncoder writes dates. */
export const isoSec = (d) => d.toISOString().replace(/\.\d{3}Z$/, "Z");

/** A point as the app's CSV line: t,lat,lon,alt,hAcc,vAcc,spd,spdAcc,crs */
export const pointLine = (p) => [p.t.toFixed(2), p.lat.toFixed(7), p.lon.toFixed(7), p.alt.toFixed(1), p.hAcc.toFixed(1),
  p.vAcc.toFixed(1), p.spd.toFixed(2), p.spdAcc.toFixed(2), p.crs.toFixed(1)].join(",");
