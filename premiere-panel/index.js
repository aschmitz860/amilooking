const ppro = require("premierepro");
const { storage } = require("uxp");
try { document.getElementById("ver").textContent = `Panel ${require("uxp").versions.plugin}`; } catch { /* older UXP */ }
const lfs = storage.localFileSystem;

const TICKS_PER_SECOND = 254016000000;
const PORTS = Array.from({ length: 20 }, (_, i) => 8777 + i);
const BIN_NAME = "amilooking";
const $ = (id) => document.getElementById(id);

const cfg = {
  mode: localStorage.getItem("mode") || "local",
  url: localStorage.getItem("url") || "",
  token: localStorage.getItem("token") || "",
};
let server = null; // { base, headers }
let job = null;
let building = false;
let polling = false;
let fails = 0;
let mediaFolder = null;
let confirmArmed = null;
let skipMissing = false;
const built = new Set(JSON.parse(localStorage.getItem("built") || "[]"));

function log(msg, cls = "") {
  const line = document.createElement("div");
  line.textContent = msg;
  if (cls) line.className = cls;
  $("log").appendChild(line);
  $("log").scrollTop = $("log").scrollHeight;
}
let step = "";
const phase = (msg, cls = "muted") => { $("phase").textContent = msg; $("phase").className = cls; if (cls === "muted") step = msg; };
const baseName = (p) => String(p).split(/[\\/]/).pop();
/** "C0122.MP4.proxy.mp4", "C0122_Proxy.mov" and "C0122.MP4" all reduce to "c0122". */
const stemOf = (name) => String(name).toLowerCase().replace(/\.proxy\.mp4$/, "").replace(/\.[a-z0-9]+$/, "").replace(/[_\- ]proxy$/, "");

function timeout(ms) {
  return new Promise((_, reject) => setTimeout(() => reject(new Error("timed out")), ms));
}

async function request(path, opts = {}) {
  if (!server) throw Object.assign(new Error("not connected"), { status: 0 });
  const r = await Promise.race([fetch(`${server.base}${path}`, { ...opts, headers: { ...server.headers, ...(opts.headers || {}) } }), timeout(8000)]);
  if (!r.ok) {
    let detail = "";
    try { detail = (await r.json()).detail || ""; } catch { /* not JSON */ }
    throw Object.assign(new Error(detail || `HTTP ${r.status}`), { status: r.status });
  }
  return r.json();
}

/* ---------------- connecting ---------------- */

async function probeLocal(base) {
  try {
    const r = await Promise.race([fetch(`${base}/api/state`), timeout(1500)]);
    if (!r.ok) return null;
    const st = await r.json();
    return "folder" in st ? { base, headers: {} } : null;
  } catch {
    return null;
  }
}

async function connect() {
  if (cfg.mode === "cloud") {
    if (!cfg.url || !cfg.token) return null;
    return { base: cfg.url.replace(/\/+$/, ""), headers: { "X-Amilooking-Token": cfg.token } };
  }
  if (server && (await probeLocal(server.base))) return server;
  const found = (await Promise.all(PORTS.map((p) => probeLocal(`http://127.0.0.1:${p}`)))).filter(Boolean);
  return found[0] || null;
}

function setConn(cls, text) {
  $("dot").className = `dot ${cls}`;
  $("conn").textContent = text;
}

async function refresh() {
  if (building || polling) return;
  polling = true;
  try {
    server = await connect();
    if (!server) {
      job = null;
      setConn("", cfg.mode === "cloud" ? "Team server not set up. Open Settings." : "amilooking isn't running on this computer");
      if (cfg.mode === "cloud") $("settings").classList.remove("hidden");
      fails++;
      return render();
    }
    let st;
    try {
      st = await request("/api/state");
    } catch (e) {
      job = null;
      fails++;
      if (e.status === 401) setConn("", "Token not accepted. Make a new one in amilooking › Account.");
      else if (e.status === 503 || e.status === 502 || e.status === 504) setConn("wait", "The team server is asleep. Open amilooking in your browser to wake it.");
      else setConn("", cfg.mode === "cloud" ? `Can't reach the team server (${e.message})` : "amilooking isn't running on this computer");
      return render();
    }
    fails = 0;
    const where = cfg.mode === "cloud" ? (st.user || "team server") : server.base.replace("http://", "");
    if (!st.folder) {
      job = null;
      setConn("wait", `No review open · ${where}`);
      return render("Open a review in amilooking first.");
    }
    setConn("on", `${st.name || baseName(st.folder)} · ${where}`);
    try {
      job = await request("/api/premiere/job");
    } catch {
      job = null;
    }
    render();
  } finally {
    polling = false;
  }
}

