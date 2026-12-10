// Profile: your picture, name, @username and bio, like on Instagram, and what others may see.
//
// Private settings (only you):  users/{uid}/settings/profile
//   {name, username, bio, avatar: {id, url, thumb} | null, public, show: {distance, trips, time, countries, kinds}}
// Public profile (only while public, only what you chose):  profiles/{uid}
//   {username, name, bio, avatar, stats, updatedAt};  usernames/{username} = {uid} reserves the name.
// Nothing is public until you switch "Public profile" on.

import * as M from "./model.js?v=202612101040";
import * as Stats from "./stats.js?v=202612101040";
import { API_BASE } from "./api-config.js?v=202612101040";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const nf = (n, d = 0) => n.toLocaleString(undefined, { maximumFractionDigits: d, minimumFractionDigits: d });
export const USERNAME = /^[a-z0-9_.]{3,30}$/;
// Names nobody may take (would look official).
const RESERVED = new Set(["admin", "administrator", "aerogps", "support", "help", "root", "moderator", "official", "staff", "team", "system", "null", "undefined"]);

export const DEFAULTS = { name: "", username: "", bio: "", avatar: null, public: false,
  show: { distance: true, trips: true, time: false, countries: true, kinds: true } };

export async function load(fb, uid) {
  const d = await fb.fs.getDoc(fb.fs.doc(fb.db, "users", uid, "settings", "profile"));
  const r = d.exists() ? d.data() : {};
  return { ...DEFAULTS, ...r, show: { ...DEFAULTS.show, ...(r.show || {}) } };
}

/** The numbers a profile may show, from your trips (only the ones switched on). */
export function publicStats(trips, show) {
  const st = Stats.compute(trips.filter((t) => !t.isRecording), "", M.KIND_ORDER);
  const out = {};
  if (show.distance) out.km = Math.round(st.distance / 1000);
  if (show.trips) out.trips = st.count;
  if (show.time) out.hours = Math.round(st.time / 3600);
  if (show.countries) out.countries = st.countries.size;
  if (show.kinds) out.kinds = Object.fromEntries(st.kinds.map((k) => [k, Math.round(st.byKind[k].distance / 1000)]));
  if (st.count) out.since = Math.min(...trips.map((t) => M.tripDate(t).getFullYear()));
  return out;
}

export function checkUsername(u) {
  if (!USERNAME.test(u)) return "3–30 characters: small letters, numbers, dots and underscores.";
  if (RESERVED.has(u) || u.includes("aerogps")) return "This username isn't available.";
  return "";
}

/**
 * Saves the settings and makes the public profile match them: reserves the @username, writes or
 * deletes profiles/{uid}, and tells the photo service how you appear with your public photos.
 */
