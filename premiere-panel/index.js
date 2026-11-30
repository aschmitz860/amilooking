const ppro = require("premierepro");

const TICKS_PER_SECOND = 254016000000;
const PORTS = Array.from({ length: 20 }, (_, i) => 8777 + i);
const $ = (id) => document.getElementById(id);

let server = null;
let job = null;
let building = false;

function log(msg, cls = "") {
  const line = document.createElement("div");
  line.textContent = msg;
  if (cls) line.className = cls;
  $("log").appendChild(line);
  $("log").scrollTop = $("log").scrollHeight;
}

async function getJSON(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${r.status}`);
  return r.json();
}

/* ---------------- amilooking server ---------------- */

async function probe(base) {
  try {
    const st = await getJSON(`${base}/api/state`);
    return Array.isArray(st.clips) ? { base, folder: st.folder } : null;
  } catch {
    return null;
  }
}

async function connect() {
  if (server && (await probe(server.base))) return server;
  const found = (await Promise.all(PORTS.map((p) => probe(`http://127.0.0.1:${p}`)))).filter(Boolean);
  server = found[0] || null;
  return server;
}

async function refresh() {
  if (building) return;
  const s = await connect();
  $("dot").className = s ? "dot on" : "dot";
  if (!s) {
    $("conn").textContent = "amilooking isn't running";
    job = null;
  } else {
    const folder = (s.folder || "").split("/").filter(Boolean).pop() || "no project";
    $("conn").textContent = `${folder} · ${s.base.replace("http://", "")}`;
    try {
      job = await getJSON(`${s.base}/api/premiere/job`);
    } catch {
      job = null;
    }
  }
  if (job) {
    const secs = job.ranges.reduce((a, r) => a + (r.end - r.start), 0);
    $("job-name").textContent = job.name;
    $("job-meta").textContent =
      `${job.ranges.length} clips · ${fmt(secs)} · sent ${job.created.replace("T", " ")}`;
  } else {
    $("job-name").textContent = "Nothing sent yet";
    $("job-meta").textContent = "In amilooking, open Export and click “Send to Premiere”.";
  }
  $("build").disabled = !job;
}

