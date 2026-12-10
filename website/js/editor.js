// Editing trips on the website. Trips are changed in the app's own JSON (unknown fields are
// kept), get a new updatedAt, and are saved like the app saves them, so the app takes the
// newer copy at its next sync (and the new track, if it changed).
import * as M from "./model.js?v=202612100955";

const CHUNK = 4000;

/** Reverses a trip: B → A. Same start time; the track, notes and directions are mirrored. */
export function reverse(raw, points) {
  const r = JSON.parse(JSON.stringify(raw));
  if (!points.length) throw new Error("This trip has no track to reverse.");
  const t0 = points[0].t, t1 = points.at(-1).t;
  const pts = points.slice().reverse().map((p) => ({ ...p, t: t0 + (t1 - p.t), crs: p.crs >= 0 ? (p.crs + 180) % 360 : p.crs }));
  [r.from, r.to] = [r.to || "", r.from || ""];
  [r.autoFrom, r.autoTo] = [!!r.autoTo, !!r.autoFrom];
  r.tripNotes = (r.tripNotes || []).map((n) => {
    const d = Date.parse(n.date);
    return isNaN(d) ? n : { ...n, date: M.isoSec(new Date((t0 + (t1 - d / 1000)) * 1000)) };
  }).sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
  r.stats = statsJSON(M.computeStats(pts, r.kind));
  return { raw: r, points: pts };
}

export function statsJSON(stats) {
  const o = {};
  for (const [k, v] of Object.entries(stats)) if (v != null) o[k] = v instanceof Date ? M.isoSec(v) : v;
  return o;
}

/**
 * Saves a trip to users/{uid}/trips/{docId}. points: new track to upload, or null to keep the
 * track. oldChunks: the number of chunks stored now (extra ones are deleted).
 */
export async function save(ctx, docId, raw, points, oldChunks) {
  const { db, fs, uid } = ctx;
  const now = new Date(Math.floor(Date.now() / 1000) * 1000);
  const r = { ...raw, updatedAt: M.isoSec(now) };
  const b = fs.writeBatch(db);
  const ref = (...p) => fs.doc(db, "users", uid, "trips", docId, ...p);
  let chunks = oldChunks;
  if (points) {
    const lines = points.map(M.pointLine);
    chunks = Math.ceil(lines.length / CHUNK);
    for (let i = 0; i < chunks; i++) b.set(ref("chunks", String(i).padStart(5, "0")), { i, csv: lines.slice(i * CHUNK, (i + 1) * CHUNK).join("\n") });
    for (let i = chunks; i < oldChunks; i++) b.delete(ref("chunks", String(i).padStart(5, "0")));
  }
  const first = r.stats && r.stats.firstFix ? Date.parse(r.stats.firstFix) : Date.parse(r.created);
  b.set(ref(), {
    json: JSON.stringify(r, null, 2), updatedAt: now.getTime() / 1000, pointCount: (r.stats && r.stats.pointCount) || 0,
    chunks, kind: r.kind, date: (isNaN(first) ? now.getTime() : first) / 1000, deleted: false,
  });
  await b.commit();
  return r;
}

/**
 * Deletes a trip the way the app does: the trip document becomes a deletion marker
 * {deleted, updatedAt} (so the app removes its copy at the next sync) and the track is deleted.
 */
export async function remove(ctx, docId, chunks) {
  const { db, fs, uid } = ctx;
  const b = fs.writeBatch(db);
  for (let i = 0; i < chunks; i++) b.delete(fs.doc(db, "users", uid, "trips", docId, "chunks", String(i).padStart(5, "0")));
  b.set(fs.doc(db, "users", uid, "trips", docId), { deleted: true, updatedAt: Math.floor(Date.now() / 1000) });
  await b.commit();
}
