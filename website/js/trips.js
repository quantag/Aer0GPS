// AeroGPS "My trips" page: sign in (Apple / Google via Firebase), list the trips the app backed up to
// Firestore (users/{uid}/trips, points in users/{uid}/trips/{id}/chunks), show one trip with map,
// statistics, notes and chart, and download it as Complete GPX. Complete GPX files can also be opened
// locally without signing in.
import * as M from "./model.js?v=202612101040";
import { firebaseConfig } from "./firebase-config.js?v=202612101040";
import { openPlayer } from "./player.js?v=202612101040";
import { openImporter } from "./importer.js?v=202612101040";
import { API_BASE } from "./api-config.js?v=202612101040";
import * as Edit from "./editor.js?v=202612101040";
import * as Photos from "./photos.js?v=202612101040";
import * as Profile from "./profile.js?v=202612101040";
import * as Stats from "./stats.js?v=202612101040";

const SDK = "https://www.gstatic.com/firebasejs/13.4.0/";
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const state = {
  fb: null,            // {auth, db, mod: {auth fns}, fs: {firestore fns}}
  user: null,
  authKnown: false,
  trips: [],           // cloud trips
  files: [],           // trips opened from GPX files: {trip, points}
  loaded: false,
  loadError: null,
  filter: "all",
  points: new Map(),   // trip key → points (or a Promise while loading)
  profile: "altitude",
  sort: (() => { try { return localStorage.getItem("aerogps.sort") === "old" ? "old" : "new"; } catch { return "new"; } })(),
  shared: new Map(),   // own trips: trip doc id → shareId
  shareOpen: false,    // the Share panel is open on the trip page
  public: new Map(),   // shareId → trip | {error} | Promise, for shared links (#/s/<shareId>)
  journeys: new Map(), // journey id → {id, name, comment, tripIds, created, updatedAt}
  tripJourney: new Map(), // trip doc id → journey id (a trip is in at most one journey)
  sharedJourneys: new Map(), // journey id → shareId
  publicTrips: new Map(),    // trip doc id → journey id: trips readable through a shared journey
  jPanel: null,        // open panel on the journey page: "edit" | "add" | null
  newJourney: false,   // the New journey form is open
  editOpen: false,     // the Edit panel is open on the trip page
  photos: new Map(),   // trip key → photos (array) or a Promise while loading
  jphotos: new Map(),  // "owner/journey id" → photos taken between its trips (array) or a Promise
  autoPlayed: new Set(), // shared journeys whose #/s/<id>/play link already opened the player
  wall: { items: new Map(), admin: false }, // my photos on the main page's wall: id → pending|approved|rejected
  period: (() => { try { return localStorage.getItem("aerogps.period") || ""; } catch { return ""; } })(), // "" | "2026" | "2026-12"
};

// ---------- Views ----------

const VIEWS = ["loading", "signin", "list", "journeys", "journey", "stats", "wall", "media", "profile", "detail", "message"];
function show(name) {
  for (const v of VIEWS) $("view-" + v).hidden = v !== name;
}
function loading(text = "Loading…") {
  $("view-loading").innerHTML = `<div class="spinner"></div>${esc(text)}`;
  show("loading");
}
function message(html) {
  $("view-message").innerHTML = `<div class="card signin">${html}</div>`;
  show("message");
}

