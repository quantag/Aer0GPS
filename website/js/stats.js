// Statistics tab: how far, how long, by what — over all trips or a year / month.
// Charts are plain SVG. Colours per type of trip come from CSS variables (--k-<kind>), a palette checked
// for colour-blind separation in light and dark mode; every chart also names the types in text.

import * as M from "./model.js?v=202612100929";

const EARTH_KM = 40075, MOON_KM = 384400;
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const nf = (n, d = 0) => n.toLocaleString(undefined, { maximumFractionDigits: d, minimumFractionDigits: d });
const kmText = (m) => `${nf(m / 1000, m < 10000 ? 1 : 0)} km`;
const color = (k) => `var(--k-${k})`;

function hours(s) {
  const h = Math.floor(s / 3600), m = Math.round((s % 3600) / 60);
  return h >= 48 ? `${nf(h)}h` : h ? `${h}h ${String(m).padStart(2, "0")}m` : `${m}m`;
}
const travel = (t) => M.travelTime(t) ?? t.stats.duration ?? 0;
const start = (t) => M.tripDate(t);

// ---------- data ----------

/** Buckets for the bar chart: days of a month, months of a year, or months / years of everything. */
function buckets(trips, period) {
  const ds = trips.map(start);
  if (!ds.length) return { unit: "month", list: [] };
  const [py, pm] = period ? period.split("-").map(Number) : [];
  const list = [];
  if (pm) {
    const days = new Date(py, pm, 0).getDate();
    for (let d = 1; d <= days; d++) list.push({ key: `${py}-${pm}-${d}`, label: String(d), long: new Date(py, pm - 1, d).toLocaleDateString(undefined, { day: "numeric", month: "long" }) });
    return { unit: "day", list, keyOf: (t) => { const d = start(t); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`; } };
  }
  const months = (y0, m0, y1, m1) => {
    for (let y = y0, m = m0; y < y1 || (y === y1 && m <= m1); m === 12 ? (y++, (m = 1)) : m++) {
      const d = new Date(y, m - 1, 1);
      list.push({ key: `${y}-${m}`, label: d.toLocaleDateString(undefined, { month: "short" }), year: y, month: m,
                  long: d.toLocaleDateString(undefined, { month: "long", year: "numeric" }) });
    }
  };
  const keyM = (t) => { const d = start(t); return `${d.getFullYear()}-${d.getMonth() + 1}`; };
  if (py) { months(py, 1, py, 12); return { unit: "month", list, keyOf: keyM }; }
  const lo = new Date(Math.min(...ds)), hi = new Date(Math.max(...ds));
  const span = (hi.getFullYear() - lo.getFullYear()) * 12 + hi.getMonth() - lo.getMonth() + 1;
  if (span > 36) {
    for (let y = lo.getFullYear(); y <= hi.getFullYear(); y++) list.push({ key: String(y), label: String(y), long: String(y) });
    return { unit: "year", list, keyOf: (t) => String(start(t).getFullYear()) };
  }
  // At least 6 months, ending with the last trip's month.
  const first = new Date(hi.getFullYear(), hi.getMonth() - Math.max(5, span - 1), 1);
  months(first.getFullYear(), first.getMonth() + 1, hi.getFullYear(), hi.getMonth() + 1);
  return { unit: "month", list, keyOf: keyM };
}

export function compute(trips, period, kinds) {
  const st = { count: trips.length, distance: 0, time: 0, byKind: {}, places: new Map(), countries: new Set(), airports: new Set(),
               maxAlt: null, maxSpd: null, longest: null, longestTime: null, weekday: [0, 0, 0, 0, 0, 0, 0], days: new Set() };
  for (const t of trips) {
    const s = t.stats, time = travel(t);
    st.distance += s.distance || 0; st.time += time;
    const k = (st.byKind[t.kind] = st.byKind[t.kind] || { count: 0, distance: 0, time: 0 });
    k.count++; k.distance += s.distance || 0; k.time += time;
    if (t.kind === "airplane" && s.maxAltitude != null && (!st.maxAlt || s.maxAltitude > st.maxAlt.v)) st.maxAlt = { v: s.maxAltitude, t };
    if (s.maxSpeed > 0 && (!st.maxSpd || s.maxSpeed > st.maxSpd.v)) st.maxSpd = { v: s.maxSpeed, t };
    if (s.distance > 0 && (!st.longest || s.distance > st.longest.stats.distance)) st.longest = t;
    if (time > 0 && (!st.longestTime || time > travel(st.longestTime))) st.longestTime = t;
    const d = start(t);
    st.weekday[(d.getDay() + 6) % 7]++;
    st.days.add(d.toDateString());
    for (const [a, name] of [[M.fromAirport(t), t.from], [M.toAirport(t), t.to]]) {
      if (a) { st.airports.add(a.iata || a.name); if (a.country) st.countries.add(a.country); }
      const place = (a && (a.city || a.name)) || (name || "").trim();
      if (place) st.places.set(place, (st.places.get(place) || 0) + 1);
    }
  }
  st.kinds = kinds.filter((k) => st.byKind[k]);
  const b = buckets(trips, period);
  st.unit = b.unit;
  st.bars = b.list.map((x) => ({ ...x, byKind: {}, total: 0 }));
  const idx = new Map(st.bars.map((x, i) => [x.key, i]));
  for (const t of trips) {
    const i = idx.get(b.keyOf(t));
    if (i == null) continue;
    const bar = st.bars[i];
    bar.byKind[t.kind] = (bar.byKind[t.kind] || 0) + (t.stats.distance || 0) / 1000;
    bar.total += (t.stats.distance || 0) / 1000;
  }
  // Odometer: total distance after each trip
  let run = 0;
  st.odometer = [...trips].sort((a, b2) => start(a) - start(b2)).map((t) => ({ t, d: start(t), km: (run += (t.stats.distance || 0) / 1000) }));
  return st;
}

// ---------- charts ----------

function niceMax(v) {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v)), f = v / p;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * p;
}

/** Stacked bars: distance per day / month / year, one colour per type. */
function barsSVG(st, kindsInfo, W = 720) {
  const H = 260, L = 46, R = 8, T = 14, B = 26;
  const n = st.bars.length, max = niceMax(Math.max(...st.bars.map((b) => b.total), 0));
  const cw = (W - L - R) / Math.max(n, 1), bw = Math.max(3, Math.min(36, cw * 0.66));
  const y = (v) => T + (H - T - B) * (1 - v / max);
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => f * max);
  const every = Math.max(1, Math.ceil(n / Math.max(4, Math.floor((W - L - R) / 44))));
  let s = `<svg viewBox="0 0 ${W} ${H}" class="st-svg" role="img" aria-label="Distance per ${st.unit}">`;
  for (const v of ticks) {
    s += `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" class="st-grid"/>` +
         `<text x="${L - 6}" y="${y(v) + 4}" class="st-ax" text-anchor="end">${nf(v)}</text>`;
  }
  st.bars.forEach((b, i) => {
    const x = L + cw * i + (cw - bw) / 2;
    let base = 0;
    const present = st.kinds.filter((k) => b.byKind[k] > 0);
    present.forEach((k, j) => {
      const v = b.byKind[k], y0 = y(base), y1 = y(base + v), h = Math.max(0, y0 - y1 - (j ? 2 : 0));   // 2px gap between segments
      const top = j === present.length - 1;
      if (h > 0) {
        s += top
          ? `<path d="M${x},${y0 - (j ? 2 : 0)} V${y1 + Math.min(4, h)} q0,-4 4,-4 H${x + bw - 4} q4,0 4,4 V${y0 - (j ? 2 : 0)} Z" fill="${color(k)}"/>`
          : `<rect x="${x}" y="${y1}" width="${bw}" height="${h}" fill="${color(k)}"/>`;
      }
      base += v;
    });
    if (i % every === 0) s += `<text x="${x + bw / 2}" y="${H - 8}" class="st-ax" text-anchor="middle">${esc(b.label)}</text>`;
    // hover target: the whole column
    s += `<rect x="${L + cw * i}" y="${T}" width="${cw}" height="${H - T - B}" class="st-hit" data-tip="${esc(JSON.stringify({
      t: b.long, rows: present.map((k) => [k, b.byKind[k]]), total: b.total }))}"/>`;
  });
  // label the tallest bar only
  const top = st.bars.reduce((a, b) => (b.total > (a?.total ?? 0) ? b : a), null);
  if (top && top.total > 0) {
    const i = st.bars.indexOf(top), x = L + cw * i + cw / 2;
    s += `<text x="${x}" y="${y(top.total) - 5}" class="st-val" text-anchor="middle">${nf(top.total)} km</text>`;
  }
  return s + "</svg>";
}

/** Donut: share of distance / trips / time per type, labelled in the table beside it. */
function donutSVG(st, metric, kindsInfo) {
  const val = (k) => (metric === "count" ? st.byKind[k].count : metric === "time" ? st.byKind[k].time : st.byKind[k].distance);
  const total = st.kinds.reduce((a, k) => a + val(k), 0) || 1;
  const R = 92, r = 58, C = 110;
  let a0 = -Math.PI / 2, s = `<svg viewBox="0 0 220 220" class="st-donut" role="img" aria-label="Share by type">`;
  const pt = (rad, a) => [C + rad * Math.cos(a), C + rad * Math.sin(a)];
  for (const k of st.kinds) {
    const f = val(k) / total;
    if (f <= 0) continue;
    if (f >= 0.9999) {
      s += `<circle cx="${C}" cy="${C}" r="${(R + r) / 2}" fill="none" stroke="${color(k)}" stroke-width="${R - r}" class="st-hit" data-tip="${esc(JSON.stringify({ t: kindsInfo[k].name, pct: 100, k }))}"/>`;
      break;
    }
    const a1 = a0 + f * 2 * Math.PI, big = a1 - a0 > Math.PI ? 1 : 0;
    const [x0, y0] = pt(R, a0), [x1, y1] = pt(R, a1), [x2, y2] = pt(r, a1), [x3, y3] = pt(r, a0);
    s += `<path d="M${x0},${y0} A${R},${R} 0 ${big} 1 ${x1},${y1} L${x2},${y2} A${r},${r} 0 ${big} 0 ${x3},${y3} Z" fill="${color(k)}"
      class="st-seg st-hit" data-tip="${esc(JSON.stringify({ t: kindsInfo[k].name, pct: f * 100, k }))}"/>`;
    a0 = a1;
  }
  const hero = metric === "count" ? nf(st.count) : metric === "time" ? hours(st.time) : nf(st.distance / 1000);
  const unit = metric === "count" ? (st.count === 1 ? "trip" : "trips") : metric === "time" ? "travelling" : "km";
  return s + `<text x="${C}" y="${C + 4}" text-anchor="middle" class="st-hero">${esc(hero)}</text>
    <text x="${C}" y="${C + 24}" text-anchor="middle" class="st-ax">${esc(unit)}</text></svg>`;
}

/** Odometer: total distance growing trip after trip. */
function odometerSVG(st, W = 720) {
  const H = 200, L = 52, R = 12, T = 16, B = 24, pts = st.odometer;
  if (pts.length < 2) return "";
  const t0 = +pts[0].d, t1 = Math.max(+pts.at(-1).d, t0 + 1), max = niceMax(pts.at(-1).km);
  const x = (d) => L + (W - L - R) * ((+d - t0) / (t1 - t0)), y = (v) => T + (H - T - B) * (1 - v / max);
  let path = `M${x(pts[0].d)},${y(0)}`;
  for (const p of pts) path += ` H${x(p.d).toFixed(1)} V${y(p.km).toFixed(1)}`;
  let s = `<svg viewBox="0 0 ${W} ${H}" class="st-svg st-odo" role="img" aria-label="Total distance over time">`;
  for (const v of [0, 0.5, 1].map((f) => f * max)) {
    s += `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" class="st-grid"/><text x="${L - 6}" y="${y(v) + 4}" class="st-ax" text-anchor="end">${nf(v)}</text>`;
  }
  const fmt = (d) => d.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
  s += `<path d="${path} V${y(0)} Z" class="st-area"/><path d="${path}" class="st-line"/>`;
  s += `<text x="${L}" y="${H - 6}" class="st-ax">${esc(fmt(pts[0].d))}</text><text x="${W - R}" y="${H - 6}" class="st-ax" text-anchor="end">${esc(fmt(pts.at(-1).d))}</text>`;
  s += `<circle cx="${x(pts.at(-1).d)}" cy="${y(pts.at(-1).km)}" r="4.5" class="st-dot"/>`;
  s += `<text x="${x(pts.at(-1).d) - 8}" y="${y(pts.at(-1).km) - 8}" class="st-val" text-anchor="end">${nf(pts.at(-1).km)} km</text>`;
  s += `<rect x="${L}" y="${T}" width="${W - L - R}" height="${H - T - B}" class="st-hit st-odohit"/>`;
  return s + `<line class="st-cross" x1="0" x2="0" y1="${T}" y2="${H - B}" hidden/><circle class="st-dot st-crossdot" r="4" hidden/></svg>`;
}

function hbars(rows, unit) {
  const max = Math.max(...rows.map((r) => r[1]), 1);
  return `<div class="st-hb">${rows.map(([label, v]) => `<div class="st-hbr" title="${esc(label)}: ${nf(v)} ${unit}">
    <span class="st-hbl">${esc(label)}</span><span class="st-hbt"><span style="width:${(100 * v) / max}%"></span></span><b>${nf(v)}</b></div>`).join("")}</div>`;
}

// ---------- page ----------

export function render(host, trips, { period, periodTitle, kinds, kindsInfo, tripLink }) {
  // Charts are drawn at the width they are shown at, so their text stays at its normal size.
  const chartW = () => Math.max(300, Math.round((host.clientWidth || 720) - 36));
  const st = compute(trips, period, kinds);
  if (!st.count) {
    host.innerHTML = `<div class="card empty">No trips ${period ? `in ${esc(periodTitle)}` : "yet"}.</div>`;
    return;
  }
  const earth = st.distance / 1000 / EARTH_KM;
  const fun = earth >= 1 ? `${nf(earth, 1)}× around the Earth 🌍`
    : earth >= 0.05 ? `${nf(earth * 100)}% of the way around the Earth 🌍`
    : `${nf((st.distance / 1000 / MOON_KM) * 100, 2)}% of the way to the Moon 🌙`;
  const moonPct = (st.distance / 1000 / MOON_KM) * 100;
  const tile = (label, value, sub = "") => `<div class="st-tile"><div class="st-tl">${esc(label)}</div><div class="st-tv">${esc(value)}</div>${sub ? `<div class="st-ts">${esc(sub)}</div>` : ""}</div>`;
  const rec = (icon, label, value, t) => t ? `<a class="st-rec" href="${esc(tripLink(t))}"><span class="st-ri">${icon}</span><span><span class="st-tl">${esc(label)}</span>
    <b>${esc(value)}</b><span class="st-ts">${esc(M.title(t))} · ${esc(start(t).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }))}</span></span></a>` : "";
  const topPlaces = [...st.places].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 8);
  const wd = Array.from({ length: 7 }, (_, i) => new Date(2024, 0, 1 + i).toLocaleDateString(undefined, { weekday: "short" }));

  host.innerHTML = `
    <div class="st-tiles">
      ${tile("Distance", kmText(st.distance), fun)}
      ${tile("Trips", nf(st.count), `on ${nf(st.days.size)} day${st.days.size === 1 ? "" : "s"}`)}
      ${tile("Time travelling", hours(st.time), st.time >= 86400 ? `${nf(st.time / 86400, 1)} days in total` : "")}
      ${tile("Countries", nf(st.countries.size), st.airports.size ? `${nf(st.airports.size)} airport${st.airports.size === 1 ? "" : "s"}` : "by airports")}
    </div>
    ${moonPct >= 1 ? `<div class="st-moon"><span>🌍</span><div class="st-moonbar"><span style="width:${Math.min(100, moonPct)}%"></span></div><span>🌙</span><b>${nf(moonPct, 1)}% of the way to the Moon</b></div>` : ""}
    <div class="st-grid2">
      <section class="card st-card">
        <div class="st-h"><h2>By type</h2>
          <div class="seg" role="group" aria-label="Measure">
            <button data-m="distance" class="on">Distance</button><button data-m="count">Trips</button><button data-m="time">Time</button></div></div>
        <div class="st-donutwrap"><div class="st-dslot"></div>
          <table class="st-table"><thead><tr><th>Type</th><th>Trips</th><th>km</th><th>Time</th><th>%</th></tr></thead><tbody></tbody></table></div>
      </section>
      <section class="card st-card">
        <div class="st-h"><h2>Records</h2></div>
        <div class="st-recs">
          ${rec("📏", "Longest trip", st.longest ? kmText(st.longest.stats.distance) : "", st.longest)}
          ${rec("⏱️", "Longest time travelling", st.longestTime ? hours(travel(st.longestTime)) : "", st.longestTime)}
          ${rec("🚀", "Top speed", st.maxSpd ? `${nf(st.maxSpd.v * 3.6)} km/h` : "", st.maxSpd && st.maxSpd.t)}
          ${rec("⛰️", "Highest flight", st.maxAlt ? `${nf(st.maxAlt.v)} m` : "", st.maxAlt && st.maxAlt.t)}
        </div>
      </section>
    </div>
    <section class="card st-card">
      <div class="st-h"><h2>Distance per ${st.unit}</h2>
        <div class="st-legend">${st.kinds.map((k) => `<span><i style="background:${color(k)}"></i>${kindsInfo[k].emoji} ${esc(kindsInfo[k].filter)}</span>`).join("")}</div></div>
      ${barsSVG(st, kindsInfo, chartW())}
    </section>
    ${st.odometer.length > 1 ? `<section class="card st-card"><div class="st-h"><h2>Odometer</h2><span class="st-ts">total distance, trip after trip</span></div>${odometerSVG(st, chartW())}</section>` : ""}
    <div class="st-grid2">
      ${topPlaces.length ? `<section class="card st-card"><div class="st-h"><h2>Favourite places</h2><span class="st-ts">trips starting or ending there</span></div>${hbars(topPlaces, "trips")}</section>` : ""}
      <section class="card st-card"><div class="st-h"><h2>Day of the week</h2><span class="st-ts">trips started</span></div>${hbars(st.weekday.map((v, i) => [wd[i], v]), "trips")}</section>
    </div>
    <div class="st-tip" hidden></div>`;

  // By type: donut + table (the table names every type; the donut adds the shape)
  const drawDonut = (metric) => {
    host.querySelector(".st-dslot").innerHTML = donutSVG(st, metric, kindsInfo);
    const tot = st.kinds.reduce((a, k) => a + (metric === "count" ? st.byKind[k].count : metric === "time" ? st.byKind[k].time : st.byKind[k].distance), 0) || 1;
    host.querySelector(".st-table tbody").innerHTML = st.kinds.map((k) => {
      const b = st.byKind[k], v = metric === "count" ? b.count : metric === "time" ? b.time : b.distance;
      return `<tr><td><i style="background:${color(k)}"></i>${kindsInfo[k].emoji} ${esc(kindsInfo[k].filter)}</td><td>${nf(b.count)}</td>
        <td>${nf(b.distance / 1000)}</td><td>${esc(hours(b.time))}</td><td><b>${nf((100 * v) / tot)}%</b></td></tr>`;
    }).join("");
    for (const b of host.querySelectorAll(".seg button")) b.classList.toggle("on", b.dataset.m === metric);
    wireTips();
  };
  for (const b of host.querySelectorAll(".seg button")) b.onclick = () => drawDonut(b.dataset.m);

  // Tooltips
  const tip = host.querySelector(".st-tip");
  const place = (ev) => {
    const r = host.getBoundingClientRect(), w = tip.offsetWidth;
    tip.style.left = `${Math.min(r.width - w - 4, Math.max(4, ev.clientX - r.left + 14))}px`;
    tip.style.top = `${ev.clientY - r.top + 14}px`;
  };
  function wireTips() {
    for (const el of host.querySelectorAll("[data-tip]")) {
      el.onpointerenter = el.onpointermove = (ev) => {
        const d = JSON.parse(el.dataset.tip);
        tip.innerHTML = d.rows
          ? `<b>${esc(d.t)}</b>${d.rows.length ? d.rows.map(([k, v]) => `<div><i style="background:${color(k)}"></i>${kindsInfo[k].emoji} ${esc(kindsInfo[k].filter)} <span>${nf(v)} km</span></div>`).join("")
              + (d.rows.length > 1 ? `<div class="st-tt"><span>Total</span><span>${nf(d.total)} km</span></div>` : "") : "<div>No trips</div>"}`
          : `<div><i style="background:${color(d.k)}"></i><b>${esc(d.t)}</b> <span>${nf(d.pct, d.pct < 1 ? 1 : 0)}%</span></div>`;
        tip.hidden = false; place(ev);
      };
      el.onpointerleave = () => { tip.hidden = true; };
    }
    // Odometer crosshair
    const hit = host.querySelector(".st-odohit");
    if (hit) {
      const svg = hit.ownerSVGElement, cross = svg.querySelector(".st-cross"), dot = svg.querySelector(".st-crossdot");
      const W = +svg.viewBox.baseVal.width, H = 200, L = 52, R = 12, T = 16, B = 24, pts = st.odometer;
      const t0 = +pts[0].d, t1 = Math.max(+pts.at(-1).d, t0 + 1), max = niceMax(pts.at(-1).km);
      hit.onpointermove = (ev) => {
        const r = svg.getBoundingClientRect(), xv = ((ev.clientX - r.left) / r.width) * W;
        const when = t0 + ((xv - L) / (W - L - R)) * (t1 - t0);
        let p = pts[0];
        for (const q of pts) { if (+q.d <= when) p = q; else break; }
        const px = L + (W - L - R) * ((+p.d - t0) / (t1 - t0)), py = T + (H - T - B) * (1 - p.km / max);
        cross.setAttribute("x1", px); cross.setAttribute("x2", px); cross.removeAttribute("hidden");
        dot.setAttribute("cx", px); dot.setAttribute("cy", py); dot.removeAttribute("hidden");
        tip.innerHTML = `<b>${esc(p.d.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }))}</b>
          <div>${kindsInfo[p.t.kind].emoji} ${esc(M.title(p.t))} <span>${kmText(p.t.stats.distance)}</span></div><div class="st-tt"><span>Total</span><span>${nf(p.km)} km</span></div>`;
        tip.hidden = false; place(ev);
      };
      hit.onpointerleave = () => { tip.hidden = true; cross.setAttribute("hidden", ""); dot.setAttribute("hidden", ""); };
    }
  }
  drawDonut("distance");
}