export async function save(fb, uid, getToken, old, next, stats) {
  const { fs, db } = fb;
  const b = fs.writeBatch(db);
  if (next.public) {
    if (next.username !== old.username || !old.public) {
      const taken = await fs.getDoc(fs.doc(db, "usernames", next.username));
      if (taken.exists() && taken.data().uid !== uid) throw new Error(`@${next.username} is already taken. Try another username.`);
      if (!taken.exists()) b.set(fs.doc(db, "usernames", next.username), { uid });
    }
    b.set(fs.doc(db, "profiles", uid), {
      username: next.username, name: next.name, bio: next.bio,
      avatar: next.avatar ? { url: next.avatar.url, thumb: next.avatar.thumb } : null, stats, updatedAt: Date.now(),
    });
  } else if (old.public) {
    b.delete(fs.doc(db, "profiles", uid));
  }
  if (old.public && old.username && (old.username !== next.username || !next.public)) b.delete(fs.doc(db, "usernames", old.username));
  b.set(fs.doc(db, "users", uid, "settings", "profile"), next);
  await b.commit();
  // How you appear next to your public photos (name, picture, link to your profile while it's public).
  await fetch(`${API_BASE}/wall/me`, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${await getToken()}` },
    body: JSON.stringify({ name: next.name, avatar: next.avatar ? next.avatar.id : null, username: next.public ? next.username : null }),
  }).catch(() => {});
}

/** Keeps the public numbers up to date (after trips change). */
export async function syncStats(fb, uid, settings, trips) {
  if (!settings.public || !settings.username) return;
  const stats = publicStats(trips, settings.show);
  const ref = fb.fs.doc(fb.db, "profiles", uid);
  const cur = await fb.fs.getDoc(ref);
  if (cur.exists() && JSON.stringify(cur.data().stats) === JSON.stringify(stats)) return;
  await fb.fs.setDoc(ref, { username: settings.username, name: settings.name, bio: settings.bio,
    avatar: settings.avatar ? { url: settings.avatar.url, thumb: settings.avatar.thumb } : null, stats, updatedAt: Date.now() });
}

// ---------- drawing ----------

const COLORS = ["#6fa8ff", "#5dcaa5", "#fac775", "#ed93b1", "#afa9ec", "#f0997b"];
const initials = (s) => String(s || "?").split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join("") || "?";
const tint = (s) => COLORS[[...String(s || "")].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7) % COLORS.length];

export function avatarHTML(p, size = 96) {
  const url = p.avatar && (p.avatar.thumb || p.avatar.url);
  return url
    ? `<img class="pf-av" src="${esc(url)}" alt="" style="width:${size}px;height:${size}px">`
    : `<span class="pf-av pf-ini" style="width:${size}px;height:${size}px;font-size:${Math.round(size * 0.38)}px;background:${tint(p.name || p.username)}">${esc(initials(p.name || p.username))}</span>`;
}

/** The Instagram-like header of a profile: picture, name, @username, numbers, bio. */
export function headerHTML(p, stats) {
  const nums = [];
  if (stats.km != null) nums.push([nf(stats.km), "km"]);
  if (stats.trips != null) nums.push([nf(stats.trips), stats.trips === 1 ? "trip" : "trips"]);
  if (stats.countries != null) nums.push([nf(stats.countries), stats.countries === 1 ? "country" : "countries"]);
  if (stats.hours != null) nums.push([nf(stats.hours), "hours travelling"]);
  const kinds = stats.kinds ? Object.entries(stats.kinds).filter(([, v]) => v > 0) : [];
  const total = kinds.reduce((a, [, v]) => a + v, 0) || 1;
  return `<div class="pf-head">${avatarHTML(p, 110)}
    <div class="pf-info">
      <div class="pf-name">${esc(p.name || p.username || "Your name")}</div>
      ${p.username ? `<div class="pf-user">@${esc(p.username)}</div>` : ""}
      ${nums.length ? `<div class="pf-nums">${nums.map(([v, l]) => `<span><b>${esc(v)}</b> ${esc(l)}</span>`).join("")}</div>` : ""}
      ${p.bio ? `<div class="pf-bio">${esc(p.bio)}</div>` : ""}
      ${kinds.length ? `<div class="pf-kinds" title="Distance by type of travel">${kinds.map(([k, v]) =>
        `<span style="flex:${v / total};background:var(--k-${k})" title="${esc(M.KINDS[k].filter)}: ${nf(v)} km"></span>`).join("")}</div>
        <div class="pf-klabels">${kinds.map(([k, v]) => `<span><i style="background:var(--k-${k})"></i>${M.KINDS[k].emoji} ${nf((100 * v) / total)}%</span>`).join("")}</div>` : ""}
      ${stats.since ? `<div class="pf-since">Travelling with AeroGPS since ${stats.since}</div>` : ""}
    </div></div>`;
}

export function gridHTML(items) {
  if (!items.length) return `<div class="pf-empty">No public photos yet.</div>`;
  return `<div class="pf-grid">${items.map((x, i) => `<button class="pf-tile" data-i="${i}" title="${esc([x.place, x.caption].filter(Boolean).join(" · "))}">
    <img src="${esc(x.thumb)}" alt="${esc(x.caption || x.place || "")}" loading="lazy">${x.kind === "video" ? '<span class="pf-play">▶</span>' : ""}</button>`).join("")}</div>`;
}