function fmt(sec) {
  const m = Math.floor(sec / 60), s = Math.round(sec % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

/* ---------------- Premiere helpers ---------------- */

const tick = (n) => ppro.TickTime.createWithTicks(String(n));
const roundTo = (ticks, unit) => Math.round(ticks / unit) * unit;

function commit(project, label, makeActions) {
  let ok = false;
  project.lockedAccess(() => {
    const actions = makeActions();
    ok = project.executeTransaction((compound) => {
      for (const a of actions) compound.addAction(a);
    }, label);
  });
  if (!ok) throw new Error(`${label} failed`);
}

async function mediaItems(project) {
  const byPath = new Map();
  const queue = await (await project.getRootItem()).getItems();
  while (queue.length) {
    const item = queue.shift();
    const clip = ppro.ClipProjectItem.cast(item);
    if (!clip) {
      const folder = ppro.FolderItem.cast(item);
      if (folder) queue.push(...(await folder.getItems()));
      continue;
    }
    if ((await clip.getContentType()) !== ppro.Constants.ContentType.MEDIA) continue;
    const path = await clip.getMediaFilePath();
    if (!path) continue;
    const name = path.split("/").pop();
    const prev = byPath.get(path);
    // Prefer the master clip over subclips of the same file.
    if (!prev || (prev.name !== name && clip.name === name)) byPath.set(path, clip);
  }
  return byPath;
}

async function resolveItems(project, paths) {
  let items = await mediaItems(project);
  const missing = paths.filter((p) => !items.has(p));
  if (missing.length) {
    log(`Importing ${missing.length} file${missing.length > 1 ? "s" : ""}…`);
    await project.importFiles(missing, true, null, false);
    items = await mediaItems(project);
  }
  const still = paths.filter((p) => !items.has(p));
  if (still.length) throw new Error(`Couldn't import: ${still.join(", ")}`);
  return items;
}

async function trackItems(sequence) {
  const out = [];
  const nv = await sequence.getVideoTrackCount();
  for (let i = 0; i < nv; i++) {
    out.push(...(await (await sequence.getVideoTrack(i)).getTrackItems(ppro.Constants.TrackItemType.CLIP, false)));
  }
  const na = await sequence.getAudioTrackCount();
  for (let i = 0; i < na; i++) {
    out.push(...(await (await sequence.getAudioTrack(i)).getTrackItems(ppro.Constants.TrackItemType.CLIP, false)));
  }
  return out;
}

async function clearSequence(project, sequence) {
  const items = await trackItems(sequence);
  if (!items.length) return;
  const editor = ppro.SequenceEditor.getEditor(sequence);
  let ok = false;
  project.lockedAccess(() => {
    ppro.TrackItemSelection.createEmptySelection((sel) => {
      for (const it of items) sel.addItem(it, true);
      const action = editor.createRemoveItemsAction(sel, false, ppro.Constants.MediaType.ANY, false);
      ok = project.executeTransaction((compound) => compound.addAction(action), "amilooking: clear sequence");
    });
  });
  if (!ok) throw new Error("Couldn't clear the new sequence");
}

/* ---------------- build ---------------- */

async function build() {
  const project = await ppro.Project.getActiveProject();
  if (!project) throw new Error("Open a Premiere project first");
  const fresh = await getJSON(`${server.base}/api/premiere/job`);
  const ranges = fresh.ranges;
  const items = await resolveItems(project, [...new Set(ranges.map((r) => r.path))]);

  let sequence;
  let cursor;
  if ($("target").selected === "active") {
    sequence = await project.getActiveSequence();
    if (!sequence) throw new Error("No active sequence");
    cursor = (await sequence.getPlayerPosition()).ticksNumber;
  } else {
    sequence = await project.createSequenceFromMedia(fresh.name, [items.get(ranges[0].path)]);
    if (!sequence) throw new Error("Couldn't create the sequence");
    await clearSequence(project, sequence);
    cursor = 0;
  }
  const seqFrame = Number(await sequence.getTimebase());
  cursor = roundTo(cursor, seqFrame);
  const start = cursor;
  log(`Building “${sequence.name}”…`);

  const editor = ppro.SequenceEditor.getEditor(sequence);
  const originals = new Map();
  for (const path of new Set(ranges.map((r) => r.path))) {
    const clip = items.get(path);
    originals.set(path, [await clip.getInPoint(ppro.Constants.MediaType.VIDEO), await clip.getOutPoint(ppro.Constants.MediaType.VIDEO)]);
  }

  const markers = [];
  const placed = [];
  try {
    for (const [i, r] of ranges.entries()) {
      const clip = items.get(r.path);
      const ft = r.frame_ticks;
      const inF = Math.round((r.start * TICKS_PER_SECOND) / ft);
      const outF = Math.round((r.end * TICKS_PER_SECOND) / ft);
      if (outF <= inF) continue;
      const dur = roundTo((outF - inF) * ft, seqFrame);

      commit(project, "amilooking: set in/out", () => [clip.createSetInOutPointsAction(tick(inF * ft), tick(outF * ft))]);
      commit(project, `amilooking: clip ${i + 1}`, () => [editor.createOverwriteItemAction(clip, tick(cursor), 0, 0)]);
      placed.push({ at: cursor, inSec: (inF * ft) / TICKS_PER_SECOND });

      for (const m of r.markers || []) {
        const at = roundTo(cursor + (m.start * TICKS_PER_SECOND - inF * ft), seqFrame);
        if (at < cursor || at >= cursor + dur) continue;
        const len = m.end != null ? roundTo(Math.max(0, Math.min(m.end * TICKS_PER_SECOND - inF * ft, dur) - (at - cursor)), seqFrame) : 0;
        markers.push({ name: m.name, comment: m.comment || "", at, len });
      }
      cursor += dur;
      log(`  ${i + 1}/${ranges.length}  ${r.name}  ${fmt(r.start)}–${fmt(r.end)}`);
    }

    if ($("markers").checked && markers.length) {
      const seqMarkers = await ppro.Markers.getMarkers(sequence);
      commit(project, "amilooking: markers", () =>
        markers.map((m) => seqMarkers.createAddMarkerAction(m.name, "Comment", tick(m.at), tick(m.len), m.comment)));
      log(`Added ${markers.length} markers`);
    }
  } finally {
    for (const [path, [inPt, outPt]] of originals) {
      const clip = items.get(path);
      try {
        commit(project, "amilooking: restore in/out", () => [clip.createSetInOutPointsAction(inPt, outPt)]);
      } catch (e) {
        log(`Couldn't restore in/out on ${path.split("/").pop()}: ${e.message}`, "err");
      }
    }
  }

  await verify(sequence, placed, seqFrame);
  log(`Done: ${placed.length} clips, ${fmt((cursor - start) / TICKS_PER_SECOND)}`, "ok");
}

/** Checks the first placed clip landed with the source in point we asked for. */
async function verify(sequence, placed, seqFrame) {
  if (!placed.length) return;
  const v1 = await sequence.getVideoTrack(0);
  const items = await v1.getTrackItems(ppro.Constants.TrackItemType.CLIP, false);
  for (const it of items) {
    if (Math.abs((await it.getStartTime()).ticksNumber - placed[0].at) > seqFrame / 2) continue;
    const got = (await it.getInPoint()).seconds;
    const off = got - placed[0].inSec;
    if (Math.abs(off) > 0.05) log(`Check: first clip's source in is ${off.toFixed(2)}s off what amilooking picked`, "err");
    return;
  }
}

$("build").addEventListener("click", async () => {
  if (building || !server) return;
  building = true;
  $("build").disabled = true;
  $("log").textContent = "";
  try {
    await build();
  } catch (e) {
    log(String(e.message || e), "err");
  } finally {
    building = false;
    refresh();
  }
});

refresh();
setInterval(refresh, 3000);