function render(emptyHint) {
  if (job) {
    const secs = job.ranges.reduce((a, r) => a + (r.end - r.start), 0);
    $("job-name").textContent = job.name;
    const done = built.has(job.id) || job.built;
    $("job-meta").textContent = `${job.ranges.length} clips · ${fmt(secs)} · sent ${job.created.replace("T", " ")}`
      + (done ? " · already built" : "");
  } else {
    $("job-name").textContent = "Nothing sent yet";
    $("job-meta").textContent = emptyHint || "In amilooking, open Export and choose Premiere panel.";
  }
  $("media").classList.toggle("hidden", !(job && job.remote) && !mediaFolder);
  setBuildLabel();
}

function setBuildLabel() {
  const b = $("build");
  b.disabled = !job || building;
  if (building) return;
  b.textContent = confirmArmed ? confirmArmed.label : job && (built.has(job.id) || job.built) ? "Build again" : "Build";
}

function fmt(sec) {
  const m = Math.floor(sec / 60), s = Math.round(sec % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

// Polls every 3 s, backing off to 15 s while nothing answers.
(function loop() {
  refresh().finally(() => setTimeout(loop, Math.min(15000, 3000 * Math.max(1, fails))));
})();

/* ---------------- settings ---------------- */

function showSettings() {
  $("mode").selected = cfg.mode;
  $("url").value = cfg.url;
  $("token").value = cfg.token;
  $("cloud-fields").classList.toggle("hidden", cfg.mode !== "cloud");
  $("settings").classList.toggle("hidden");
}
$("open-settings").addEventListener("click", showSettings);
$("mode").addEventListener("change", (e) => $("cloud-fields").classList.toggle("hidden", e.target.selected !== "cloud"));
$("save").addEventListener("click", async () => {
  cfg.mode = $("mode").selected || "local";
  cfg.url = String($("url").value || "").trim();
  cfg.token = String($("token").value || "").trim();
  if (cfg.mode === "cloud" && !/^https:\/\//.test(cfg.url)) { $("test").textContent = "The URL should start with https://"; return; }
  for (const k of ["mode", "url", "token"]) localStorage.setItem(k, cfg[k]);
  server = null;
  fails = 0;
  $("test").textContent = "Testing…";
  await refresh();
  $("test").textContent = server && $("dot").className.includes("on") ? "Connected" : $("conn").textContent;
  if ($("dot").className.includes("on")) setTimeout(() => $("settings").classList.add("hidden"), 800);
});

/* ---------------- media folder ---------------- */

(async function restoreMedia() {
  const t = localStorage.getItem("mediaToken");
  if (!t) return;
  try {
    mediaFolder = await lfs.getEntryForPersistentToken(t);
    $("media-path").textContent = mediaFolder.nativePath;
  } catch {
    localStorage.removeItem("mediaToken");
  }
})();

async function chooseMedia() {
  const f = await lfs.getFolder();
  if (!f) return false;
  mediaFolder = f;
  $("media-path").textContent = f.nativePath;
  try { localStorage.setItem("mediaToken", await lfs.createPersistentToken(f)); } catch { /* not persisted; ask again next time */ }
  render();
  return true;
}
$("pick-media").addEventListener("click", chooseMedia);

async function scanFolder(folder, depth = 0, out = new Map()) {
  if (depth > 6) return out;
  for (const e of await folder.getEntries()) {
    if (e.isFolder) await scanFolder(e, depth + 1, out);
    else {
      const k = e.name.toLowerCase();
      for (const key of new Set([k, "~" + stemOf(k)])) {
        if (!out.has(key)) out.set(key, []);
        out.get(key).push(e);
      }
    }
  }
  return out;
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

/** The plain ProjectItem each ClipProjectItem came from: the sequence editor only accepts those. */
const rawItem = new Map();

async function mediaItems(project) {
  const byPath = new Map(), byName = new Map();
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
    rawItem.set(clip, item);
    const name = baseName(path);
    const prev = byPath.get(path);
    // Prefer the master clip over subclips of the same file.
    if (!prev || (prev.name !== name && clip.name === name)) byPath.set(path, clip);
    for (const k of [name.toLowerCase(), "~" + stemOf(name)]) {
      if (!byName.has(k) || clip.name === name) byName.set(k, clip);
    }
  }
  return { byPath, byName };
}

async function importBin(project) {
  const root = await project.getRootItem();
  for (const it of await root.getItems()) {
    const f = ppro.FolderItem.cast(it);
    if (f && it.name === BIN_NAME) return f;
  }
  try {
    commit(project, "amilooking: bin", () => [root.createBinAction(BIN_NAME, true)]);
    for (const it of await root.getItems()) {
      const f = ppro.FolderItem.cast(it);
      if (f && it.name === BIN_NAME) return f;
    }
  } catch { /* older API: import to the root */ }
  return null;
}

/** Finds a project item for each source: by path, then by file name in the project, then in the media folder.
 *  A proxy reviewed in the cloud resolves to its original by name, or failing that by name without extension. */
async function resolveSources(project, ranges) {
  const sources = new Map();
  for (const r of ranges) if (!sources.has(r.path)) sources.set(r.path, r);
  let { byPath, byName } = await mediaItems(project);
  const found = new Map(), toImport = new Map(), missing = [];
  let scanned = null;
  const notProxy = (c) => !/\.proxy\.mp4$/i.test(c.name);
  for (const [path, r] of sources) {
    const name = job.remote ? r.name || baseName(path) : baseName(path);
    const hit = (!job.remote && byPath.get(path)) || byName.get(name.toLowerCase());
    if (hit) { found.set(path, hit); continue; }
    if (!job.remote) { toImport.set(path, path); continue; }
    if (mediaFolder && !scanned) { phase("Looking in your media folder…"); scanned = await scanFolder(mediaFolder); }
    let cands = ((scanned && scanned.get(name.toLowerCase())) || []).filter(notProxy);
    if (!cands.length && r.proxy) {
      const loose = byName.get("~" + stemOf(name));
      if (loose) { found.set(path, loose); continue; }
      cands = ((scanned && scanned.get("~" + stemOf(name))) || []).filter(notProxy);
    }
    let pick = cands[0];
    if (cands.length > 1 && r.size && !r.proxy) {
      for (const c of cands) {
        try { if ((await c.getMetadata()).size === r.size) { pick = c; break; } } catch { /* keep the first */ }
      }
    }
    if (pick) toImport.set(path, pick.nativePath);
    else missing.push(name);
  }
  if (toImport.size) {
    phase(`Importing ${toImport.size} file${toImport.size > 1 ? "s" : ""}…`);
    const files = [...new Set(toImport.values())];
    const before = new Set((await mediaItems(project)).byPath.keys());
    if (!(await project.importFiles(files, true, null, false))) throw new Error("Premiere refused the import");
    ({ byPath, byName } = await mediaItems(project));
    const imported = [];
    for (const [path, local] of toImport) {
      const hit = byPath.get(local) || byName.get(baseName(local).toLowerCase());
      if (hit) { found.set(path, hit); if (!before.has(local)) imported.push(hit); }
      else missing.push(job.remote ? sources.get(path).name || baseName(path) : baseName(path));
    }
    await moveToBin(project, imported);
  }
  return { found, missing };
}

/** Tidies freshly imported clips into the amilooking bin; leaves them in the root if that fails. */
async function moveToBin(project, items) {
  if (!items.length) return;
  try {
    const bin = await importBin(project);
    if (!bin) return;
    const root = await project.getRootItem();
    commit(project, "amilooking: move to bin", () => items.map((it) => root.createMoveItemAction(it, bin)));
  } catch (e) {
    log(`Imported to the project root (couldn't use the ${BIN_NAME} bin: ${e.message || e})`, "muted");
  }
}

/** Overwrites the clip onto V1/A1. The sequence editor rejects a ClipProjectItem ("Invalid parameter"). */
function placeClip(project, editor, clip, at, n) {
  const item = rawItem.get(clip) || ppro.ProjectItem.cast(clip) || clip;
  const attempts = [
    () => editor.createOverwriteItemAction(item, tick(at), 0, 0),
    () => editor.createOverwriteItemAction(clip, tick(at), 0, 0),
    () => editor.createInsertProjectItemAction(item, tick(at), 0, 0, false),
  ];
  let first;
  for (const make of attempts) {
    try { return commit(project, `amilooking: clip ${n}`, () => [make()]); } catch (e) { first ||= e; }
  }
  throw first;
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

async function overlapCount(sequence, from, len) {
  let n = 0;
  for (const it of await trackItems(sequence)) {
    const s = (await it.getStartTime()).ticksNumber, e = (await it.getEndTime()).ticksNumber;
    if (e > from && s < from + len) n++;
  }
  return n;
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

function showMissing(names) {
  const el = $("missing");
  el.classList.remove("hidden");
  el.innerHTML = `<h3 class="warn">${names.length} file${names.length > 1 ? "s" : ""} not found</h3>
    <div class="muted">Import ${names.length > 1 ? "them" : "it"} into this project, or choose the folder ${names.length > 1 ? "they're" : "it's"} in.</div>`;
  for (const n of names.slice(0, 12)) { const d = document.createElement("div"); d.textContent = n; el.appendChild(d); }
  if (names.length > 12) { const d = document.createElement("div"); d.textContent = `…and ${names.length - 12} more`; el.appendChild(d); }
  const row = document.createElement("div");
  row.className = "row";
  row.style.marginTop = "8px";
  const pick = document.createElement("sp-button");
  pick.setAttribute("size", "s");
  pick.textContent = "Choose media folder…";
  pick.addEventListener("click", async () => { if (await chooseMedia()) { el.classList.add("hidden"); runBuild(); } });
  const skip = document.createElement("sp-button");
  skip.setAttribute("size", "s");
  skip.setAttribute("variant", "secondary");
  skip.textContent = "Build without them";
  skip.addEventListener("click", () => { el.classList.add("hidden"); skipMissing = true; runBuild(); });
  row.appendChild(pick);
  row.appendChild(skip);
  el.appendChild(row);
}

/* ---------------- build ---------------- */

async function build() {
  const project = await ppro.Project.getActiveProject();
  if (!project) throw new Error("Open a Premiere project first");
  phase("Checking the cut…");
  job = await request("/api/premiere/job");
  let ranges = job.ranges;
  const { found, missing } = await resolveSources(project, ranges);
  if (missing.length && !skipMissing) {
    showMissing([...new Set(missing)]);
    phase("Some clips need media", "warn");
    return;
  }
  skipMissing = false;
  ranges = ranges.filter((r) => found.has(r.path));
  if (!ranges.length) throw new Error("None of the clips could be found");

  let sequence, cursor;
  if ($("target").selected === "active") {
    sequence = await project.getActiveSequence();
    if (!sequence) throw new Error("No active sequence. Open one, or choose New sequence.");
    cursor = (await sequence.getPlayerPosition()).ticksNumber;
    const total = ranges.reduce((a, r) => a + (r.end - r.start), 0) * TICKS_PER_SECOND;
    const n = await overlapCount(sequence, cursor, total);
    if (n && !(confirmArmed && confirmArmed.id === job.id)) {
      confirmArmed = { id: job.id, label: `Overwrite ${n} clip${n > 1 ? "s" : ""} in “${sequence.name}”?` };
      phase(`This writes over ${n} clip${n > 1 ? "s" : ""} after the playhead. Click again to confirm.`, "warn");
      setTimeout(() => { confirmArmed = null; setBuildLabel(); }, 8000);
      return;
    }
  } else {
    const first = ranges.find((r) => r.has_video !== false) || ranges[0];
    phase("Creating the sequence…");
    sequence = await project.createSequenceFromMedia(job.name, [found.get(first.path)]);
    if (!sequence) throw new Error("Couldn't create the sequence");
    await clearSequence(project, sequence);
    cursor = 0;
  }
  confirmArmed = null;
  const seqFrame = Number(await sequence.getTimebase());
  cursor = roundTo(cursor, seqFrame);
  const start = cursor;
  log(`Building “${sequence.name}”…`);

  const editor = ppro.SequenceEditor.getEditor(sequence);
  const originals = new Map();
  for (const path of new Set(ranges.map((r) => r.path))) {
    const clip = found.get(path);
    originals.set(path, [await clip.getInPoint(ppro.Constants.MediaType.VIDEO), await clip.getOutPoint(ppro.Constants.MediaType.VIDEO)]);
  }

  const markers = [];
  const placed = [];
  try {
    for (const [i, r] of ranges.entries()) {
      phase(`Placing clip ${i + 1} of ${ranges.length}…`);
      const clip = found.get(r.path);
      const ft = r.frame_ticks;
      const inF = Math.round((r.start * TICKS_PER_SECOND) / ft);
      const outF = Math.round((r.end * TICKS_PER_SECOND) / ft);
      if (outF <= inF) continue;
      const dur = roundTo((outF - inF) * ft, seqFrame);

      commit(project, "amilooking: set in/out", () => [clip.createSetInOutPointsAction(tick(inF * ft), tick(outF * ft))]);
      placeClip(project, editor, clip, cursor, i + 1);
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
      phase("Adding markers…");
      const seqMarkers = await ppro.Markers.getMarkers(sequence);
      commit(project, "amilooking: markers", () =>
        markers.map((m) => seqMarkers.createAddMarkerAction(m.name, "Comment", tick(m.at), tick(m.len), m.comment)));
      log(`Added ${markers.length} markers`);
    }
  } finally {
    for (const [path, [inPt, outPt]] of originals) {
      const clip = found.get(path);
      try {
        commit(project, "amilooking: restore in/out", () => [clip.createSetInOutPointsAction(inPt, outPt)]);
      } catch (e) {
        log(`Couldn't restore in/out on ${baseName(path)}: ${e.message}`, "err");
      }
    }
  }

  await verify(sequence, placed, seqFrame);
  try {
    if (project.openSequence) await project.openSequence(sequence);
    else await project.setActiveSequence(sequence);
  } catch { /* the sequence is still in the project panel */ }
  built.add(job.id);
  localStorage.setItem("built", JSON.stringify([...built].slice(-50)));
  request("/api/premiere/built", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: job.id, placed: placed.length, missing }) }).catch(() => {});
  phase(`Done: ${placed.length} clips, ${fmt((cursor - start) / TICKS_PER_SECOND)}${missing.length ? ` (${missing.length} skipped)` : ""}`, "ok");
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

function lockInputs(on) {
  for (const id of ["target", "markers", "pick-media", "save"]) {
    if (on) $(id).setAttribute("disabled", ""); else $(id).removeAttribute("disabled");
  }
}

async function runBuild() {
  if (building || !server) return;
  building = true;
  step = "";
  lockInputs(true);
  const b = $("build");
  b.disabled = true;
  b.textContent = "Building…";
  if (!confirmArmed) $("log").textContent = "";
  try {
    await build();
  } catch (e) {
    const msg = String(e.message || e);
    const where = step ? ` while ${step.replace(/…$/, "").replace(/^./, (c) => c.toLowerCase())}` : "";
    phase(e.status === 401 ? "Token not accepted. Make a new one in amilooking › Account." : e.status === 409 ? "No review is open in amilooking." : `Build failed${where}: ${msg}`, "err");
    log(`${msg}${where}`, "err");
    if (e.stack) console.error(e.stack);
    if (job && e.status == null) {
      request("/api/premiere/built", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: job.id, placed: 0, error: `${msg}${where}`, stack: String(e.stack || "").slice(0, 2000) }) }).catch(() => {});
    }
  } finally {
    building = false;
    lockInputs(false);
    setBuildLabel();
  }
}
$("build").addEventListener("click", runBuild);
$("target").addEventListener("change", () => { confirmArmed = null; setBuildLabel(); });