function render() {
  const up = location.hash.match(/^#\/u\/([a-z0-9_.]{3,30})/);
  if (up) return renderPublicProfile(up[1]);
  const sh = location.hash.match(/^#\/s\/([A-Za-z0-9]+)(?:\/([^/?]+))?/);
  if (sh) return renderShared(sh[1], sh[2] && decodeURIComponent(sh[2]));
  const m = location.hash.match(/^#\/trip\/([^/?]+)/);
  if (m) return renderDetail(decodeURIComponent(m[1]));
  if (state.user) {
    if (state.loadError) return message(`<h1>Couldn't load trips</h1><p>${esc(state.loadError)}</p>
      <button class="primary" id="retry">Try again</button>`), ($("retry").onclick = () => loadTrips());
    if (!state.loaded) return loading("Loading your trips…");
    const j = location.hash.match(/^#\/journey\/([A-Za-z0-9]+)/);
    if (j) return renderJourney(j[1]);
    if (location.hash.startsWith("#/journeys")) return renderJourneys();
    if (location.hash.startsWith("#/stats")) return renderStats();
    if (location.hash.startsWith("#/photos")) return renderMedia();
    if (location.hash === "#/profile") return renderProfile();
    if (location.hash === "#/wall") return renderWallAdmin();
    return renderList();
  }
  if (state.files.length) return renderList();
  if (!state.authKnown && state.fb) return loading();
  show("signin");
}
window.addEventListener("hashchange", () => {
  state.shareOpen = false; state.jPanel = null; state.newJourney = false; state.editOpen = false;
  render(); window.scrollTo(0, 0);
});

// ---------- Firebase ----------

const configured = !Object.values(firebaseConfig).some((v) => String(v).startsWith("REPLACE"));

async function initFirebase() {
  if (!configured) {
    signinError("Sign-in isn't set up on this site yet. You can still open a Complete GPX file.");
    disableSignin();
    state.authKnown = true;
    return render();
  }
  try {
    const [app, auth, fs] = await Promise.all([
      import(SDK + "firebase-app.js"), import(SDK + "firebase-auth.js"), import(SDK + "firebase-firestore-lite.js"),
    ]);
    const fapp = app.initializeApp(firebaseConfig);
    state.fb = { auth: auth.getAuth(fapp), db: fs.getFirestore(fapp), mod: auth, fs };
    if (/^#\/(s|u)\//.test(location.hash)) render();
    auth.getRedirectResult(state.fb.auth).catch(showAuthError);
    auth.onAuthStateChanged(state.fb.auth, (u) => {
      state.authKnown = true;
      const changed = (u && u.uid) !== (state.user && state.user.uid);
      state.user = u;
      showUser();
      if (changed && u) checkImport();
      if (changed) {
        state.trips = []; state.points = new Map(); state.loaded = false; state.loadError = null; state.filter = "all";
        state.shared = new Map(); state.journeys = new Map(); state.tripJourney = new Map();
        state.sharedJourneys = new Map(); state.publicTrips = new Map(); state.photos = new Map(); state.jphotos = new Map();
        state.wall = { items: new Map(), admin: false };
        state.profile = null;
        if (u) { loadTrips(); loadWall(); loadProfile(); }
      }
      render();
    });
  } catch (e) {
    console.error(e);
    state.authKnown = true;
    signinError("Couldn't load the sign-in service. Check your connection or content blocker and reload the page.");
    disableSignin();
    render();
  }
}

function disableSignin() { $("apple").disabled = true; $("google").disabled = true; }
function signinError(text) {
  const el = $("signin-error");
  el.textContent = text || "";
  el.hidden = !text;
}

function showAuthError(e) {
  const c = e && e.code;
  if (!c || c === "auth/popup-closed-by-user" || c === "auth/cancelled-popup-request" || c === "auth/user-cancelled") return;
  const texts = {
    "auth/account-exists-with-different-credential":
      "This email already belongs to an account that uses the other sign-in method. Sign in the way you did in the app.",
    "auth/operation-not-allowed": "This sign-in method isn't enabled yet.",
    "auth/unauthorized-domain": "Sign-in isn't allowed on this web address yet.",
    "auth/network-request-failed": "Network error. Check your connection and try again.",
    "auth/invalid-credential": "Sign-in failed. Please try again.",
  };
  console.error(e);
  signinError(texts[c] || `Sign-in failed (${c}).`);
}

async function signIn(which) {
  if (!state.fb) return;
  signinError("");
  const { mod, auth } = state.fb;
  let provider;
  if (which === "apple") {
    provider = new mod.OAuthProvider("apple.com");
    provider.addScope("email"); provider.addScope("name");
  } else {
    provider = new mod.GoogleAuthProvider();
    provider.setCustomParameters({ prompt: "select_account" });
  }
  try {
    await mod.signInWithPopup(auth, provider);
  } catch (e) {
    if (e && e.code === "auth/popup-blocked") return mod.signInWithRedirect(auth, provider).catch(showAuthError);
    showAuthError(e);
  }
}

function showUser() {
  const u = state.user;
  $("user").hidden = !u;
  if (!u) return;
  const p = state.profile;
  $("who").textContent = (p && p.name) || u.displayName || u.email || "Signed in";
  const img = $("avatar"), pic = (p && p.avatar && p.avatar.thumb) || u.photoURL;
  if (pic) { img.src = pic; img.hidden = false; } else img.hidden = true;
}

async function loadTrips() {
  const { db, fs } = state.fb;
  const uid = state.user.uid;
  state.loaded = false; state.loadError = null;
  render();
  try {
    const opt = (name) => fs.getDocs(fs.collection(db, "users", uid, name)).catch((e) => (console.warn(e), null));
    const [snap, shared, journeys, sharedJ, publicT] = await Promise.all([
      fs.getDocs(fs.collection(db, "users", uid, "trips")), opt("shared"),
      fs.getDocs(fs.collection(db, "users", uid, "journeys")), opt("sharedJourneys"), opt("publicTrips"),
    ]);
    if (!state.user || state.user.uid !== uid) return;
    state.shared = new Map();
    if (shared) shared.forEach((d) => { if (d.data().shareId) state.shared.set(d.id, d.data().shareId); });
    const trips = [];
    snap.forEach((d) => {
      const r = d.data();
      if (r.deleted || typeof r.json !== "string") return;
      try {
        const t = M.parseTripJSON(r.json);
        t.id = t.id || d.id;
        t.docId = d.id;
        t.key = t.id;
        t.owner = uid;
        t.chunks = r.chunks || 0;
        trips.push(t);
      } catch (e) { console.warn("Skipping trip", d.id, e); }
    });
    trips.sort((a, b) => M.tripDate(b) - M.tripDate(a));
    state.trips = trips;
    state.loaded = true;
    setTimeout(syncProfile, 0);
    // Trips deleted in the app: stop sharing them.
    const ids = new Set(trips.map((t) => t.docId));
    for (const [tripId, shareId] of state.shared) if (!ids.has(tripId)) unshare(tripId, shareId).catch(() => {});
    state.journeys = new Map();
    journeys.forEach((d) => {
      const r = d.data();
      state.journeys.set(d.id, { id: d.id, name: String(r.name || "Journey"), comment: String(r.comment || ""),
        tripIds: Array.isArray(r.tripIds) ? r.tripIds.map(String) : [], created: r.created || 0, updatedAt: r.updatedAt || 0 });
    });
    indexJourneys();
    state.sharedJourneys = new Map(); state.publicTrips = new Map();
    if (sharedJ) sharedJ.forEach((d) => { if (d.data().shareId) state.sharedJourneys.set(d.id, d.data().shareId); });
    if (publicT) publicT.forEach((d) => state.publicTrips.set(d.id, String(d.data().journeyId || "")));
    // Trips deleted in the app: take them out of their journey.
    for (const j of state.journeys.values()) {
      const kept = j.tripIds.filter((id) => ids.has(id));
      if (kept.length !== j.tripIds.length) { j.tripIds = kept; saveJourney(j).catch(() => {}); }
    }
    // Shared journeys that were deleted elsewhere; trips made public through a journey that changed.
    for (const [jid, sid] of state.sharedJourneys) if (!state.journeys.has(jid)) unshareJourney(jid, sid).catch(() => {});
    syncPublicTrips().catch((e) => console.warn(e));
  } catch (e) {
    console.error(e);
    state.loadError = e && e.code === "permission-denied"
      ? "Access was denied. Try signing out and in again."
      : "Check your connection and try again.";
  }
  render();
}

function loadPoints(t) {
  if (t.points) return Promise.resolve(t.points);
  if (state.points.has(t.key)) return Promise.resolve(state.points.get(t.key));
  const { db, fs } = state.fb;
  const p = fs.getDocs(fs.collection(db, "users", t.owner, "trips", t.docId, "chunks")).then((snap) => {
    const chunks = [];
    snap.forEach((d) => chunks.push(d.data()));
    chunks.sort((a, b) => (a.i || 0) - (b.i || 0));
    const pts = M.parsePoints(chunks.map((c) => c.csv || "").join("\n"));
    state.points.set(t.key, pts);
    return pts;
  });
  state.points.set(t.key, p);
  p.catch(() => state.points.delete(t.key));
  return p;
}

// ---------- Files ----------

$("file").addEventListener("change", async (ev) => {
  const files = [...ev.target.files];
  ev.target.value = "";
  let opened = null;
  const errors = [];
  for (const f of files) {
    try {
      const { trip, points } = M.parseGPX(await f.text(), f.name.replace(/\.gpx$/i, ""));
      trip.key = "file-" + (state.files.length + 1);
      trip.points = points;
      trip.fileName = f.name;
      state.files.push(trip);
      opened = trip;
    } catch (e) {
      errors.push(`${f.name}: ${e.message}`);
    }
  }
  if (errors.length) alertBox(errors.join("\n"));
  if (opened) {
    if (files.length === 1) location.hash = `#/trip/${opened.key}`;
    else { location.hash = "#/"; render(); }
  }
});
document.addEventListener("click", (e) => {
  if (e.target.closest("[data-open-file]")) $("file").click();
});
function alertBox(text) {
  if (!$("view-signin").hidden) { signinError(text); return; }
  window.alert(text);
}

// ---------- List ----------

function allTrips() {
  return [...state.files, ...state.trips];
}

// ---------- Profile ----------

async function loadProfile() {
  const uid = state.user.uid;
  try {
    const p = await Profile.load(state.fb, uid);
    if (!state.user || state.user.uid !== uid) return;
    state.profile = p;
    showUser();
    syncProfile();
    if (location.hash === "#/profile") render();
  } catch (e) { console.warn("Profile", e); }
}

/** Public numbers follow your trips. */
function syncProfile() {
  if (!state.profile || !state.loaded || !state.user) return;
  Profile.syncStats(state.fb, state.user.uid, state.profile, allTrips().filter((t) => t.owner === state.user.uid))
    .catch((e) => console.warn("Profile stats", e));
}

function renderProfile() {
  clearMap();
  const v = $("view-profile");
  show("profile");
  document.title = "Profile – AeroGPS";
  if (!state.profile) { v.innerHTML = `<div class="listhead">${tabsHTML("profile")}</div><div class="card empty">Loading your profile…</div>`; return; }
  const u = state.user, cur = state.profile;
  // Editing copy; a first-time default name from the sign-in account.
  const d = JSON.parse(JSON.stringify(cur));
  if (!d.name && u.displayName) d.name = u.displayName;
  const mine = allTrips().filter((t) => t.owner === u.uid);
  const link = () => `${location.origin}${location.pathname}#/u/${d.username}`;
  const SHOW = [["distance", "Distance (km)"], ["trips", "Number of trips"], ["countries", "Number of countries"],
    ["time", "Time travelling"], ["kinds", "How you travel (by type)"]];
  v.innerHTML = `<div class="listhead">${tabsHTML("profile")}</div>
    <div class="pf-edit">
      <section class="card pf-card">
        <h2>Your profile</h2>
        <div class="pf-pic">${Profile.avatarHTML(d, 96)}<div>
          <label class="linkbtn">Change picture<input type="file" accept="image/*,.heic,.heif" id="pfpic" hidden></label>
          ${d.avatar ? '<button class="linkbtn" id="pfnopic">Remove</button>' : ""}
          <div class="small" id="pfpicmsg"></div></div></div>
        <label class="field">Name<input id="pfname" maxlength="40" value="${esc(d.name)}" placeholder="Your name"></label>
        <label class="field">Username<div class="pf-at"><span>@</span><input id="pfuser" maxlength="30" value="${esc(d.username)}" placeholder="yourname" autocapitalize="none" spellcheck="false"></div>
          <span class="small" id="pfusermsg">Small letters, numbers, dots and underscores. Your profile's address.</span></label>
        <label class="field">Bio<textarea id="pfbio" maxlength="150" rows="3" placeholder="A line about you and how you travel">${esc(d.bio)}</textarea></label>
        <div class="pf-vis">
          <label class="switch"><input type="checkbox" id="pfpub" ${d.public ? "checked" : ""}><span></span></label>
          <div><b id="pfpubt">${d.public ? "🌍 Public profile" : "🔒 Private profile"}</b>
            <div class="small" id="pfpubd">${d.public ? "Anyone can see your profile page with the things you choose below, and your public photos." : "Only you can see your profile. Nothing is shared."}</div></div>
        </div>
        <div class="pf-show" id="pfshow" ${d.public ? "" : "hidden"}>
          <div class="small">Show on your profile:</div>
          ${SHOW.map(([k, label]) => `<label class="pf-chk"><input type="checkbox" data-show="${k}" ${d.show[k] ? "checked" : ""}> ${label}</label>`).join("")}
          <div class="small">Your trips, journeys, routes and private photos are never shown.</div>
        </div>
        <div class="pf-actions"><button class="primary" id="pfsave">Save</button><span class="small" id="pfmsg"></span></div>
      </section>
      <section class="pf-prev">
        <div class="small pf-prevt">How others see you</div>
        <div class="card pf-card" id="pfprev"></div>
        <div id="pflink"></div>
      </section>
    </div>`;
  const preview = () => {
    $("pfprev").innerHTML = d.public
      ? Profile.headerHTML(d, Profile.publicStats(mine, d.show)) + `<div class="small" style="margin-top:12px">+ your public photos</div>`
      : `<div class="pf-private">${Profile.avatarHTML(d, 64)}<div><b>${esc(d.name || "Your name")}</b><div class="small">🔒 This profile is private.</div></div></div>`;
    $("pflink").innerHTML = cur.public && cur.username
      ? `<div class="small" style="margin-top:8px">Your profile page: <a href="#/u/${esc(cur.username)}">aerogps.site/…#/u/${esc(cur.username)}</a></div>` : "";
  };
  preview();
  $("pfname").oninput = (e) => { d.name = e.target.value.trim(); preview(); };
  $("pfbio").oninput = (e) => { d.bio = e.target.value.trim(); preview(); };
  $("pfuser").oninput = (e) => {
    e.target.value = e.target.value.toLowerCase().replace(/[^a-z0-9_.]/g, "");
    d.username = e.target.value; preview();
    const bad = d.username && Profile.checkUsername(d.username);
    $("pfusermsg").textContent = bad || "Small letters, numbers, dots and underscores. Your profile's address.";
    $("pfusermsg").classList.toggle("error", !!bad);
  };
  $("pfpub").onchange = (e) => {
    d.public = e.target.checked;
    $("pfshow").hidden = !d.public;
    $("pfpubt").textContent = d.public ? "🌍 Public profile" : "🔒 Private profile";
    $("pfpubd").textContent = d.public ? "Anyone can see your profile page with the things you choose below, and your public photos." : "Only you can see your profile. Nothing is shared.";
    preview();
  };
  for (const c of v.querySelectorAll("[data-show]")) c.onchange = () => { d.show[c.dataset.show] = c.checked; preview(); };
  $("pfpic").onchange = async (e) => {
    const f = e.target.files[0];
    e.target.value = "";
    if (!f) return;
    $("pfpicmsg").textContent = "Uploading…";
    try {
      const r = await Photos.uploadFile(photoCtx(), f);
      d.avatar = { id: r.id, url: r.url, thumb: r.thumb };
      $("pfpicmsg").textContent = "Save to keep the new picture.";
      v.querySelector(".pf-pic .pf-av").outerHTML = Profile.avatarHTML(d, 96);
      preview();
    } catch (err) { $("pfpicmsg").textContent = err.message; }
  };
  if ($("pfnopic")) $("pfnopic").onclick = () => { d.avatar = null; v.querySelector(".pf-pic .pf-av").outerHTML = Profile.avatarHTML(d, 96); preview(); };
  $("pfsave").onclick = async () => {
    const msg = $("pfmsg");
    if (!d.name) { msg.textContent = "Enter your name."; $("pfname").focus(); return; }
    if (d.public) {
      const bad = Profile.checkUsername(d.username || "");
      if (bad) { msg.textContent = d.username ? bad : "Choose a username for your public profile."; $("pfuser").focus(); return; }
    }
    $("pfsave").disabled = true; msg.textContent = "Saving…";
    try {
      await Profile.save(state.fb, u.uid, () => u.getIdToken(), cur, d, Profile.publicStats(mine, d.show));
      // The old picture's file is no longer needed.
      if (cur.avatar && (!d.avatar || d.avatar.id !== cur.avatar.id)) Photos.removeFiles(photoCtx(), [cur.avatar.id]).catch(() => {});
      state.profile = JSON.parse(JSON.stringify(d));
      showUser();
      renderProfile();
      $("pfmsg").textContent = "Saved";
    } catch (e) {
      msg.textContent = e.message || "Couldn't save.";
      $("pfsave").disabled = false;
    }
  };
}

/** Someone's public profile: aerogps.site/trips.html#/u/<username>. Open to everyone. */
async function renderPublicProfile(username) {
  clearMap();
  if (!state.fb) return loading();
  const v = $("view-profile");
  show("profile");
  v.innerHTML = `<div class="card empty">Loading…</div>`;
  const { fs, db } = state.fb;
  try {
    const un = await fs.getDoc(fs.doc(db, "usernames", username));
    const prof = un.exists() ? await fs.getDoc(fs.doc(db, "profiles", un.data().uid)) : null;
    if (!prof || !prof.exists()) {
      v.innerHTML = `<div class="card empty"><h2>@${esc(username)}</h2>This profile is private or doesn't exist.</div>`;
      document.title = "Profile – AeroGPS";
      return;
    }
    const p = prof.data();
    document.title = `${p.name || "@" + p.username} – AeroGPS`;
    const items = await fetch(`${API_BASE}/wall/user/${encodeURIComponent(username)}`).then((r) => r.json()).then((j) => j.items || []).catch(() => []);
    if (!location.hash.startsWith(`#/u/${username}`)) return;
    v.innerHTML = `${state.user ? `<div class="listhead">${tabsHTML("")}</div>` : ""}
      <section class="card pf-card pf-public">${Profile.headerHTML(p, p.stats || {})}</section>
      ${Profile.gridHTML(items)}`;
    for (const b of v.querySelectorAll(".pf-tile")) b.onclick = () => Photos.openViewer(items.map((x) => ({ ...x })), +b.dataset.i, {});
  } catch (e) {
    v.innerHTML = `<div class="card empty">Couldn't load this profile: ${esc(e.message)}</div>`;
  }
}

// ---------- Photos tab: all your photos and videos, where they belong, private or public ----------

state.mediaFilter = "all";

async function renderMedia() {
  clearMap();
  const v = $("view-media");
  v.innerHTML = `<div class="listhead">${tabsHTML("photos")}</div>
    <div class="listbar"><div class="chips"><select class="period" id="mperiod" aria-label="Year or month"></select><span class="chips" id="mchips"></span></div></div>
    <div id="mbody"><div class="card empty">Loading your photos…</div></div>`;
  show("media");
  document.title = "Photos – AeroGPS";
  const trips = allTrips().filter((t) => t.owner === state.user.uid);
  const journeys = [...state.journeys.values()];
  let lists;
  try {
    lists = await Promise.all([
      ...trips.map((t) => tripPhotos(t).then((l) => l.map((ph) => ({ ph, trip: t, journey: state.journeys.get(state.tripJourney.get(t.docId)) || null }))).catch(() => [])),
      ...journeys.map((j) => journeyPhotos(j).then((l) => l.map((ph) => ({ ph, trip: null, journey: j }))).catch(() => [])),
    ]);
  } catch (e) { $("mbody").innerHTML = `<div class="card empty">Couldn't load your photos: ${esc(e.message)}</div>`; return; }
  if (location.hash !== "#/photos") return;
  const all = lists.flat();
  const when = (x) => new Date(x.ph.takenAt || x.ph.created || 0);
  const redraw = () => drawMedia(all, when);
  wirePeriod($("mperiod"), all.map(when), redraw);
  redraw();
}

function drawMedia(all, when) {
  const isPub = (x) => state.wall.items.has(x.ph.id);
  const inP = all.filter((x) => inPeriod(when(x)));
  const counts = { all: inP.length, public: inP.filter(isPub).length, private: inP.filter((x) => !isPub(x)).length, video: inP.filter((x) => Photos.isVideo(x.ph)).length };
  const f = state.mediaFilter;
  $("mchips").innerHTML = [["all", "All"], ["public", "🌍 Public"], ["private", "🔒 Private"], ["video", "▶ Videos"]]
    .map(([k, label]) => `<button class="chip ${f === k ? "on" : ""}" data-mf="${k}">${label} <span class="n">${counts[k]}</span></button>`).join("");
  for (const b of $("mchips").querySelectorAll("[data-mf]")) b.onclick = () => { state.mediaFilter = b.dataset.mf; drawMedia(all, when); };
  const shown = inP.filter((x) => f === "all" || (f === "public" ? isPub(x) : f === "private" ? !isPub(x) : Photos.isVideo(x.ph)))
    .sort((a, b) => when(b) - when(a));
  if (!shown.length) {
    $("mbody").innerHTML = `<div class="card empty">${all.length ? "No photos here." : "No photos yet. Open a trip or a journey and add the photos and videos you took."}</div>`;
    return;
  }
  // Grouped by journey (or by trip for trips outside a journey), newest first.
  const groups = new Map();
  for (const x of shown) {
    const key = x.journey ? `j:${x.journey.id}` : `t:${x.trip.key}`;
    if (!groups.has(key)) groups.set(key, { x, items: [] });
    groups.get(key).items.push(x);
  }
  const where = (x) => x.trip ? `${KIND_EMOJI(x.trip)} ${M.title(x.trip)}` : "between the trips";
  $("mbody").innerHTML = [...groups.values()].map((g) => {
    const head = g.x.journey
      ? `<a href="#/journey/${encodeURIComponent(g.x.journey.id)}">🧭 ${esc(g.x.journey.name)}</a>`
      : `<a href="#/trip/${encodeURIComponent(g.x.trip.key)}">${esc(KIND_EMOJI(g.x.trip))} ${esc(M.title(g.x.trip))}</a>`;
    return `<section class="card mgroup"><div class="mhead">${head}<span>${g.items.length}</span></div><div class="mgrid">${g.items.map((x) => {
      const i = shown.indexOf(x), pub = isPub(x);
      return `<div class="mtile"><button class="mimg" data-i="${i}" title="${esc(x.ph.caption || "")}"><img src="${esc(x.ph.thumb)}" alt="" loading="lazy">
          ${Photos.isVideo(x.ph) ? `<span class="mvid">▶ ${esc(Photos.clipLength(x.ph))}</span>` : ""}</button>
        <div class="mmeta"><span title="${esc(where(x))}">${g.x.journey ? esc(where(x)) : esc(when(x).toLocaleDateString(undefined, { day: "numeric", month: "short" }))}</span>
          <button class="mvis ${pub ? "pub" : ""}" data-v="${i}" title="${pub ? "Public: may be shown on aerogps.site. Click to make private." : "Private: only you. Click to make public."}">${pub ? "🌍 Public" : "🔒 Private"}</button></div></div>`;
    }).join("")}</div></section>`;
  }).join("");
  const opts = wallOpts((ph) => { const x = shown.find((y) => y.ph === ph); return x && x.trip ? placeOf(x.trip, true) : ""; });
  for (const b of $("mbody").querySelectorAll("[data-v]")) b.onclick = async () => {
    const x = shown[+b.dataset.v];
    b.disabled = true;
    try { await opts.setPublic(x.ph, !isPub(x)); drawMedia(all, when); }
    catch (e) { window.alert(e.message); b.disabled = false; }
  };
  const list = shown.map((x) => x.ph);
  for (const b of $("mbody").querySelectorAll("[data-i]")) b.onclick = () => Photos.openViewer(list, +b.dataset.i, {
    canEdit: true, wall: opts,
    onCaption: (ph, text) => {
      const x = shown.find((y) => y.ph === ph);
      return Photos.setCaption(photoCtx(), x.trip ? x.trip.docId : { journey: x.journey.id }, ph, text).then(() => { ph.caption = text; })
        .catch((e) => window.alert(`Couldn't save the caption: ${e.message}`));
    },
    onDelete: async (ph) => {
      const x = shown.find((y) => y.ph === ph);
      try { await Photos.remove(photoCtx(), x.trip ? x.trip.docId : { journey: x.journey.id }, [ph.id]); }
      catch (e) { window.alert(`Couldn't delete: ${e.message}`); throw e; }
      const cache = x.trip ? state.photos.get(x.trip.key) : state.jphotos.get(`${state.user.uid}/${x.journey.id}`);
      if (Array.isArray(cache)) cache.splice(cache.indexOf(ph), 1);
      all.splice(all.indexOf(x), 1); state.wall.items.delete(ph.id);
      setTimeout(() => drawMedia(all, when), 0);
    },
    onClose: () => drawMedia(all, when),
  });
}

const KIND_EMOJI = (t) => (M.KINDS[t.kind] || M.KINDS.airplane).emoji;

// ---------- Statistics ----------

function renderStats() {
  clearMap();
  const all = allTrips().filter((t) => !t.isRecording);
  const v = $("view-stats");
  v.innerHTML = `<div class="listhead">${tabsHTML("stats")}</div>
    <div class="listbar"><div class="chips"><select class="period" id="speriod" aria-label="Year or month"></select></div></div>
    <div id="stbody"></div>`;
  show("stats");
  document.title = "Statistics – AeroGPS";
  wirePeriod($("speriod"), all.map((t) => M.tripDate(t)), renderStats);
  const sel = $("speriod");
  Stats.render($("stbody"), all.filter((t) => inPeriod(M.tripDate(t))), {
    period: state.period, periodTitle: sel.options[sel.selectedIndex] ? sel.options[sel.selectedIndex].text.replace("📅 ", "") : "",
    kinds: M.KIND_ORDER, kindsInfo: M.KINDS, tripLink: (t) => `#/trip/${encodeURIComponent(t.key)}`,
  });
}

// ---------- Year / month filter ----------

const ym = (d) => [d.getFullYear(), d.getMonth() + 1];
function inPeriod(d, p = state.period) {
  if (!p) return true;
  const [y, m] = ym(d), [py, pm] = p.split("-").map(Number);
  return y === py && (!pm || m === pm);
}
/** Any month from a to b in the period (journeys). */
function overlapsPeriod(a, b, p = state.period) {
  if (!p) return true;
  const d = new Date(a.getFullYear(), a.getMonth(), 1);
  for (let n = 0; d <= b && n < 60; n++, d.setMonth(d.getMonth() + 1)) if (inPeriod(d, p)) return true;
  return false;
}
/** Fills the period <select>: All time, each year, its months (only those with trips). */
function wirePeriod(sel, dates, onChange) {
  const months = new Map();                       // year → Set(month)
  for (const d of dates) { const [y, m] = ym(d); if (!months.has(y)) months.set(y, new Set()); months.get(y).add(m); }
  const years = [...months.keys()].sort((a, b) => b - a);
  const mname = (y, m) => new Date(y, m - 1, 1).toLocaleDateString(undefined, { month: "long", year: "numeric" });
  if (state.period && !years.some((y) => state.period === String(y) || [...months.get(y)].some((m) => state.period === `${y}-${String(m).padStart(2, "0")}`))) state.period = "";
  sel.innerHTML = `<option value="">📅 All time</option>` + years.map((y) => `<optgroup label="${y}"><option value="${y}">📅 ${y}</option>${
    [...months.get(y)].sort((a, b) => b - a).map((m) => { const v = `${y}-${String(m).padStart(2, "0")}`; return `<option value="${v}">${esc(mname(y, m))}</option>`; }).join("")}</optgroup>`).join("");
  sel.value = state.period;
  sel.classList.toggle("on", !!state.period);
  sel.hidden = years.length === 0 || (years.length === 1 && months.get(years[0]).size === 1 && !state.period);
  sel.onchange = () => { state.period = sel.value; try { localStorage.setItem("aerogps.period", state.period); } catch { /* private mode */ } onChange(); };
}

function renderList() {
  clearMap();
  const all = allTrips();
  wirePeriod($("period"), all.map((t) => M.tripDate(t)), renderList);
  const trips = all.filter((t) => inPeriod(M.tripDate(t)));
  const counts = {};
  for (const t of trips) counts[t.kind] = (counts[t.kind] || 0) + 1;
  const kinds = M.KIND_ORDER.filter((k) => counts[k]);
  if (state.filter !== "all" && !counts[state.filter]) state.filter = "all";
  const dir = state.sort === "old" ? 1 : -1;
  const shown = trips.filter((t) => state.filter === "all" || t.kind === state.filter)
    .sort((a, b) => dir * (M.tripDate(a) - M.tripDate(b)));
  for (const b of $("sort").querySelectorAll("button")) {
    b.classList.toggle("on", b.dataset.s === state.sort);
    b.onclick = () => {
      state.sort = b.dataset.s;
      try { localStorage.setItem("aerogps.sort", state.sort); } catch { /* private mode */ }
      renderList();
    };
  }

  // Totals
  let dist = 0, time = 0;
  for (const t of shown) { dist += t.stats.distance || 0; time += M.travelTime(t) ?? t.stats.duration ?? 0; }
  const label = state.filter === "all" ? "Trips" : M.KINDS[state.filter].plural;
  const longest = shown.reduce((m, t) => Math.max(m, t.stats.distance || 0), 0);
  $("tiles").innerHTML = [
    [String(shown.length), label],
    [`${M.group(dist / 1000)} km`, "Distance"],
    [M.duration(time), "Time travelling"],
    [longest ? `${M.group(longest / 1000)} km` : "—", "Longest trip"],
  ].map(([v, l]) => `<div class="card tile"><div class="v">${esc(v)}</div><div class="l">${esc(l)}</div></div>`).join("");

  $("chips").innerHTML = kinds.length > 1
    ? [["all", "All", trips.length], ...kinds.map((k) => [k, `${M.KINDS[k].emoji} ${M.KINDS[k].filter}`, counts[k]])]
        .map(([k, l, n]) => `<button class="chip${state.filter === k ? " on" : ""}" data-k="${k}">${esc(l)} <span class="n">${n}</span></button>`).join("")
    : "";
  for (const b of $("chips").querySelectorAll(".chip")) b.onclick = () => { state.filter = b.dataset.k; renderList(); };

  $("trips").innerHTML = shown.length ? shown.map(tripCard).join("") : all.length ? `<div class="card empty">No trips in this period.</div>` : `<div class="card empty">
      <b>No trips yet.</b><br>Trips you record in the AeroGPS app appear here once the app has backed them up
      (sign in on the Profile tab with this same account).</div>`;
  $("refresh").hidden = !state.user;
  $("importbtn").hidden = !state.user || !state.importAvailable;
  $("tabs-list").innerHTML = state.user ? tabsHTML("trips") : '<h1 class="only">Opened files</h1>';
  show("list");
}

function tripCard(t) {
  const k = M.KINDS[t.kind], s = t.stats, fl = M.isFlight(t);
  const a = M.fromAirport(t), b = M.toAirport(t);
  let sub = "";
  if (a || b) sub = `${a ? a.city || a.name : "?"} → ${b ? b.city || b.name : "?"}`;
  else if (!fl && t.vehicle) sub = t.vehicle;
  if (t.fileName) sub = sub ? `${sub} · ${t.fileName}` : t.fileName;
  const facts = [`🕑 ${M.duration(M.travelTime(t) ?? s.duration)}`];
  if (s.distance > 0) facts.push(`↔ ${M.group(s.distance / 1000)} km`);
  if (fl) { if (s.maxAltitude != null) facts.push(`↑ ${M.altitudeShort(s.maxAltitude, "airplane")}`); }
  else if (s.maxSpeed > 0) facts.push(`⏱ ${M.speedShort(s.maxSpeed, t.kind)}`);
  if (t.tripNotes.length) facts.push(`📝 ${t.tripNotes.length}`);
  if (state.shared.has(t.docId)) facts.push("🔗 Shared");
  if (t.imported) facts.push("📥 Imported");
  const jr = t.owner && state.journeys.get(state.tripJourney.get(t.docId));
  return `<a class="card trip" href="#/trip/${encodeURIComponent(t.key)}" style="--k:${k.color}">
    <div class="kicon" title="${esc(k.name)}">${k.emoji}</div>
    <div class="body">
      <div class="top"><span class="route${fl ? " mono" : ""}">${esc(M.route(t))}</span>
        ${fl && t.flightNumber ? `<span class="fn">${esc(t.flightNumber.toUpperCase())}</span>` : ""}
        <span class="date">${t.isRecording ? '<span class="rec">● REC</span> ' : ""}${esc(M.dateText(M.tripDate(t)))}</span></div>
      ${sub ? `<div class="sub">${esc(sub)}</div>` : ""}
      <div class="facts">${facts.map((f) => `<span>${esc(f)}</span>`).join("")}${jr ? `<span class="jtag">🧭 ${esc(jr.name)}</span>` : ""}</div>
    </div></a>`;
}

// ---------- Detail ----------

let map = null, hoverMarker = null, currentTrip = null;

function clearMap() {
  if (map) { map.remove(); map = null; hoverMarker = null; }
  for (const id of ["view-detail", "view-journey"]) $(id).innerHTML = "";
  currentTrip = null;
}

function findTrip(id) {
  for (const v of state.public.values()) {
    if (!v || v instanceof Promise) continue;
    if (v.key === id) return v;
    const t = v.trips && v.trips.find((x) => x.key === id);
    if (t) return t;
  }
  return allTrips().find((t) => t.key === id);
}

function renderDetail(id) {
  clearMap();
  const t = findTrip(id);
  if (!t) {
    if (state.user && !state.loaded && !state.loadError) return loading("Loading your trips…");
    if (!state.user && !state.authKnown && state.fb) return loading();
    return message(`<h1>Trip not found</h1><p>${state.user || state.files.length ? "This trip isn't in your list." : "Sign in to see your trips."}</p>
      <a class="primary" href="#/" style="text-decoration:none">Back to trips</a>`);
  }
  currentTrip = t;
  const k = M.KINDS[t.kind], fl = M.isFlight(t), s = t.stats;
  const v = $("view-detail");
  const pub = !!t.shareId;
  const canShare = !pub && !!t.owner;
  const canEdit = canShare && !t.isRecording && !!t.raw && t.imported;   // only trips imported on the web
  const shareId = canShare ? state.shared.get(t.docId) : null;
  v.innerHTML = `
    ${pub && t.journeyName ? `<a class="back" href="#/s/${esc(t.shareId)}">‹ ${esc(t.journeyName)}</a>`
      : pub ? `<div class="sharedby">🔗 Shared trip · recorded with <a href="/">AeroGPS</a>${state.user ? ' · <a href="#/">My trips</a>' : ""}</div>`
          : '<a class="back" href="#/">‹ All trips</a>'}
    <div class="dhead" style="--k:${k.color}">
      <div class="kicon">${k.emoji}</div>
      <div>
        <h1 class="${fl ? "mono" : ""}">${esc(M.title(t))}</h1>
        <div class="when">${esc(k.name)} · ${esc(M.dateTimeText(M.tripDate(t)))}
          ${t.isRecording ? ' · <span class="rec">● Recording</span>' : ""}
          ${t.fileName ? ` · <span class="badge">${esc(t.fileName)}</span>` : ""}
          ${t.imported ? ' · <span class="imported" title="Created from a Google Maps route with a simulated GPS track">📥 Imported from Google Maps</span>' : ""}</div>
      </div>
      <div class="actions">
        ${canEdit ? '<button class="linkbtn" id="edit">✎ Edit</button>' : ""}
        ${canShare ? `<button class="linkbtn${shareId ? " on" : ""}" id="share">${shareId ? "🔗 Shared" : "🔗 Share"}</button>` : ""}
        <button class="primary" id="gpx" ${s.pointCount || t.points ? "" : "disabled"}>⤓ Complete GPX</button></div>
    </div>
    ${canShare ? `<div class="card sharebox" id="sharebox" ${state.shareOpen ? "" : "hidden"}>${shareBoxHTML("trip", shareId, t)}</div>` : ""}
    ${canEdit ? `<div class="card formcard" id="editbox" ${state.editOpen ? "" : "hidden"}>${editBoxHTML(t)}</div>` : ""}
    <div class="grid">
      <div>
        <div class="card mapcard"><div id="map"></div></div>
        <div class="card chartcard" id="chartcard" hidden>
          <div class="ch"><h2 id="charttitle"></h2>
            <div class="seg"><button data-p="altitude">Altitude</button><button data-p="speed">Speed</button></div></div>
          <div class="chart" id="chart"></div>
        </div>
        <div class="card photocard" id="photocard" hidden></div>
      </div>
      <div class="side">
        <section class="card">${routeHTML(t)}</section>
        ${canShare ? `<section class="card" id="jsec">${journeySectionHTML(t)}</section>` : ""}
        <section class="card"><h2>Statistics</h2>${statsHTML(t)}</section>
        ${notesHTML(t)}
        ${detailsHTML(t)}
      </div>
    </div>`;
  show("detail");
  document.title = `${M.title(t)} – AeroGPS`;

  $("gpx").onclick = () => downloadGPX(t);
  if (canShare) wireJourneySection(t);
  if (canEdit) wireEditBox(t);
  if (canShare) {
    $("share").onclick = () => { state.shareOpen = !state.shareOpen; $("sharebox").hidden = !state.shareOpen; };
    wireShareBox({ what: "trip", t, get: () => state.shared.get(t.docId),
      create: () => share(t), stop: () => unshare(t.docId, state.shared.get(t.docId)) });
  }
  for (const b of v.querySelectorAll(".seg button")) b.onclick = () => { state.profile = b.dataset.p; drawChart(t, currentPoints); };
  for (const n of v.querySelectorAll(".note.pos")) n.onclick = () => focusNote(n.dataset.id);

  initMap(t);
  currentPoints = null;
  if (t.owner) showTripPhotos(t, canShare);
  const p = t.points ? Promise.resolve(t.points) : t.owner ? loadPoints(t) : Promise.resolve([]);
  if (!s.pointCount && !t.points) return;
  p.then((pts) => {
    if (currentTrip !== t) return;
    currentPoints = pts;
    drawTrack(t, pts);
    drawChart(t, pts);
  }).catch((e) => {
    console.error(e);
    if (currentTrip === t) $("map").insertAdjacentHTML("beforeend",
      `<div style="position:absolute;inset:auto 0 0 0;z-index:500;padding:8px 12px;background:var(--card);color:var(--danger);font-size:13px">Couldn't load the track. Reload the page to try again.</div>`);
  });
}
let currentPoints = null;
window.addEventListener("resize", () => { if (currentTrip && currentPoints && !$("view-detail").hidden) drawChart(currentTrip, currentPoints); });

function row(label, value) {
  return `<div class="row"><span>${esc(label)}</span><span>${esc(value)}</span></div>`;
}

function routeHTML(t) {
  const s = t.stats;
  if (M.isFlight(t)) {
    const ap = (label, code, a, auto, time) => `<div class="ap">
      <div class="code">${esc(code ? code.toUpperCase() : "???")}</div>
      <div>${a ? `<div class="nm">${esc(a.name)}</div><div class="ct">${esc([a.city, a.country].filter(Boolean).join(", "))}</div>`
               : `<div class="ct">${code ? "Unknown code" : `${label}: not known yet`}</div>`}
        ${time ? `<div class="tm">${esc(time)}</div>` : ""}
        ${auto ? '<div class="auto">detected from track</div>' : ""}</div></div>`;
    const a = M.fromAirport(t), b = M.toAirport(t);
    return `<h2>Route</h2>` +
      ap("From", t.from, a, t.autoFrom, s.takeoff && `Takeoff ${M.localTime(s.takeoff, a)}`) +
      ap("To", t.to, b, t.autoTo, s.landing && `Landing ${M.localTime(s.landing, b)}`);
  }
  const place = (label, v, time) => `<div class="place"><span class="lb">${label}</span>
    <span class="pv">${esc(v || "—")}</span>${time ? `<span class="tm">${esc(M.timeText(time))}</span>` : ""}</div>`;
  return `<h2>Route</h2>` + place("From", t.from, s.firstFix) + place("To", t.to, t.isRecording ? null : s.lastFix) +
    (t.vehicle ? `<div class="place"><span class="lb">${M.KINDS[t.kind].emoji}</span><span class="pv" style="font-weight:400">${esc(t.vehicle)}</span></div>` : "");
}

function statsHTML(t) {
  const s = t.stats, k = t.kind;
  const gap = s.pointCount > 1 ? M.duration(s.longestGap) : "—";
  if (M.isFlight(t)) {
    let air = M.duration(s.airTime);
    if (s.airTime != null && s.partialAir) air += "  (partial)";
    const r = M.routeDistance(t);
    return [
      row("Flight time", air), row("Recorded", M.duration(s.duration)), row("Distance flown", M.distanceText(s.distance)),
      r ? row("Route (great circle)", M.distanceText(r)) : "",
      row("Max ground speed", M.speed(s.maxSpeed)),
      s.airTime > 60 && s.distance > 0 ? row("Avg ground speed", M.speed(s.distance / s.airTime)) : "",
      row("Max altitude", M.altitude(s.maxAltitude)), row("Max climb", M.vspeed(s.maxClimb)),
      row("Max descent", M.vspeed(s.maxDescent)), row("GPS fixes", String(s.pointCount)), row("Longest GPS gap", gap),
    ].join("");
  }
  const m = s.movingTime, d = s.duration;
  return [
    row(M.KINDS[k].travel, M.duration(m)), row("Recorded", M.duration(d)),
    d != null && m != null && d - m >= 60 ? row("Stopped", M.duration(d - m)) : "",
    row("Distance", M.distanceText(s.distance)), row("Max speed", M.speed(s.maxSpeed, k)),
    m > 60 && s.distance > 0 ? row("Avg speed (moving)", M.speed(s.distance / m, k)) : "",
    row("Max altitude", M.altitude(s.maxAltitude, k)), row("Min altitude", M.altitude(s.minAltitude, k)),
    row("Ascent / descent", s.ascent != null ? `↑ ${M.group(s.ascent)} m   ↓ ${M.group(s.descent || 0)} m` : "—"),
    row("GPS fixes", String(s.pointCount)), row("Longest GPS gap", gap),
  ].join("");
}

function notesHTML(t) {
  if (!t.tripNotes.length) return "";
  const c = M.noteCosts(t.tripNotes);
  const costs = [];
  if (Object.keys(c.fuel).length) costs.push(row("Fuel", M.sumsText(c.fuel)));
  for (const u of Object.keys(c.fuelAmount).sort()) costs.push(row(u === "kWh" ? "Energy" : "Fuel amount", `${M.decimal(c.fuelAmount[u])} ${u}`));
  if (Object.keys(c.food).length) costs.push(row("Food", M.sumsText(c.food)));
  if (Object.keys(c.fuel).length && Object.keys(c.food).length) costs.push(row("Total", M.sumsText(c.total)));
  const notes = t.tripNotes.map((n) => {
    const d = M.noteDetail(n), pos = M.noteHasPosition(n);
    return `<div class="note${pos ? " pos" : ""}" data-id="${esc(n.id)}" ${pos ? 'title="Show on map"' : ""}>
      <div class="ne">${M.NOTE_KINDS[n.kind].emoji}</div>
      <div><div class="nh">${esc(M.noteHeadline(n))}</div>${d ? `<div class="nd">${esc(d)}</div>` : ""}
      <div class="nt">${esc(M.dateTimeText(n.date))}${pos ? "" : " · no position"}</div></div></div>`;
  }).join("");
  return `<section class="card"><h2>Notes</h2>${notes}</section>` +
    (costs.length ? `<section class="card"><h2>Costs</h2>${costs.join("")}</section>` : "");
}

function detailsHTML(t) {
  if (!M.isFlight(t)) return t.notes ? `<section class="card"><h2>Comment</h2><div class="comment">${esc(t.notes)}</div></section>` : "";
  const dash = (v) => v || "—";
  return `<section class="card"><h2>Details</h2>
    ${row("Flight", dash(t.flightNumber))}${row("Airline", dash(t.airline))}${row("Aircraft", dash(t.aircraft))}${row("Seat", dash(t.seat))}
    ${t.notes ? `<div class="comment">${esc(t.notes)}</div>` : ""}</section>`;
}

// ---------- Journeys ----------

function tabsHTML(active) {
  return `<nav class="tabs"><a href="#/" class="${active === "trips" ? "on" : ""}">Trips</a>` +
    `<a href="#/journeys" class="${active === "journeys" ? "on" : ""}">Journeys</a>` +
    `<a href="#/photos" class="${active === "photos" ? "on" : ""}">Photos</a>` +
    `<a href="#/stats" class="${active === "stats" ? "on" : ""}">Statistics</a>` +
    `<a href="#/profile" class="${active === "profile" ? "on" : ""}">Profile</a>` +
    (state.wall.admin ? `<a href="#/wall" class="${active === "wall" ? "on" : ""}">Wall</a>` : "") + `</nav>`;
}

function indexJourneys() {
  state.tripJourney = new Map();
  for (const j of state.journeys.values()) for (const id of j.tripIds) state.tripJourney.set(id, j.id);
}

const nowSec = () => Math.floor(Date.now() / 1000);
const tripByDoc = (id) => state.trips.find((t) => t.docId === id);
const tripStart = (t) => M.tripDate(t);
const tripEnd = (t) => t.stats.lastFix || M.tripDate(t);

function journeyTrips(j) {
  return j.tripIds.map(tripByDoc).filter(Boolean).sort((a, b) => tripStart(a) - tripStart(b));
}

async function saveJourney(j) {
  const { db, fs } = state.fb;
  j.updatedAt = nowSec();
  await fs.setDoc(fs.doc(db, "users", state.user.uid, "journeys", j.id),
    { name: j.name, comment: j.comment, tripIds: j.tripIds, created: j.created, updatedAt: j.updatedAt });
}

async function createJourney(name, comment = "", tripIds = []) {
  const j = { id: randomId(), name: name.trim() || "Journey", comment: comment.trim(), tripIds: [], created: nowSec(), updatedAt: 0 };
  if (tripIds.length) { state.journeys.set(j.id, j); await addTrips(j, tripIds); }
  else { await saveJourney(j); state.journeys.set(j.id, j); }
  indexJourneys();
  return j;
}

/** Adds trips to j, taking them out of any other journey (a trip belongs to one journey). */
async function addTrips(j, ids) {
  const { db, fs } = state.fb, uid = state.user.uid, b = fs.writeBatch(db), t = nowSec();
  const changed = new Set([j]);
  for (const id of ids) {
    const other = state.journeys.get(state.tripJourney.get(id));
    if (other && other !== j) { other.tripIds = other.tripIds.filter((x) => x !== id); changed.add(other); }
    if (!j.tripIds.includes(id)) j.tripIds.push(id);
  }
  for (const x of changed) {
    x.updatedAt = t;
    b.set(fs.doc(db, "users", uid, "journeys", x.id),
      { name: x.name, comment: x.comment, tripIds: x.tripIds, created: x.created, updatedAt: t });
  }
  await b.commit();
  indexJourneys();
  await syncPublicTrips();
}

async function removeTrip(j, id) {
  j.tripIds = j.tripIds.filter((x) => x !== id);
  await saveJourney(j);
  indexJourneys();
  await syncPublicTrips();
}

async function deleteJourney(j) {
  const { db, fs } = state.fb;
  if (state.sharedJourneys.has(j.id)) await unshareJourney(j.id, state.sharedJourneys.get(j.id));
  const stops = await Photos.load(state.fb, state.user.uid, { journey: j.id });   // photos between its trips
  if (stops.length) await Photos.remove(photoCtx(), { journey: j.id }, stops.map((x) => x.id));
  state.jphotos.delete(`${state.user.uid}/${j.id}`);
  await fs.deleteDoc(fs.doc(db, "users", state.user.uid, "journeys", j.id));
  state.journeys.delete(j.id);
  indexJourneys();
}

// --- Sharing a journey ---
// shares/{shareId} {uid, journeyId, created}; users/{uid}/sharedJourneys/{journeyId} {shareId};
// users/{uid}/publicTrips/{tripId} {journeyId} for every trip of a shared journey (lets the rules
// give read access to exactly those trips). syncPublicTrips() keeps publicTrips in step.

async function shareJourney(j) {
  const { db, fs } = state.fb, uid = state.user.uid, id = randomId(), created = nowSec();
  const b = fs.writeBatch(db);
  b.set(fs.doc(db, "shares", id), { uid, journeyId: j.id, created });
  b.set(fs.doc(db, "users", uid, "sharedJourneys", j.id), { shareId: id, created });
  await b.commit();
  state.sharedJourneys.set(j.id, id);
  await syncPublicTrips();
}

async function unshareJourney(jid, shareId) {
  const { db, fs } = state.fb, uid = state.user.uid;
  const b = fs.writeBatch(db);
  b.delete(fs.doc(db, "users", uid, "sharedJourneys", jid));
  if (shareId) b.delete(fs.doc(db, "shares", shareId));
  await b.commit();
  state.sharedJourneys.delete(jid);
  await syncPublicTrips();
}

async function syncPublicTrips() {
  const { db, fs } = state.fb, uid = state.user.uid;
  const want = new Map();
  for (const jid of state.sharedJourneys.keys()) {
    const j = state.journeys.get(jid);
    if (j) for (const id of j.tripIds) want.set(id, jid);
  }
  const ops = [];
  for (const [id, jid] of want) if (state.publicTrips.get(id) !== jid) ops.push(["set", id, jid]);
  for (const id of state.publicTrips.keys()) if (!want.has(id)) ops.push(["delete", id]);
  for (let i = 0; i < ops.length; i += 400) {
    const b = fs.writeBatch(db);
    for (const [op, id, jid] of ops.slice(i, i + 400)) {
      const ref = fs.doc(db, "users", uid, "publicTrips", id);
      if (op === "set") b.set(ref, { journeyId: jid }); else b.delete(ref);
    }
    await b.commit();
  }
  state.publicTrips = want;
}

function dayCount(a, b) {
  const d = (x) => Date.UTC(x.getFullYear(), x.getMonth(), x.getDate());
  return Math.round((d(b) - d(a)) / 86400000) + 1;
}
function spanText(a, b) {
  try { return new Intl.DateTimeFormat(undefined, { year: "numeric", month: "short", day: "numeric" }).formatRange(a, b); }
  catch { return `${M.dateText(a)} – ${M.dateText(b)}`; }
}
function longDuration(s) {
  if (s < 86400) return M.duration(s);
  const d = Math.floor(s / 86400), h = Math.round((s % 86400) / 3600);
  return `${d} day${d > 1 ? "s" : ""}${h ? ` ${h}h` : ""}`;
}
const regionName = (() => {
  let dn = null;
  try { dn = new Intl.DisplayNames(undefined, { type: "region" }); } catch { /* old browser */ }
  return (c) => { try { return (dn && dn.of(c)) || c; } catch { return c; } };
})();

function journeyStats(trips) {
  const st = { count: trips.length, distance: 0, time: 0, byKind: {}, maxAlt: null, maxSpd: null, longest: null,
               start: null, end: null, countries: [], notes: [] };
  const countries = new Set();
  for (const t of trips) {
    const s = t.stats, time = M.travelTime(t) ?? s.duration ?? 0;
    st.distance += s.distance || 0; st.time += time;
    const k = (st.byKind[t.kind] = st.byKind[t.kind] || { count: 0, distance: 0, time: 0 });
    k.count++; k.distance += s.distance || 0; k.time += time;
    if (s.maxAltitude != null && (!st.maxAlt || s.maxAltitude > st.maxAlt.v)) st.maxAlt = { v: s.maxAltitude, t };
    if (s.maxSpeed > 0 && (!st.maxSpd || s.maxSpeed > st.maxSpd.v)) st.maxSpd = { v: s.maxSpeed, t };
    if (s.distance > 0 && (!st.longest || s.distance > st.longest.stats.distance)) st.longest = t;
    if (!st.start || tripStart(t) < st.start) st.start = tripStart(t);
    if (!st.end || tripEnd(t) > st.end) st.end = tripEnd(t);
    for (const a of [M.fromAirport(t), M.toAirport(t)]) if (a && a.country) countries.add(a.country);
    st.notes.push(...t.tripNotes);
  }
  st.countries = [...countries].map(regionName).sort();
  return st;
}

function placeOf(t, end) {
  const a = end ? M.toAirport(t) : M.fromAirport(t);
  if (a) return a.city || a.name;
  return end ? t.to : t.from;
}

// --- Journeys list ---

function renderJourneys() {
  clearMap();
  const every = [...state.journeys.values()].map((j) => ({ j, trips: journeyTrips(j) }));
  const list = every.filter(({ trips }) => trips.length ? overlapsPeriod(tripStart(trips[0]), trips.map(tripEnd).reduce((a, b) => (b > a ? b : a))) : !state.period)
    .sort((a, b) => ((b.trips[0] ? tripStart(b.trips[0]) / 1000 : b.j.created) - (a.trips[0] ? tripStart(a.trips[0]) / 1000 : a.j.created)));
  const v = $("view-journeys");
  v.innerHTML = `
    <div class="listhead">${tabsHTML("journeys")}
      <div class="tools"><button class="primary" id="jnew">＋ New journey</button></div></div>
    <div class="listbar"><div class="chips"><select class="period" id="jperiod" aria-label="Year or month"></select></div></div>
    <div class="card formcard" id="jform" ${state.newJourney ? "" : "hidden"}>
      <h2>New journey</h2>
      <label class="field">Name<input id="jname" maxlength="80" placeholder="e.g. Turkey & Norway, November 2026"></label>
      <label class="field">Comment (optional)<textarea id="jcomment" maxlength="2000"></textarea></label>
      <div class="formacts"><button class="primary" id="jcreate">Create</button><button class="linkbtn" id="jcancel">Cancel</button></div>
      <div class="error" id="jerr" hidden></div>
    </div>
    <div class="trips">${list.length ? list.map(journeyCard).join("") : every.length ? `<div class="card empty">No journeys in this period.</div>` : `<div class="card empty">
      <b>No journeys yet.</b><br>A journey groups several trips – the flights, drives and train rides of one holiday or business trip –
      and adds up their statistics. Create one, then add trips to it.</div>`}</div>`;
  show("journeys");
  document.title = "Journeys – AeroGPS";
  wirePeriod($("jperiod"), every.flatMap(({ trips }) => trips.map(tripStart)), renderJourneys);
  // Photos and videos of each journey (its trips' and those between them), filled in when loaded.
  for (const { j, trips } of list) {
    Promise.all([...trips.map((t) => tripPhotos(t).catch(() => [])), journeyPhotos(j).catch(() => [])]).then((lists) => {
      const all = lists.flat(), vids = all.filter(Photos.isVideo).length, pics = all.length - vids;
      const el = document.querySelector(`#view-journeys [data-media="${CSS.escape(j.id)}"]`);
      if (!el || !all.length) return;
      el.textContent = [pics ? `📷 ${pics} photo${pics > 1 ? "s" : ""}` : "", vids ? `🎬 ${vids} video${vids > 1 ? "s" : ""}` : ""].filter(Boolean).join(" · ");
      el.hidden = false;
    });
  }
  $("jnew").onclick = () => { state.newJourney = true; $("jform").hidden = false; $("jname").focus(); };
  $("jcancel").onclick = () => { state.newJourney = false; $("jform").hidden = true; };
  $("jcreate").onclick = async () => {
    const b = $("jcreate"); b.disabled = true;
    try {
      const j = await createJourney($("jname").value, $("jcomment").value);
      state.newJourney = false;
      state.openAddFor = j.id;            // open "Add trips" on the new journey's page
      location.hash = `#/journey/${j.id}`;
    } catch (e) { console.error(e); b.disabled = false; $("jerr").hidden = false; $("jerr").textContent = "Couldn't create the journey. Try again."; }
  };
  $("jname").onkeydown = (e) => { if (e.key === "Enter") $("jcreate").click(); };
}

function journeyCard({ j, trips }) {
  const st = journeyStats(trips);
  const kinds = M.KIND_ORDER.filter((k) => st.byKind[k]).map((k) => `${M.KINDS[k].emoji} ${st.byKind[k].count}`).join("  ");
  const when = st.start ? `${spanText(st.start, st.end)} · ${dayCount(st.start, st.end)} days` : "No trips yet";
  const facts = trips.length ? [`${trips.length} trip${trips.length > 1 ? "s" : ""}`, `↔ ${M.group(st.distance / 1000)} km`, `🕑 ${M.duration(st.time)}`] : [];
  if (state.sharedJourneys.has(j.id)) facts.push("🔗 Shared");
  return `<a class="card trip journey" href="#/journey/${esc(j.id)}">
    <div class="kicon jicon">🧭</div>
    <div class="body">
      <div class="top"><span class="route">${esc(j.name)}</span><span class="date">${esc(when)}</span></div>
      ${kinds ? `<div class="kinds">${esc(kinds)}</div>` : ""}
      <div class="facts">${facts.map((f) => `<span>${esc(f)}</span>`).join("")}<span class="media" data-media="${esc(j.id)}" hidden></span></div>
    </div></a>`;
}

// --- One journey ---

function renderJourney(id) {
  clearMap();
  const j = state.journeys.get(id);
  if (!j) return message(`<h1>Journey not found</h1><p>It may have been deleted.</p><a class="primary" href="#/journeys" style="text-decoration:none">Journeys</a>`);
  if (state.openAddFor === id) { state.jPanel = "add"; state.openAddFor = null; }
  renderJourneyView(j, journeyTrips(j), null);
}

/** A journey page. pub = {shareId} for a shared link (read only), null for the owner. */
function renderJourneyView(j, trips, pub) {
  clearMap();
  const st = journeyStats(trips);
  const v = $("view-journey");
  const tripHref = (t) => (pub ? `#/s/${pub.shareId}/${encodeURIComponent(t.docId)}` : `#/trip/${encodeURIComponent(t.key)}`);
  const shareId = pub ? null : state.sharedJourneys.get(j.id);
  const tile = (val, l) => `<div class="card tile"><div class="v">${esc(val)}</div><div class="l">${esc(l)}</div></div>`;
  const unitKind = (x) => (x ? x.t.kind : "car");

  // Timeline with stays in between.
  // Photos taken between the trips are shown in slot k (before trip k; k = trips.length: after the last).
  const slotHTML = (k) => `<div class="stopph" data-slot="${k}" hidden></div>`;
  let tl = slotHTML(0);
  trips.forEach((t, i) => {
    if (i) {
      const prev = trips[i - 1], gap = (tripStart(t) - tripEnd(prev)) / 1000;
      if (gap >= 3 * 3600) {
        const place = placeOf(prev, true) || placeOf(t, false);
        tl += `<div class="stay">🛏 ${esc(longDuration(gap))}${place ? ` in ${esc(place)}` : ""}</div>`;
      }
      tl += slotHTML(i);
    }
    const k = M.KINDS[t.kind], fl = M.isFlight(t);
    const meta = [M.dateTimeText(tripStart(t)), M.duration(M.travelTime(t) ?? t.stats.duration)];
    if (t.stats.distance > 0) meta.push(`${M.group(t.stats.distance / 1000)} km`);
    tl += `<div class="leg" style="--k:${k.color}"><div class="kicon">${k.emoji}</div>
      <a class="lt" href="${tripHref(t)}"><div class="lr${fl ? " mono" : ""}">${esc(M.title(t))}</div>
        <div class="lm">${esc(meta.join(" · "))}</div></a>
      ${pub ? "" : `<button class="rm" data-rm="${esc(t.docId)}" title="Remove from journey" aria-label="Remove from journey">✕</button>`}</div>`;
  });
  if (trips.length) tl += slotHTML(trips.length);

  const byKind = M.KIND_ORDER.filter((k) => st.byKind[k]).map((k) => {
    const b = st.byKind[k];
    return row(`${M.KINDS[k].emoji} ${b.count} ${b.count > 1 ? M.KINDS[k].plural.toLowerCase() : M.KINDS[k].untitled.toLowerCase()}`,
      `${M.group(b.distance / 1000)} km · ${M.duration(b.time)}`);
  }).join("");
  const c = M.noteCosts(st.notes), costs = [];
  if (Object.keys(c.fuel).length) costs.push(row("Fuel", M.sumsText(c.fuel)));
  for (const u of Object.keys(c.fuelAmount).sort()) costs.push(row(u === "kWh" ? "Energy" : "Fuel amount", `${M.decimal(c.fuelAmount[u])} ${u}`));
  if (Object.keys(c.food).length) costs.push(row("Food", M.sumsText(c.food)));
  if (Object.keys(c.fuel).length && Object.keys(c.food).length) costs.push(row("Total", M.sumsText(c.total)));

  v.innerHTML = `
    ${pub ? `<div class="sharedby">🔗 Shared journey · recorded with <a href="/">AeroGPS</a>${state.user ? ' · <a href="#/">My trips</a>' : ""}</div>`
          : '<a class="back" href="#/journeys">‹ Journeys</a>'}
    <div class="dhead">
      <div class="kicon jicon">🧭</div>
      <div><h1>${esc(j.name)}</h1>
        <div class="when">${st.start ? esc(`${spanText(st.start, st.end)} · ${dayCount(st.start, st.end)} days`) : "No trips yet"}</div></div>
      ${pub ? (trips.length ? `<div class="actions"><button class="primary" id="jplay">▶ Play</button></div>` : "") : `<div class="actions">
        ${trips.length ? '<button class="primary" id="jplay">▶ Play</button>' : ""}
        <button class="linkbtn${shareId ? " on" : ""}" id="share">${shareId ? "🔗 Shared" : "🔗 Share"}</button>
        <button class="linkbtn" id="jedit">✎ Edit</button><button class="linkbtn" id="jadd">＋ Add trips</button></div>`}
    </div>
    ${j.comment ? `<div class="jcomment">${esc(j.comment)}</div>` : ""}
    ${pub ? "" : `<div class="card sharebox" id="sharebox" ${state.shareOpen ? "" : "hidden"}>${shareBoxHTML("journey", shareId)}</div>
    <div class="card formcard" id="jpedit" ${state.jPanel === "edit" ? "" : "hidden"}>
      <h2>Edit journey</h2>
      <label class="field">Name<input id="jename" maxlength="80" value="${esc(j.name)}"></label>
      <label class="field">Comment (optional)<textarea id="jecomment" maxlength="2000">${esc(j.comment)}</textarea></label>
      <div class="formacts"><button class="primary" id="jesave">Save</button><button class="linkbtn" id="jecancel">Cancel</button>
        <button class="danger" id="jedel">Delete journey</button></div>
      <div class="error" id="jeerr" hidden></div>
    </div>
    <div class="card formcard" id="jpadd" ${state.jPanel === "add" ? "" : "hidden"}>${addPanelHTML(j)}</div>`}
    ${trips.length ? `
    <div class="tiles">${tile(String(trips.length), trips.length > 1 ? "Trips" : "Trip")}${tile(`${M.group(st.distance / 1000)} km`, "Distance")}
      ${tile(M.duration(st.time), "Time travelling")}${tile(`${dayCount(st.start, st.end)}`, "Days")}</div>
    <div class="grid">
      <div>
        <div class="card mapcard"><div id="jmap" class="map"></div></div>
        <div class="card tl"><h2>Trips</h2>${tl}</div>
        <div class="card photocard" id="jphotos" hidden></div>
      </div>
      <div class="side">
        <section class="card"><h2>By type</h2>${byKind}</section>
        <section class="card"><h2>Records</h2>
          ${row(M.isFlight(st.maxAlt?.t || {}) ? "Highest altitude" : "Max altitude", st.maxAlt ? M.altitude(st.maxAlt.v, unitKind(st.maxAlt)) : "—")}
          ${row("Top speed", st.maxSpd ? M.speed(st.maxSpd.v, unitKind(st.maxSpd)) : "—")}
          ${row("Longest trip", st.longest ? `${M.route(st.longest)} · ${M.group(st.longest.stats.distance / 1000)} km` : "—")}
          ${row("Start", M.dateTimeText(st.start))}${row("End", M.dateTimeText(st.end))}</section>
        ${st.countries.length ? `<section class="card"><h2>Countries (by airports)</h2><div class="comment" style="margin:0">${esc(st.countries.join(", "))}</div></section>` : ""}
        ${costs.length ? `<section class="card"><h2>Costs</h2>${costs.join("")}</section>` : ""}
      </div>
    </div>` : `<div class="card empty">This journey has no trips yet.${pub ? "" : " Use <b>Add trips</b> to pick them from your list."}</div>`}`;
  show("journey");
  document.title = `${j.name} – AeroGPS`;
  if (trips.length) drawJourneyMap(trips, tripHref);
  if (trips.length) showJourneyPhotos(j, trips, pub);
  const jShare = {
    what: "journey", get: () => state.sharedJourneys.get(j.id),
    create: () => shareJourney(j), stop: () => unshareJourney(j.id, state.sharedJourneys.get(j.id)),
  };
  const playURL = (sid) => `${location.origin}${location.pathname}#/s/${sid}/play`;
  if ($("jplay")) $("jplay").onclick = () => openPlayer(j.name, async () => {
    const [pts, photos, stops] = await Promise.all([
      Promise.all(trips.map((t) => (t.stats.pointCount ? loadPoints(t) : Promise.resolve([])))),
      Promise.all(trips.map((t) => tripPhotos(t).catch(() => []))),
      journeyPhotos(j).catch(() => []),
    ]);
    // Photos between trips: shown after the trip before them (or before the first trip).
    const extra = trips.map(() => []);
    for (const ph of stops) {
      const k = slotOf(ph, trips);
      if (k === 0) extra[0].push({ ...ph, stop: "before" }); else extra[k - 1].push({ ...ph, stop: "after" });
    }
    return trips.map((t, i) => ({ ...t, points: pts[i], photos: [...photos[i], ...extra[i]] }));
  }, {
    // Owner only: share the animation in the feed (app Feed tab, main page).
    feed: pub ? null : {
      status: async () => ((await Photos.wall.mine(photoCtx())).animations || {})[`journey:${j.id}`] || null,
      share: async (blob, caption, onProgress) => {
        const up = await Photos.uploadAnimation(photoCtx(), blob, onProgress);
        const status = await Photos.wall.shareAnimation(photoCtx(), up.id,
          { name: feedName(), place: j.name, caption, ref: `journey:${j.id}` });
        return { id: up.id, status };
      },
      remove: (id) => Photos.wall.unshare(photoCtx(), id),
    },
    link: async () => {
      if (pub) return playURL(pub.shareId);
      let sid = state.sharedJourneys.get(j.id);
      if (!sid) {
        if (!window.confirm("Create a public link to this journey? Anyone with the link can watch the animation and see the journey's trips (maps, statistics, notes). You can stop sharing at any time on the journey page.")) return null;
        await shareJourney(j);
        sid = state.sharedJourneys.get(j.id);
        const b = $("share"); if (b) { b.textContent = "🔗 Shared"; b.classList.add("on"); }
        const box = $("sharebox"); if (box) { box.innerHTML = shareBoxHTML("journey", sid); wireShareBox(jShare); }
      }
      return playURL(sid);
    },
  });
  if (pub && pub.autoplay && !state.autoPlayed.has(pub.shareId) && $("jplay")) { state.autoPlayed.add(pub.shareId); $("jplay").click(); }
  if (pub) return;

  $("share").onclick = () => { state.shareOpen = !state.shareOpen; $("sharebox").hidden = !state.shareOpen; };
  wireShareBox(jShare);

  const toggle = (p) => { state.jPanel = state.jPanel === p ? null : p; $("jpedit").hidden = state.jPanel !== "edit"; $("jpadd").hidden = state.jPanel !== "add"; };
  $("jedit").onclick = () => toggle("edit");
  $("jadd").onclick = () => toggle("add");
  $("jecancel").onclick = () => toggle("edit");
  const fail = (id, e) => { console.error(e); $(id).hidden = false; $(id).textContent = "That didn't work. Check your connection and try again."; };
  $("jesave").onclick = async () => {
    const old = { name: j.name, comment: j.comment };
    j.name = $("jename").value.trim() || "Journey"; j.comment = $("jecomment").value.trim();
    try { await saveJourney(j); state.jPanel = null; render(); } catch (e) { Object.assign(j, old); fail("jeerr", e); }
  };
  $("jedel").onclick = async () => {
    if (!window.confirm(`Delete the journey “${j.name}”? Its trips (and their photos) are kept; photos added between the trips are deleted.`)) return;
    try { await deleteJourney(j); location.hash = "#/journeys"; } catch (e) { fail("jeerr", e); }
  };
  wireAddPanel(j);
  for (const b of v.querySelectorAll("[data-rm]")) b.onclick = async () => {
    b.disabled = true;
    try { await removeTrip(j, b.dataset.rm); render(); } catch (e) { b.disabled = false; console.error(e); window.alert("Couldn't remove the trip. Try again."); }
  };

}

function addPanelHTML(j) {
  const cands = state.trips.filter((t) => !j.tripIds.includes(t.docId))
    .sort((a, b) => tripStart(b) - tripStart(a));
  if (!cands.length) return `<h2>Add trips</h2><p class="small">All your trips are already in this journey.</p>`;
  return `<h2>Add trips</h2>
    <div class="pick">${cands.map((t) => {
      const other = state.journeys.get(state.tripJourney.get(t.docId));
      return `<label><input type="checkbox" value="${esc(t.docId)}"> <span>${M.KINDS[t.kind].emoji} ${esc(M.title(t))}
        ${other ? `<span class="mv">· moves from “${esc(other.name)}”</span>` : ""}</span>
        <span class="pd">${esc(M.dateText(tripStart(t)))}</span></label>`;
    }).join("")}</div>
    <div class="formacts"><button class="primary" id="jaddgo" disabled>Add selected</button><button class="linkbtn" id="jaddx">Close</button></div>
    <div class="error" id="jaerr" hidden></div>`;
}

function wireAddPanel(j) {
  const box = $("jpadd");
  const go = $("jaddgo"), boxes = [...box.querySelectorAll("input[type=checkbox]")];
  const x = $("jaddx");
  if (x) x.onclick = () => { state.jPanel = null; box.hidden = true; };
  if (!go) return;
  const upd = () => { const n = boxes.filter((b) => b.checked).length; go.disabled = !n; go.textContent = n ? `Add ${n} trip${n > 1 ? "s" : ""}` : "Add selected"; };
  boxes.forEach((b) => (b.onchange = upd));
  go.onclick = async () => {
    go.disabled = true;
    try { await addTrips(j, boxes.filter((b) => b.checked).map((b) => b.value)); state.jPanel = null; render(); }
    catch (e) { console.error(e); upd(); $("jaerr").hidden = false; $("jaerr").textContent = "Couldn't add the trips. Try again."; }
  };
}

function drawJourneyMap(trips, tripHref) {
  map = L.map("jmap", { preferCanvas: true, worldCopyJump: true, zoomSnap: 0.25 });
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  }).addTo(map);
  const myMap = map, bounds = L.latLngBounds([]);
  const fit = () => { if (bounds.isValid()) myMap.fitBounds(bounds, { padding: [30, 30], maxZoom: 12, animate: false }); };
  const seen = new Set();
  for (const t of trips) {
    for (const ap of [M.fromAirport(t), M.toAirport(t)]) {
      if (!ap) continue;
      bounds.extend([ap.lat, ap.lon]);
      if (seen.has(ap.iata)) continue;
      seen.add(ap.iata);
      L.marker([ap.lat, ap.lon], { icon: L.divIcon({ className: "", html: `<div class="aplabel">${esc(ap.iata)}</div>`, iconSize: [40, 18], iconAnchor: [20, -6] }), zIndexOffset: 500 })
        .bindPopup(`<b>${esc(ap.iata)}</b> ${esc(ap.name)}<br>${esc([ap.city, ap.country].filter(Boolean).join(", "))}`).addTo(myMap);
    }
    if (t.stats.startLat != null) bounds.extend([t.stats.startLat, t.stats.startLon]);
  }
  if (bounds.isValid()) fit(); else myMap.setView([30, 10], 2);
  for (const t of trips) {
    if (!t.stats.pointCount) continue;
    loadPoints(t).then((pts) => {
      if (map !== myMap || !pts.length) return;
      const step = Math.max(1, Math.floor(pts.length / 3000));
      const segs = [];
      let seg = [], q = null;
      for (let i = 0; i < pts.length; i += step) {
        const p = pts[i];
        if (p.hAcc < 0 || p.hAcc > 1000) continue;
        if (q && p.t - q.t > 900 && M.distance(q.lat, q.lon, p.lat, p.lon) > 20000) { segs.push(seg); seg = []; }
        seg.push([p.lat, p.lon]); q = p;
      }
      if (seg.length) segs.push(seg);
      const line = L.polyline(segs, { color: M.KINDS[t.kind].color, weight: 3, opacity: 0.9 })
        .bindTooltip(`${M.KINDS[t.kind].emoji} ${M.title(t)}`, { sticky: true })
        .on("click", () => { location.hash = tripHref(t); })
        .addTo(myMap);
      bounds.extend(line.getBounds());
      fit();
    }).catch((e) => console.warn("Track", t.id, e));
  }
}

// --- Journey on the trip page ---

function journeySectionHTML(t) {
  const j = state.journeys.get(state.tripJourney.get(t.docId));
  if (j) return `<h2>Journey</h2><div class="place"><span class="pv"><a href="#/journey/${esc(j.id)}">🧭 ${esc(j.name)}</a></span>
    <button class="danger" id="jout">Remove</button></div>`;
  const opts = [...state.journeys.values()].sort((a, b) => b.created - a.created)
    .map((x) => `<option value="${esc(x.id)}">${esc(x.name)}</option>`).join("");
  return `<h2>Journey</h2>
    <select class="sel" id="jsel"><option value="">Add to a journey…</option>${opts}<option value="+">＋ New journey…</option></select>
    <div class="inline" id="jnewrow" hidden><input id="jnewname" maxlength="80" placeholder="Journey name"><button class="primary" id="jnewgo">Create</button></div>
    <div class="error" id="jserr" hidden></div>`;
}

function wireJourneySection(t) {
  const sec = $("jsec");
  const redraw = () => { sec.innerHTML = journeySectionHTML(t); wireJourneySection(t); };
  const fail = (e) => { console.error(e); const el = $("jserr"); if (el) { el.hidden = false; el.textContent = "That didn't work. Try again."; } };
  const out = $("jout");
  if (out) out.onclick = async () => {
    out.disabled = true;
    try { await removeTrip(state.journeys.get(state.tripJourney.get(t.docId)), t.docId); redraw(); } catch (e) { out.disabled = false; fail(e); }
  };
  const sel = $("jsel");
  if (!sel) return;
  sel.onchange = async () => {
    if (sel.value === "+") { $("jnewrow").hidden = false; $("jnewname").focus(); return; }
    $("jnewrow").hidden = true;
    const j = state.journeys.get(sel.value);
    if (!j) return;
    sel.disabled = true;
    try { await addTrips(j, [t.docId]); redraw(); } catch (e) { sel.disabled = false; fail(e); }
  };
  $("jnewgo").onclick = async () => {
    const b = $("jnewgo"); b.disabled = true;
    try { await createJourney($("jnewname").value, "", [t.docId]); redraw(); } catch (e) { b.disabled = false; fail(e); }
  };
  $("jnewname").onkeydown = (e) => { if (e.key === "Enter") $("jnewgo").click(); };
}

// ---------- Photos ----------

const photoCtx = () => ({ fb: state.fb, uid: state.user.uid, getToken: () => state.user.getIdToken() });

// ---------- Main page photo wall ----------

async function loadWall() {
  const uid = state.user && state.user.uid;
  try {
    const r = await Photos.wall.mine(photoCtx());
    if (!state.user || state.user.uid !== uid) return;
    state.wall = { items: new Map(Object.entries(r.items || {})), admin: !!r.admin };
    if (state.wall.admin && state.loaded && /^#\/(journeys|stats)?$|^#?$/.test(location.hash)) render();   // shows the Wall tab
  } catch (e) { console.warn("Wall", e); }
}

/** Viewer options for "Show on the main page" (own photos only). */
/** Name shown with what the user puts in the feed: the profile's name, or "First L." from the account. */
function feedName() {
  if (state.profile && state.profile.name) return state.profile.name;
  const parts = String((state.user && state.user.displayName) || "").trim().split(/\s+/).filter(Boolean);
  return parts.length > 1 ? `${parts[0]} ${parts.at(-1)[0]}.` : parts[0] || "A traveller";
}

function wallOpts(placeOfPhoto) {
  const name = () => {
    const parts = String((state.user && state.user.displayName) || "").trim().split(/\s+/).filter(Boolean);
    return parts.length > 1 ? `${parts[0]} ${parts.at(-1)[0]}.` : parts[0] || "";
  };
  return {
    status: (p) => state.wall.items.get(p.id),
    /** Public: may be shown to everyone, with the first name and the city (never the position, time or trip). */
    setPublic: async (p, on) => {
      if (on) {
        const f = { name: name() || "A traveller", place: Photos.placeName(p, placeOfPhoto(p) || ""), caption: p.caption || "" };
        state.wall.items.set(p.id, await Photos.wall.submit(photoCtx(), p, f));
      } else {
        await Photos.wall.withdraw(photoCtx(), p);
        state.wall.items.delete(p.id);
      }
    },
  };
}

/** Admin: photos waiting to appear on the main page, and those on it. */
async function renderWallAdmin() {
  clearMap();
  const v = $("view-wall");
  v.innerHTML = `<div class="listhead">${tabsHTML("wall")}</div><div id="wallbody"><div class="card empty">Loading…</div></div>`;
  show("wall");
  document.title = "Main page wall – AeroGPS";
  if (!state.wall.admin) { $("wallbody").innerHTML = `<div class="card empty">Only admins can review the main page's photos.</div>`; return; }
  const tile = (x, actions) => `<div class="wa-item" data-id="${esc(x.id)}">
      ${x.kind === "video" ? `<video src="${esc(x.video)}" poster="${esc(x.url)}" controls preload="none"></video>` : `<a href="${esc(x.url)}" target="_blank" rel="noopener"><img src="${esc(x.thumb)}" alt=""></a>`}
      <div class="wa-meta"><b>${esc(x.place || "—")}</b><span>${esc(x.name)}</span>${x.caption ? `<span>“${esc(x.caption)}”</span>` : ""}</div>
      <div class="wa-act">${actions}</div></div>`;
  try {
    const [pending, live] = await Promise.all([Photos.wall.pending(photoCtx()),
      fetch(`${API_BASE}/wall`, { cache: "no-store" }).then((r) => r.json()).then((j) => j.items || [])]);
    if (location.hash !== "#/wall") return;
    $("wallbody").innerHTML = `
      <section class="card wa"><h2>Waiting for approval (${pending.length})</h2>
        <p class="small">Approve only photos that are fine for everyone to see on the main page: no one shown without their agreement, no number plates or house numbers, nothing offensive.</p>
        <div class="wa-grid">${pending.map((x) => tile(x, `<button class="primary" data-a="yes">Approve</button><button data-a="no">Reject</button>`)).join("") || '<div class="small">Nothing to review.</div>'}</div></section>
      <section class="card wa"><h2>On the main page (${live.length})</h2>
        <p class="small">Your own photos go up at once. <a href="index.html" target="_blank" rel="noopener">Open the main page</a></p>
        <div class="wa-grid">${live.map((x) => tile(x, `<button data-a="down">Take down</button>`)).join("") || '<div class="small">The wall is empty, so the main page shows its usual top. Open one of your photos and choose “Show on the main page”.</div>'}</div></section>`;
    for (const b of $("wallbody").querySelectorAll(".wa-act button")) b.onclick = async () => {
      const id = b.closest(".wa-item").dataset.id;
      b.disabled = true;
      try {
        if (b.dataset.a === "down") await Photos.wall.remove(photoCtx(), id);
        else await Photos.wall.review(photoCtx(), id, b.dataset.a === "yes");
        b.closest(".wa-item").remove();
      } catch (e) { window.alert(e.message); b.disabled = false; }
    };
  } catch (e) {
    $("wallbody").innerHTML = `<div class="card empty">Couldn't load: ${esc(e.message)}</div>`;
  }
}
let photoLayer = null;

function tripPhotos(t) {
  const have = state.photos.get(t.key);
  if (have) return Promise.resolve(have);
  const p = Photos.load(state.fb, t.owner, t.docId).then((list) => { state.photos.set(t.key, list); return list; });
  state.photos.set(t.key, p);
  p.catch(() => state.photos.delete(t.key));
  return p;
}

function showTripPhotos(t, canAdd) {
  tripPhotos(t).then((list) => { if (currentTrip === t) drawTripPhotos(t, list, canAdd); })
    .catch((e) => { console.warn("Photos", e); if (canAdd && currentTrip === t) drawTripPhotos(t, [], canAdd); });
}

function drawTripPhotos(t, list, canAdd) {
  const card = $("photocard");
  if (!card) return;
  card.hidden = !list.length && !canAdd;
  card.innerHTML = Photos.stripHTML(list, { canAdd });
  const view = (i) => Photos.openViewer(list, i, {
    canEdit: canAdd, wall: canAdd ? wallOpts(() => placeOf(t, true)) : null,
    onCaption: (ph, text) => Photos.setCaption(photoCtx(), t.docId, ph, text).then(() => { ph.caption = text; drawTripPhotos(t, list, canAdd); })
      .catch((e) => window.alert(`Couldn't save the caption: ${e.message}`)),
    onDelete: async (ph) => {
      try { await Photos.remove(photoCtx(), t.docId, [ph.id]); }
      catch (e) { window.alert(`Couldn't delete the photo: ${e.message}`); throw e; }
      setTimeout(() => drawTripPhotos(t, list, canAdd), 0);
    },
    onShow: (ph) => { if (map) { map.setView([ph.lat, ph.lon], Math.max(map.getZoom(), 13)); $("map").scrollIntoView({ behavior: "smooth", block: "nearest" }); } },
  });
  for (const b of card.querySelectorAll(".ph-th")) b.onclick = () => view(+b.dataset.i);
  // Pins on the map
  if (photoLayer) photoLayer.remove();
  if (map) {
    photoLayer = L.layerGroup(list.map((ph, i) => (ph.lat == null ? null : Photos.marker(ph, () => view(i)))).filter(Boolean)).addTo(map);
  }
  const input = card.querySelector('input[type="file"]');
  if (input) input.onchange = async () => {
    const files = [...input.files];
    input.value = "";
    if (!files.length) return;
    const prog = card.querySelector(".ph-prog"), errors = [];
    let done = 0;
    prog.hidden = false;
    const vids = files.filter((f) => /^video\//.test(f.type) || /\.(mov|mp4|m4v)$/i.test(f.name)).length;
    const show = () => { prog.textContent = `Uploading ${done} of ${files.length}…${vids ? " Videos take a little longer (they are converted)." : ""}`; };
    show();
    card.querySelector(".ph-add").classList.add("disabled");
    let pts = [];
    try { pts = t.points || (t.stats.pointCount ? await loadPoints(t) : []); } catch { /* placed by GPS only */ }
    await Photos.upload(photoCtx(), t, pts, files, (f, res) => {
      done++;
      if (res instanceof Error) errors.push(`${f.name}: ${res.message}`);
      else { list.push(res); Photos.sortPhotos(list); }
      show();
    });
    if (currentTrip === t) drawTripPhotos(t, list, canAdd);
    if (errors.length) {
      const pr = $("photocard").querySelector(".ph-prog");
      pr.hidden = false; pr.classList.add("error"); pr.textContent = errors.join(" · ");
    }
  };
}

/** Photos stored on a journey (taken between its trips). */
function journeyPhotos(j) {
  const key = `${j.owner || state.user.uid}/${j.id}`, have = state.jphotos.get(key);
  if (have) return Promise.resolve(have);
  const p = Photos.load(state.fb, j.owner || state.user.uid, { journey: j.id }).then((list) => { state.jphotos.set(key, list); return list; });
  state.jphotos.set(key, p);
  p.catch(() => state.jphotos.delete(key));
  return p;
}

/** Slot of a journey photo: k = before trip k (trips.length = after the last trip). */
function slotOf(ph, trips) {
  if (typeof ph.after === "string") {
    if (ph.after === "") return 0;
    const i = trips.findIndex((t) => t.docId === ph.after);
    if (i >= 0) return i + 1;
  }
  const when = ph.takenAt ? Date.parse(ph.takenAt) : NaN;
  if (isNaN(when)) return trips.length;
  return trips.filter((t) => tripStart(t).getTime() < when).length;
}

function slotLabel(k, trips) {
  if (!trips.length) return "";
  if (k === 0) return `Before ${M.title(trips[0])}`;
  const place = placeOf(trips[k - 1], true);
  return k === trips.length ? `After the last trip${place ? ` · ${place}` : ""}` : `After ${M.title(trips[k - 1])}${place ? ` · ${place}` : ""}`;
}

/** Where to pin a journey photo that has no position: where the previous trip ended (or the first began). */
async function slotPosition(k, trips) {
  const t = trips[Math.max(0, k - 1)], atEnd = k > 0;
  const ap = atEnd ? M.toAirport(t) : M.fromAirport(t);
  if (ap) return [ap.lat, ap.lon];
  if (!atEnd && t.stats.startLat != null) return [t.stats.startLat, t.stats.startLon];
  const pts = t.stats.pointCount ? (await loadPoints(t).catch(() => [])).filter((p) => p.hAcc >= 0 && p.hAcc <= 1000) : [];
  const p = atEnd ? pts.at(-1) : pts[0];
  return p ? [p.lat, p.lon] : null;
}

/** Photos of a journey page: its trips' photos and the photos between them, with upload for the owner. */
function showJourneyPhotos(j, trips, pub) {
  const myMap = map, canEdit = !pub;
  let layer = null;
  const where = (ph) => (ph.trip ? ph.trip.docId : { journey: j.id });
  const moves = [{ value: "", label: slotLabel(0, trips) }, ...trips.map((t, i) => ({ value: t.docId, label: slotLabel(i + 1, trips) }))];

  const draw = (all) => {
    const card = $("jphotos");
    if (!card || map !== myMap) return;
    for (const ph of all) if (ph.stop) {
      ph.slot = slotOf(ph, trips);
      ph.slotValue = ph.slot === 0 ? "" : trips[ph.slot - 1].docId;
      ph.stopLabel = slotLabel(ph.slot, trips);
    }
    // Order: by the journey's story (trip photos by time; stop photos in their slot).
    const order = (ph) => (ph.stop ? (ph.slot === 0 ? tripStart(trips[0]).getTime() - 1 : tripEnd(trips[ph.slot - 1]).getTime() + 1)
      : Date.parse(ph.takenAt || ph.created) || 0);
    all.sort((a, b) => order(a) - order(b) || (Date.parse(a.takenAt || a.created) || 0) - (Date.parse(b.takenAt || b.created) || 0));
    card.hidden = !all.length && !canEdit;
    card.innerHTML = Photos.stripHTML(all, { canAdd: canEdit,
      empty: "Add the photos of this journey. Photos taken during a trip go to that trip; the others are shown between the trips, where they were taken." });
    const view = (i) => Photos.openViewer(all, i, {
      canEdit, moves, wall: canEdit ? wallOpts((ph) => (ph.trip ? placeOf(ph.trip, true) : ph.stopLabel ? ph.stopLabel.split(" · ")[1] : "")) : null,
      onShow: (ph) => { if (map) { map.setView([ph.lat ?? ph.pin[0], ph.lon ?? ph.pin[1]], 12); $("jmap").scrollIntoView({ behavior: "smooth", block: "nearest" }); } },
      onCaption: (ph, text) => Photos.setCaption(photoCtx(), where(ph), ph, text).then(() => {
        ph.caption = text;
        const l = ph.trip ? state.photos.get(ph.trip.key) : state.jphotos.get(`${state.user.uid}/${j.id}`);
        const rec = Array.isArray(l) && l.find((x) => x.id === ph.id);
        if (rec) rec.caption = text;
        draw(all);
      })
        .catch((e) => window.alert(`Couldn't save the caption: ${e.message}`)),
      onDelete: async (ph) => {
        try { await Photos.remove(photoCtx(), where(ph), [ph.id]); }
        catch (e) { window.alert(`Couldn't delete the photo: ${e.message}`); throw e; }
        if (ph.trip) { const l = state.photos.get(ph.trip.key); if (Array.isArray(l)) state.photos.set(ph.trip.key, l.filter((x) => x.id !== ph.id)); }
        else { const l = state.jphotos.get(`${state.user.uid}/${j.id}`); if (Array.isArray(l)) state.jphotos.set(`${state.user.uid}/${j.id}`, l.filter((x) => x.id !== ph.id)); }
        setTimeout(() => draw(all), 0);
      },
      onMove: (ph, value) => Photos.update(photoCtx(), where(ph), ph, { after: value }).then(() => {
        ph.after = value;
        const store = state.jphotos.get(`${state.user.uid}/${j.id}`);
        const rec = Array.isArray(store) && store.find((x) => x.id === ph.id);
        if (rec) rec.after = value;
        draw(all);
      }).catch((e) => window.alert(`Couldn't move the photo: ${e.message}`)),
    });
    for (const b of card.querySelectorAll(".ph-th")) b.onclick = () => view(+b.dataset.i);
    // Thumbnails in the timeline, between the trips
    for (const box of document.querySelectorAll("#view-journey .stopph")) {
      const k = +box.dataset.slot, mine = all.map((ph, i) => [ph, i]).filter(([ph]) => ph.stop && ph.slot === k);
      box.hidden = !mine.length;
      box.innerHTML = mine.map(([ph, i]) => `<button class="ph-th" data-i="${i}" title="${esc(ph.caption || "")}"><img src="${esc(ph.thumb)}" alt="" loading="lazy"></button>`).join("");
      for (const b of box.querySelectorAll(".ph-th")) b.onclick = () => view(+b.dataset.i);
    }
    // Map markers (photos without a position: where the trip before them ended)
    Promise.all(all.map(async (ph) => (ph.lat != null ? null : ph.stop ? (ph.pin = await slotPosition(ph.slot, trips)) : null))).then(() => {
      if (map !== myMap) return;
      if (layer) layer.remove();
      layer = L.layerGroup(all.map((ph, i) => {
        const at = ph.lat != null ? ph : ph.pin ? { ...ph, lat: ph.pin[0], lon: ph.pin[1] } : null;
        return at ? Photos.marker(at, () => view(i)) : null;
      }).filter(Boolean)).addTo(myMap);
    });
    // Upload
    const input = card.querySelector('input[type="file"]');
    if (input) input.onchange = async () => {
      const files = [...input.files];
      input.value = "";
      if (!files.length) return;
      const prog = card.querySelector(".ph-prog"), errors = [];
      let done = 0, toTrips = 0, between = 0;
      prog.hidden = false;
      const vids = files.filter((f) => /^video\//.test(f.type) || /\.(mov|mp4|m4v)$/i.test(f.name)).length;
    const show = () => { prog.textContent = `Uploading ${done} of ${files.length}…${vids ? " Videos take a little longer (they are converted)." : ""}`; };
      show();
      card.querySelector(".ph-add").classList.add("disabled");
      const stopsKey = `${state.user.uid}/${j.id}`;
      await Photos.uploadJourney(photoCtx(), j.id, trips, (t) => (t.stats.pointCount ? loadPoints(t) : Promise.resolve([])), files, (f, res) => {
        done++;
        if (res instanceof Error) { errors.push(`${f.name}: ${res.message}`); show(); return; }
        const { trip, ...rec } = res;
        if (trip) {
          toTrips++;
          const l = state.photos.get(trip.key);
          if (Array.isArray(l)) { l.push({ ...rec }); Photos.sortPhotos(l); }
          all.push({ ...rec, trip });
        } else {
          between++;
          const l = state.jphotos.get(stopsKey);
          if (Array.isArray(l)) l.push({ ...rec });
          all.push({ ...rec, stop: true });
        }
        show();
      });
      if (map !== myMap) return;
      draw(all);
      const pr = $("jphotos").querySelector(".ph-prog");
      pr.hidden = false;
      const parts = [];
      if (toTrips) parts.push(`${toTrips} added to ${toTrips > 1 ? "their trips" : "its trip"}`);
      if (between) parts.push(`${between} shown between the trips`);
      pr.textContent = [parts.join(", "), ...errors].filter(Boolean).join(" · ");
      if (errors.length) pr.classList.add("error");
    };
  };

  Promise.all([
    ...trips.map((t) => tripPhotos(t).then((l) => l.map((ph) => ({ ...ph, trip: t }))).catch(() => [])),
    journeyPhotos(j).then((l) => l.map((ph) => ({ ...ph, stop: true }))).catch((e) => { console.warn("Journey photos", e); return []; }),
  ]).then((lists) => draw(lists.flat()));
}

// ---------- Editing ----------

function editBoxHTML(t) {
  const r = t.raw, fl = t.kind === "airplane";
  const f = (id, label, val, attrs = "") => `<label class="field">${label}<input id="${id}" value="${esc(val || "")}" ${attrs}></label>`;
  return `<h2>Edit trip</h2>
    <div class="imgrid">
      <label class="field">Type<select class="sel" id="edkind">${M.KIND_ORDER.map((k) =>
        `<option value="${k}" ${k === t.kind ? "selected" : ""}>${M.KINDS[k].emoji} ${M.KINDS[k].name}</option>`).join("")}</select></label>
      ${f("edfrom", fl ? "From (airport code)" : "From", r.from, 'maxlength="80"')}
      ${f("edto", fl ? "To (airport code)" : "To", r.to, 'maxlength="80"')}
      <span></span>
    </div>
    <div class="imgrid" id="edflight" ${fl ? "" : "hidden"}>
      ${f("edfn", "Flight number", r.flightNumber, 'maxlength="20"')}${f("edairline", "Airline", r.airline, 'maxlength="60"')}
      ${f("edaircraft", "Aircraft", r.aircraft, 'maxlength="60"')}${f("edseat", "Seat", r.seat, 'maxlength="10"')}
    </div>
    <div id="edveh" ${fl ? "hidden" : ""}>${f("edvehicle", "Vehicle", r.vehicle, 'maxlength="80"')}</div>
    <label class="field">Comment<textarea id="edcomment" maxlength="4000">${esc(r.notes || "")}</textarea></label>
    <div class="formacts"><button class="primary" id="edsave">Save</button><button class="linkbtn" id="edcancel">Cancel</button></div>
    <div class="edrev">
      <div><b>⇄ Reverse trip</b><div class="small">Turns ${esc(M.route(t))} into the way back: the route is swapped and the track runs the other way.
        The date and start time stay the same.</div></div>
      <button class="linkbtn" id="edreverse" ${t.stats.pointCount ? "" : "disabled"}>Reverse</button>
    </div>
    <div class="edrev">
      <div><b>🗑 Delete trip</b><div class="small">Removes this imported trip here and, at the next sync, from the app.</div></div>
      <button class="danger" id="eddelete">Delete</button>
    </div>
    <div class="error" id="ederr" hidden></div>`;
}

function wireEditBox(t) {
  const box = $("editbox"), q = (id) => box.querySelector("#" + id);
  const fail = (e) => { console.error(e); q("ederr").hidden = false; q("ederr").textContent = e.message || "Couldn't save. Check your connection and try again."; };
  const busy = (on) => box.querySelectorAll("button, input, select, textarea").forEach((x) => { x.disabled = on; });
  $("edit").onclick = () => { state.editOpen = !state.editOpen; box.hidden = !state.editOpen; };
  q("edcancel").onclick = () => { state.editOpen = false; box.hidden = true; box.innerHTML = editBoxHTML(t); wireEditBox(t); };
  q("edkind").onchange = () => { const fl = q("edkind").value === "airplane"; q("edflight").hidden = !fl; q("edveh").hidden = fl; };
  const ctx = () => ({ db: state.fb.db, fs: state.fb.fs, uid: state.user.uid });

  q("edsave").onclick = async () => {
    const r = JSON.parse(JSON.stringify(t.raw)), kind = q("edkind").value, fl = kind === "airplane";
    const val = (id) => q(id).value.trim();
    const from = fl ? val("edfrom").toUpperCase() : val("edfrom"), to = fl ? val("edto").toUpperCase() : val("edto");
    if (from !== (r.from || "")) r.autoFrom = false;
    if (to !== (r.to || "")) r.autoTo = false;
    Object.assign(r, { kind, from, to, notes: val("edcomment") });
    if (fl) Object.assign(r, { flightNumber: val("edfn"), airline: val("edairline"), aircraft: val("edaircraft"), seat: val("edseat") });
    else r.vehicle = val("edvehicle");
    busy(true);
    try {
      if (kind !== t.kind && t.stats.pointCount) {            // moving time etc. depend on the type
        r.stats = Edit.statsJSON(M.computeStats(await loadPoints(t), kind));
      }
      const saved = await Edit.save(ctx(), t.docId, r, null, t.chunks || 0);
      replaceTrip(t, saved, null);
    } catch (e) { busy(false); fail(e); }
  };

  q("eddelete").onclick = async () => {
    if (!window.confirm(`Delete “${M.title(t)}”? It is removed here and from the app at its next sync. This can't be undone.`)) return;
    busy(true);
    try { await deleteTrip(t); } catch (e) { busy(false); fail(e); }
  };

  q("edreverse").onclick = async () => {
    if (!window.confirm(`Reverse “${M.route(t)}”? The route and the track will run the other way. Date and start time stay the same.`)) return;
    busy(true);
    try {
      const { raw, points } = Edit.reverse(t.raw, await loadPoints(t));
      const saved = await Edit.save(ctx(), t.docId, raw, points, t.chunks || 0);
      replaceTrip(t, saved, points);
    } catch (e) { busy(false); fail(e); }
  };
}

async function deleteTrip(t) {
  const ctx = { db: state.fb.db, fs: state.fb.fs, uid: state.user.uid };
  if (state.shared.has(t.docId)) await unshare(t.docId, state.shared.get(t.docId));
  const j = state.journeys.get(state.tripJourney.get(t.docId));
  if (j) await removeTrip(j, t.docId);
  const photos = await tripPhotos(t).catch(() => []);
  if (photos.length) await Photos.remove(photoCtx(), t.docId, photos.map((x) => x.id));
  await Edit.remove(ctx, t.docId, t.chunks || 0);
  state.trips = state.trips.filter((x) => x !== t);
  state.points.delete(t.key);
  state.editOpen = false;
  location.hash = "#/";
}

/** Puts the saved version of a trip into the list and shows it. */
function replaceTrip(old, raw, points) {
  const t = M.parseTripJSON(raw);
  Object.assign(t, { docId: old.docId, key: old.key, owner: old.owner,
    chunks: points ? Math.ceil(points.length / 4000) : old.chunks });
  const i = state.trips.indexOf(old);
  if (i >= 0) state.trips[i] = t;
  state.trips.sort((a, b) => M.tripDate(b) - M.tripDate(a));
  if (points) state.points.set(t.key, M.parsePoints(points.map(M.pointLine).join("\n")));
  state.editOpen = false;
  render();
}

// ---------- Sharing ----------

const shareURL = (id) => `${location.origin}${location.pathname}#/s/${id}`;

function shareBoxHTML(what, shareId, t) {
  const where = what === "journey" ? " The maps show where drives and walks start and end."
    : M.isFlight(t) ? "" : " The map shows where the trip starts and ends.";
  const shows = what === "journey"
    ? "this journey only: its name and comment, and all its trips with their maps, statistics, notes (with prices) and details. Trips you add later are included."
    : "this trip only: the map, statistics, notes (with prices) and details.";
  if (!shareId) return `<h2>Share this ${what}</h2>
    <p>Create a link that anyone can open without signing in. It shows ${shows}${esc(where)}
    The link can't be guessed, and you can turn it off at any time.</p>
    <button class="primary" id="sharecreate">Create link</button><div class="error" id="shareerr" hidden></div>`;
  return `<h2>Shared</h2>
    <p>Anyone with this link can see this ${what}.</p>
    <div class="sharelink"><input id="shareurl" readonly value="${esc(shareURL(shareId))}">
      <button class="primary" id="sharecopy">Copy</button></div>
    <div class="shareacts"><a href="#/s/${esc(shareId)}" target="_blank" rel="noopener">Open</a>
      <button class="danger" id="shareoff">Stop sharing</button></div>
    <div class="error" id="shareerr" hidden></div>`;
}

/** o = {what, get(): shareId, create(), stop(), t?} */
function wireShareBox(o) {
  const box = $("sharebox");
  const err = (e) => { console.error(e); const el = $("shareerr"); el.hidden = false; el.textContent = "That didn't work. Check your connection and try again."; };
  const refresh = () => { box.innerHTML = shareBoxHTML(o.what, o.get(), o.t); wireShareBox(o);
    const b = $("share"), on = !!o.get();
    b.textContent = on ? "🔗 Shared" : "🔗 Share"; b.classList.toggle("on", on); };
  const create = $("sharecreate"), copy = $("sharecopy"), off = $("shareoff");
  if (create) create.onclick = async () => {
    create.disabled = true;
    try { await o.create(); refresh(); } catch (e) { create.disabled = false; err(e); }
  };
  if (copy) copy.onclick = async () => {
    const input = $("shareurl");
    try { await navigator.clipboard.writeText(input.value); } catch { input.select(); document.execCommand("copy"); }
    copy.textContent = "Copied"; setTimeout(() => { if (copy.isConnected) copy.textContent = "Copy"; }, 1500);
  };
  if (off) off.onclick = async () => {
    off.disabled = true;
    try { await o.stop(); refresh(); } catch (e) { off.disabled = false; err(e); }
  };
}

function randomId(n = 20) {
  const abc = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
  const max = 256 - (256 % abc.length);                 // no modulo bias
  const b = crypto.getRandomValues(new Uint8Array(n * 2));
  let s = "";
  for (const x of b) { if (x < max) s += abc[x % abc.length]; if (s.length === n) break; }
  return s.length === n ? s : randomId(n);
}

async function share(t) {
  const { db, fs } = state.fb, uid = state.user.uid, id = randomId();
  const created = Math.floor(Date.now() / 1000);
  const b = fs.writeBatch(db);
  b.set(fs.doc(db, "shares", id), { uid, tripId: t.docId, created });
  b.set(fs.doc(db, "users", uid, "shared", t.docId), { shareId: id, created });
  await b.commit();
  state.shared.set(t.docId, id);
}

async function unshare(tripId, shareId) {
  const { db, fs } = state.fb, uid = state.user.uid;
  const b = fs.writeBatch(db);
  b.delete(fs.doc(db, "users", uid, "shared", tripId));
  if (shareId) b.delete(fs.doc(db, "shares", shareId));
  await b.commit();
  state.shared.delete(tripId);
}

/** #/s/<shareId>: a trip someone shared, readable without signing in. */
function renderShared(id, sub) {
  if (!configured) return message("<h1>Not available</h1><p>Shared trips can't be shown on this site yet.</p>");
  if (!state.fb) return loading("Loading trip…");
  const v = state.public.get(id);
  if (v === undefined) {
    const { db, fs } = state.fb;
    const p = (async () => {
      const sd = await fs.getDoc(fs.doc(db, "shares", id));
      if (!sd.exists()) return { error: "gone" };
      const { uid, tripId, journeyId } = sd.data();
      if (journeyId) {
        const jd = await fs.getDoc(fs.doc(db, "users", uid, "journeys", journeyId));
        if (!jd.exists()) return { error: "gone" };
        const r = jd.data();
        const journey = { id: journeyId, owner: uid, name: String(r.name || "Journey"), comment: String(r.comment || ""),
          tripIds: Array.isArray(r.tripIds) ? r.tripIds.map(String) : [] };
        const trips = (await Promise.all(journey.tripIds.map(async (tid) => {
          try {
            const td = await fs.getDoc(fs.doc(db, "users", uid, "trips", tid));
            const x = td.exists() ? td.data() : null;
            if (!x || x.deleted || typeof x.json !== "string") return null;
            const t = M.parseTripJSON(x.json);
            return Object.assign(t, { docId: tid, owner: uid, shareId: id, key: `s:${id}:${tid}`, journeyName: journey.name });
          } catch (e) { console.warn("Shared trip", tid, e); return null; }
        }))).filter(Boolean).sort((a, b) => tripStart(a) - tripStart(b));
        return { journey, trips, shareId: id };
      }
      const td = await fs.getDoc(fs.doc(db, "users", uid, "trips", tripId));
      const r = td.exists() ? td.data() : null;
      if (!r || r.deleted || typeof r.json !== "string") return { error: "gone" };
      const t = M.parseTripJSON(r.json);
      Object.assign(t, { docId: tripId, owner: uid, shareId: id, key: "s:" + id });
      return t;
    })().catch((e) => ({ error: e && e.code === "permission-denied" ? "gone" : "network" }));
    state.public.set(id, p);
    p.then((r) => { state.public.set(id, r); if (location.hash.startsWith("#/s/" + id)) render(); });
    return loading("Loading trip…");
  }
  if (v instanceof Promise) return loading("Loading trip…");
  if (v.error) {
    if (v.error === "network") state.public.delete(id);
    return message(v.error === "gone"
      ? `<h1>Not available</h1><p>This link doesn't exist or its owner stopped sharing it.</p><a class="primary" href="/" style="text-decoration:none">AeroGPS</a>`
      : `<h1>Couldn't load the trip</h1><p>Check your connection and reload the page.</p>`);
  }
  if (v.journey) {
    if (!sub || sub === "play") return renderJourneyView(v.journey, v.trips, { shareId: id, autoplay: sub === "play" });
    const t = v.trips.find((x) => x.docId === sub);
    return t ? renderDetail(t.key) : message(`<h1>Trip not available</h1><p>This trip isn't part of the shared journey any more.</p>
      <a class="primary" href="#/s/${esc(id)}" style="text-decoration:none">Back to the journey</a>`);
  }
  return renderDetail(v.key);
}

// ---------- Map ----------

const noteMarkers = new Map();

function initMap(t) {
  noteMarkers.clear();
  map = L.map("map", { preferCanvas: true, worldCopyJump: true, zoomSnap: 0.25 });
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  }).addTo(map);
  const bounds = [];
  const a = M.fromAirport(t), b = M.toAirport(t);
  if (a && b) {
    L.polyline(M.greatCircle([a.lat, a.lon], [b.lat, b.lon]), { color: "#56627f", weight: 2, dashArray: "6 6", opacity: 0.8 }).addTo(map);
  }
  for (const ap of [a, b]) {
    if (!ap) continue;
    L.marker([ap.lat, ap.lon], { icon: L.divIcon({ className: "", html: `<div class="aplabel">${esc(ap.iata)}</div>`, iconSize: [40, 18], iconAnchor: [20, -6] }) })
      .bindPopup(`<b>${esc(ap.iata)}</b> ${esc(ap.name)}<br>${esc([ap.city, ap.country].filter(Boolean).join(", "))}`).addTo(map);
    L.circleMarker([ap.lat, ap.lon], { radius: 4, color: "#111d36", weight: 2, fillColor: "#fff", fillOpacity: 1 }).addTo(map);
    bounds.push([ap.lat, ap.lon]);
  }
  for (const n of t.tripNotes) {
    if (!M.noteHasPosition(n)) continue;
    const mk = L.marker([n.lat, n.lon], {
      icon: L.divIcon({ className: "", html: `<div class="pin">${M.NOTE_KINDS[n.kind].emoji}</div>`, iconSize: [26, 26], iconAnchor: [13, 13] }),
      zIndexOffset: 1000,
    }).bindPopup(`<b>${esc(M.noteHeadline(n))}</b>${M.noteDetail(n) ? `<br>${esc(M.noteDetail(n))}` : ""}<br><span style="color:#8d97ad">${esc(M.dateTimeText(n.date))}</span>`).addTo(map);
    noteMarkers.set(n.id, mk);
    bounds.push([n.lat, n.lon]);
  }
  const s = t.stats;
  if (s.startLat != null) bounds.push([s.startLat, s.startLon]);
  if (bounds.length > 1) map.fitBounds(bounds, { padding: [30, 30] });
  else if (bounds.length === 1) map.setView(bounds[0], 11);
  else map.setView([30, 10], 2);
}

function drawTrack(t, pts) {
  if (!map || !pts.length) return;
  const color = M.KINDS[t.kind].color;
  // Split where GPS was off for a long time, so the line doesn't pretend to know the way.
  const segs = [];
  let seg = [];
  const step = Math.max(1, Math.floor(pts.length / 20000));
  for (let i = 0; i < pts.length; i += step) {
    const p = pts[i];
    if (p.hAcc < 0 || p.hAcc > 1000) continue;
    const q = seg[seg.length - 1];
    if (q && p.t - q.t > 900 && M.distance(q.lat, q.lon, p.lat, p.lon) > 20000) { segs.push(seg); seg = []; }
    seg.push(p);
  }
  if (seg.length) segs.push(seg);
  const lines = segs.map((sg) => sg.map((p) => [p.lat, p.lon]));
  // Keep longitudes continuous across the antimeridian.
  for (const ln of lines) for (let i = 1; i < ln.length; i++) {
    while (ln[i][1] - ln[i - 1][1] > 180) ln[i][1] -= 360;
    while (ln[i][1] - ln[i - 1][1] < -180) ln[i][1] += 360;
  }
  const casing = L.polyline(lines, { color: "#fff", weight: 6, opacity: 0.7 }).addTo(map);
  const line = L.polyline(lines, { color, weight: 3.5, opacity: 0.95 }).addTo(map);
  const first = lines[0][0], last = lines.at(-1).at(-1);
  L.circleMarker(first, { radius: 6, color: "#fff", weight: 2, fillColor: "#30b955", fillOpacity: 1 }).bindTooltip("Start").addTo(map);
  if (!t.isRecording) L.circleMarker(last, { radius: 6, color: "#fff", weight: 2, fillColor: "#e5372b", fillOpacity: 1 }).bindTooltip("End").addTo(map);
  else L.circleMarker(last, { radius: 7, color: "#fff", weight: 2, fillColor: "#e5372b", fillOpacity: 1 }).bindTooltip("Latest position").addTo(map);
  const b = line.getBounds();
  for (const mk of noteMarkers.values()) b.extend(mk.getLatLng());
  map.fitBounds(b, { padding: [30, 30] });
  for (const mk of noteMarkers.values()) mk.setZIndexOffset(1000);
  casing.bringToBack();
}

function focusNote(id) {
  const mk = noteMarkers.get(id);
  if (!mk || !map) return;
  map.setView(mk.getLatLng(), Math.max(map.getZoom(), 13));
  mk.openPopup();
  $("map").scrollIntoView({ behavior: "smooth", block: "nearest" });
}

function showHover(p) {
  if (!map) return;
  if (!p) { if (hoverMarker) { hoverMarker.remove(); hoverMarker = null; } return; }
  if (!hoverMarker) hoverMarker = L.circleMarker([p.lat, p.lon], { radius: 7, color: "#fff", weight: 2.5, fillColor: "#111d36", fillOpacity: 1 }).addTo(map);
  else hoverMarker.setLatLng([p.lat, p.lon]);
}

// ---------- Chart (altitude / speed over time, one series) ----------

function drawChart(t, pts) {
  const card = $("chartcard");
  if (!card || !pts || pts.length < 3) { if (card) card.hidden = true; return; }
  card.hidden = false;
  for (const b of card.querySelectorAll(".seg button")) b.classList.toggle("on", b.dataset.p === state.profile);
  const fl = M.isFlight(t), alt = state.profile === "altitude";
  const unit = alt ? (fl ? "ft" : "m") : (fl ? "kt" : "km/h");
  const conv = alt ? (fl ? 3.28084 : 1) : (fl ? 1.943844 : 3.6);
  $("charttitle").textContent = `${alt ? "Altitude" : "Speed"} (${unit})`;

  const valid = pts.filter((p) => (alt ? p.vAcc >= 0 : p.spd >= 0));
  const el = $("chart");
  if (valid.length < 3) { el.innerHTML = `<div class="small" style="padding:70px 0;text-align:center">No ${alt ? "altitude" : "speed"} data.</div>`; return; }

  // Downsample to about one point per pixel column, keeping the extreme value of each bucket.
  const W = Math.max(280, el.clientWidth), H = el.clientHeight || 190;
  const pad = { l: 52, r: 10, t: 10, b: 24 };
  const n = Math.min(valid.length, Math.floor((W - pad.l - pad.r) * 1.5));
  const data = [];
  const per = valid.length / n;
  for (let i = 0; i < n; i++) {
    const a = Math.floor(i * per), b = Math.max(a + 1, Math.floor((i + 1) * per));
    let best = valid[a];
    for (let j = a; j < b; j++) {
      const v = alt ? valid[j].alt : valid[j].spd;
      if (Math.abs(v) > Math.abs(alt ? best.alt : best.spd)) best = valid[j];
    }
    data.push({ p: best, v: (alt ? best.alt : best.spd) * conv });
  }
  const t0 = valid[0].t, t1 = valid.at(-1).t;
  let lo = Math.min(...data.map((d) => d.v)), hi = Math.max(...data.map((d) => d.v));
  if (!alt || lo > 0) lo = Math.min(0, lo);
  const ticks = niceTicks(lo, hi, 4);
  lo = ticks[0]; hi = ticks.at(-1);
  const x = (tt) => pad.l + ((tt - t0) / Math.max(1, t1 - t0)) * (W - pad.l - pad.r);
  const y = (v) => pad.t + (1 - (v - lo) / Math.max(1e-9, hi - lo)) * (H - pad.t - pad.b);

  // Path with breaks at gaps longer than 5 minutes.
  let d = "", area = "", segStart = null, prev = null;
  const close = () => { if (segStart != null) area += `L${x(prev.p.t).toFixed(1)},${y(lo)}L${segStart},${y(lo)}Z`; };
  for (const pt of data) {
    const X = x(pt.p.t).toFixed(1), Y = y(pt.v).toFixed(1);
    if (!prev || pt.p.t - prev.p.t > 300) { close(); d += `M${X},${Y}`; area += `M${X},${y(lo)}L${X},${Y}`; segStart = X; }
    else { d += `L${X},${Y}`; area += `L${X},${Y}`; }
    prev = pt;
  }
  close();

  const color = M.KINDS[t.kind].color;
  const timeTicks = niceTimeTicks(t0, t1, Math.max(3, Math.floor((W - pad.l) / 110)));
  const fmtT = (tt) => new Date(tt * 1000).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc($("charttitle").textContent)} over time">
    <g class="axis">
      ${ticks.map((v) => `<line x1="${pad.l}" x2="${W - pad.r}" y1="${y(v)}" y2="${y(v)}" stroke-width="1"/>
        <text x="${pad.l - 8}" y="${y(v) + 4}" text-anchor="end">${esc(M.group(v))}</text>`).join("")}
      ${timeTicks.map((tt) => `<text x="${x(tt)}" y="${H - 6}" text-anchor="middle">${esc(fmtT(tt))}</text>`).join("")}
    </g>
    <path d="${area}" fill="${color}" opacity="0.12"/>
    <path d="${d}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
    <g id="xh" visibility="hidden"><line y1="${pad.t}" y2="${H - pad.b}" stroke="var(--muted)" stroke-width="1" stroke-dasharray="3 3"/>
      <circle r="4.5" fill="${color}" stroke="var(--card)" stroke-width="2"/></g>
    <rect x="${pad.l}" y="0" width="${W - pad.l - pad.r}" height="${H}" fill="transparent" id="hit"/>
  </svg><div class="tip" hidden></div>`;

  const svg = el.querySelector("svg"), xh = el.querySelector("#xh"), tip = el.querySelector(".tip");
  const move = (ev) => {
    const r = svg.getBoundingClientRect();
    const px = ((ev.clientX - r.left) / r.width) * W;
    const tt = t0 + ((px - pad.l) / (W - pad.l - pad.r)) * (t1 - t0);
    let i = 0, j = data.length - 1;
    while (i < j) { const m = (i + j) >> 1; if (data[m].p.t < tt) i = m + 1; else j = m; }
    if (i > 0 && Math.abs(data[i - 1].p.t - tt) < Math.abs(data[i].p.t - tt)) i--;
    const pt = data[i], X = x(pt.p.t), Y = y(pt.v);
    xh.setAttribute("visibility", "visible");
    xh.querySelector("line").setAttribute("x1", X); xh.querySelector("line").setAttribute("x2", X);
    xh.querySelector("circle").setAttribute("cx", X); xh.querySelector("circle").setAttribute("cy", Y);
    tip.hidden = false;
    tip.innerHTML = `<b>${esc(M.group(pt.v))} ${unit}</b> · ${esc(fmtT(pt.p.t))}`;
    const sx = (X / W) * r.width, tw = tip.offsetWidth;
    tip.style.left = `${Math.min(r.width - tw, Math.max(0, sx - tw / 2))}px`;
    tip.style.top = `${Math.max(0, (Y / H) * r.height - 40)}px`;
    showHover(pt.p);
  };
  const leave = () => { xh.setAttribute("visibility", "hidden"); tip.hidden = true; showHover(null); };
  svg.addEventListener("pointermove", move);
  svg.addEventListener("pointerdown", move);
  svg.addEventListener("pointerleave", leave);
}

function niceTicks(lo, hi, count) {
  if (hi - lo < 1e-9) hi = lo + 1;
  const raw = (hi - lo) / count, mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw);
  const out = [];
  for (let v = Math.floor(lo / step) * step; v < hi + step * 0.999; v += step) out.push(+v.toFixed(6));
  return out;
}
function niceTimeTicks(t0, t1, count) {
  const steps = [60, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400];
  const step = steps.find((s) => (t1 - t0) / s <= count) || 86400;
  const out = [];
  for (let v = Math.ceil(t0 / step) * step; v <= t1; v += step) out.push(v);
  return out;
}

// ---------- Download ----------

async function downloadGPX(t) {
  const btn = $("gpx");
  btn.disabled = true;
  const old = btn.textContent;
  btn.textContent = "Preparing…";
  try {
    const pts = t.points || (await loadPoints(t));
    const blob = new Blob([M.makeCompleteGPX(t, pts)], { type: "application/gpx+xml" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${M.fileName(t)}_complete.gpx`;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  } catch (e) {
    console.error(e);
    window.alert("Couldn't prepare the file. Check your connection and try again.");
  } finally {
    btn.disabled = false;
    btn.textContent = old;
  }
}

// ---------- Start ----------

$("apple").onclick = () => signIn("apple");
$("google").onclick = () => signIn("google");
$("signout").onclick = () => { state.fb && state.fb.mod.signOut(state.fb.auth); location.hash = "#/"; };
$("refresh").onclick = () => { state.points.clear(); loadTrips(); };
$("importbtn").onclick = () => {
  const box = $("importbox");
  if (!box.hidden) return;
  box.hidden = false;
  openImporter(box, {
    getToken: () => state.user.getIdToken(), uid: state.user.uid, db: state.fb.db, fs: state.fb.fs,
    onCreated: ({ json, id, points }) => {
      const t = M.parseTripJSON(json);
      Object.assign(t, { docId: id, key: id, owner: state.user.uid, chunks: Math.ceil(points.length / 4000) });
      state.trips.push(t);
      state.trips.sort((a, b) => M.tripDate(b) - M.tripDate(a));
      state.points.set(t.key, points);
      location.hash = `#/trip/${encodeURIComponent(t.key)}`;
    },
  });
};

// Import from Google Maps needs the import service (server/app.py) behind /api.
function checkImport() {
  fetch(`${API_BASE}/health`, { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).then((h) => {
    state.importAvailable = !!(h && h.ok && h.routing);
    if (state.user) $("importbtn").hidden = !state.importAvailable;
  }).catch((e) => console.warn("Import service:", e));
}
checkImport();
fetch("data/airports.json").then((r) => r.json()).then((a) => { M.setAirports(a); render(); }).catch(() => {});
render();
initFirebase();
