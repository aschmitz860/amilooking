'use strict';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const median = (a) => { if (!a.length) return 0; const b = Float64Array.from(a).sort(); const m = b.length >> 1; return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2; };
const fmt = (t) => { if (t == null || isNaN(t)) return '–'; const m = Math.floor(t / 60); const s = t - m * 60; return `${m}:${s.toFixed(1).padStart(4, '0')}`; };
const pct = (x) => (x == null ? '–' : `${Math.round(x * 100)}%`);

// Hosted mode: 401 means the session expired; a gateway error means the server went to sleep.
async function apiError(r) {
  let d = r.statusText;
  try { d = (await r.json()).detail || d; } catch {}
  if (r.status === 401) connection('signedout');
  else if ([502, 503, 504].includes(r.status)) checkAwake();
  const e = new Error(d);
  e.status = r.status;
  return e;
}
const api = {
  async get(url) { const r = await fetch(url); if (!r.ok) throw await apiError(r); return r.json(); },
  async post(url, body) {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
    if (!r.ok) throw await apiError(r);
    return r;
  },
};

let connState = 'ok';
function connection(st) {
  if (st === connState) return;
  connState = st;
  const el = $('#conn-banner');
  const msgs = {
    lost: 'Lost connection to amilooking. Your picks are saved. Reconnecting…',
    signedout: 'You were signed out. <button onclick="location.href=\'/auth/login?next=/\'">Sign in again</button>',
    asleep: 'The server went to sleep after 30 minutes with nobody using it. Your work is saved. <button onclick="location.reload()">Wake it up</button>',
  };
  el.innerHTML = msgs[st] || '';
  el.classList.toggle('hidden', st === 'ok');
}

// A 5xx can be a restart or a hiccup; only the wake page's own answer means the server is really asleep.
let checking = null;
function checkAwake() {
  if (!S.state?.cloud) return connection('lost');
  checking ||= fetch('/healthz', { cache: 'no-store' }).then(async (r) => {
    let d = {};
    try { d = await r.json(); } catch {}
    connection(d.asleep ? 'asleep' : r.ok ? 'ok' : 'lost');
  }).catch(() => connection('lost')).finally(() => { checking = null; });
}

// The server stops 30 minutes after the last sign of someone using it. Polling doesn't count, so the
// page says so itself while you're active, uploading, or playing video, even in a background tab.
let lastInput = Date.now();
for (const ev of ['pointerdown', 'keydown', 'wheel', 'pointermove']) {
  addEventListener(ev, () => { lastInput = Date.now(); }, { passive: true, capture: true });
}
setInterval(() => {
  if (!S.state?.cloud || connState === 'asleep' || connState === 'signedout') return;
  const uploading = Object.values(S.uploading || {}).some((u) => !u.done && !u.error && !u.cancelled);
  const playing = typeof video !== 'undefined' && !video.paused;
  if (Date.now() - lastInput < 120000 || uploading || playing) api.post('/api/heartbeat').catch(() => {});
}, 60000);

const DEFAULTS = {
  split: 'sentence',
  thresh: 9, yScale: 1.6, yScaleModel: 1, smooth: 0.3, gapFill: 0.3, minLook: 0.5,
  preRoll: 0.15, postRoll: 0.3, minChunk: 1.5, partialBelow: 0.6,
  wEye: 50, wScript: 35, wFluency: 10, wRecency: 5,
  autoplay: true, showPartial: false, audioFps: 29.97, gazeSource: 'model', advance: true, mediaRoot: '',
};

const S = {
  state: null, A: null, settings: { ...DEFAULTS },
  view: 'script', line: null, seg: null, clip: null, chunk: null,
  looking: {}, dist: {}, auto: {}, segById: {}, byLine: {}, clipOrder: {}, order: {},
  rejects: new Set(), range: null, loadedClip: null, doneSig: '', undo: [], uploading: {},
};

const video = $('#video');
const canvas = $('#timeline');

/* ---------------- gaze ---------------- */

// 'landmarks' is the older MediaPipe geometry estimate (mx/my), kept so it can be compared or fallen back to.
function gazeSource(g) {
  return S.settings.gazeSource === 'landmarks' && g.mx ? 'landmarks' : (g.engine || 'landmarks');
}

function gazeXY(g) {
  return S.settings.gazeSource === 'landmarks' && g.mx ? [g.mx, g.my] : [g.gx, g.gy];
}

// People often spend more time reading notes than looking into the lens, so the most common direction
// isn't necessarily the camera. The gaze model's angles are relative to the camera, so its search is
// weighted toward (0, 0); landmark angles are relative to the head and have no such anchor.
const CAMERA_PRIOR_DEG = 10;

function autoCenter(g) {
  const B = 2, R = 60, nb = (2 * R) / B, [gx, gy] = gazeXY(g), prior = gazeSource(g) !== 'landmarks';
  const hist = new Float32Array(nb * nb);
  for (let i = 0; i < g.st.length; i++) {
    if (g.st[i] !== 1) continue;
    const bx = Math.floor((gx[i] + R) / B), by = Math.floor((gy[i] + R) / B);
    if (bx >= 0 && bx < nb && by >= 0 && by < nb) hist[by * nb + bx]++;
  }
  let best = -1, bi = 0;
  for (let y = 2; y < nb - 2; y++) for (let x = 2; x < nb - 2; x++) {
    let s = 0;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) s += hist[(y + dy) * nb + x + dx];
    if (prior) s *= Math.exp(-(((x * B - R + B / 2) ** 2) + ((y * B - R + B / 2) ** 2)) / (2 * CAMERA_PRIOR_DEG ** 2));
    if (s > best) { best = s; bi = y * nb + x; }
  }
  let cx = (bi % nb) * B - R + B / 2, cy = Math.floor(bi / nb) * B - R + B / 2;
  for (let it = 0; it < 3; it++) {
    const xs = [], ys = [];
    for (let i = 0; i < g.st.length; i++) if (g.st[i] === 1 && Math.hypot(gx[i] - cx, gy[i] - cy) < 6) { xs.push(gx[i]); ys.push(gy[i]); }
    if (xs.length < 5) break;
    cx = median(xs); cy = median(ys);
  }
  return { cx, cy };
}

function manualCenter(id) {
  const c = S.state.calib?.[id], g = S.A?.clips[id]?.gaze;
  // A calibration is only valid for the gaze source it was made with.
  return c && g && (c.src || 'landmarks') === gazeSource(g) ? c : null;
}

function centerFor(id) {
  const c = manualCenter(id);
  if (c) return c;
  const g = S.A.clips[id]?.gaze;
  if (!g) return null;
  return (S.auto[`${id}|${gazeSource(g)}`] ||= autoCenter(g));
}

function runs(arr) {
  const out = [];
  let a = 0;
  for (let i = 1; i <= arr.length; i++) if (i === arr.length || arr[i] !== arr[a]) { out.push({ v: arr[a], a, b: i }); a = i; }
  return out;
}

const BLINK_MAX_S = 0.4;

// 1 = eye contact, 0 = looking away, -1 = no face
function computeLooking(id) {
  const g = S.A.clips[id]?.gaze;
  if (!g) { delete S.looking[id]; return; }
  const st = S.settings, n = g.st.length, fps = g.fps, c = centerFor(id), [gx, gy] = gazeXY(g);
  const yScale = gazeSource(g) === 'landmarks' ? st.yScale : st.yScaleModel;
  const half = Math.round((st.smooth * fps) / 2);
  const out = new Int8Array(n), dist = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    if (g.st[i] === 0) { out[i] = -1; dist[i] = NaN; continue; }
    if (g.st[i] === 2) { out[i] = 2; dist[i] = NaN; continue; }
    const xs = [], ys = [];
    for (let k = Math.max(0, i - half); k <= Math.min(n - 1, i + half); k++) if (g.st[k] === 1) { xs.push(gx[k]); ys.push(gy[k]); }
    const d = Math.hypot(median(xs) - c.cx, (median(ys) - c.cy) / yScale);
    dist[i] = d;
    out[i] = d <= st.thresh ? 1 : 0;
  }
  // Closed-looking eyes count as a blink only if short and surrounded by eye contact. Longer runs are almost
  // always lowered lids from reading notes, which must count as looking away.
  const maxBlink = Math.max(1, Math.round(BLINK_MAX_S * fps));
  for (const r of runs(out)) {
    if (r.v !== 2) continue;
    const before = r.a > 0 ? out[r.a - 1] : out[r.b] ?? 0, after = r.b < n ? out[r.b] : before;
    out.fill(r.b - r.a <= maxBlink && before === 1 && after === 1 ? 1 : 0, r.a, r.b);
  }
  const gap = Math.round(st.gapFill * fps), minLook = Math.round(st.minLook * fps);
  let rs = runs(out);
  rs.forEach((r, k) => { if (r.v !== 1 && r.b - r.a <= gap && k > 0 && k < rs.length - 1) out.fill(1, r.a, r.b); });
  rs = runs(out);
  rs.forEach((r) => { if (r.v === 1 && r.b - r.a < minLook) out.fill(0, r.a, r.b); });
  S.looking[id] = out;
  S.dist[id] = dist;
}

function lookAt(id, t) {
  const l = S.looking[id], g = S.A?.clips[id]?.gaze;
  if (!l) return null;
  const i = Math.floor(t * g.fps);
  return i >= 0 && i < l.length ? l[i] : null;
}

function eyeFraction(id, s, e) {
  const l = S.looking[id], g = S.A.clips[id]?.gaze;
  if (!l) return null;
  const a = Math.max(0, Math.ceil(s * g.fps)), b = Math.min(l.length, Math.floor(e * g.fps) + 1);
  if (b <= a) return null;
  let k = 0;
  for (let i = a; i < b; i++) if (l[i] === 1) k++;
  return k / (b - a);
}

function lookRuns(id, s, e, v) {
  const l = S.looking[id], g = S.A.clips[id]?.gaze;
  if (!l) return [];
  const a = Math.max(0, Math.floor(s * g.fps)), b = Math.min(l.length, Math.ceil(e * g.fps));
  const sub = Array.from(l.subarray(a, b), (x) => (x === 1 ? 1 : 0));
  return runs(sub).filter((r) => r.v === v).map((r) => ({ start: (a + r.a) / g.fps, end: (a + r.b) / g.fps }));
}

/* ---------------- scoring ---------------- */

function computeAll() {
  if (!S.A) return;
  S.clipOrder = {};
  S.state.clips.forEach((c, i) => (S.clipOrder[c.id] = i));
  for (const id of Object.keys(S.A.clips)) computeLooking(id);
  S.segById = {};
  S.byLine = {};
  for (const seg of S.A.segments) {
    S.segById[seg.id] = seg;
    (S.byLine[seg.line] ||= []).push(seg);
  }
  const st = S.settings;
  for (const [line, segs] of Object.entries(S.byLine)) {
    segs.sort((a, b) => (S.clipOrder[a.clip] - S.clipOrder[b.clip]) || (a.start - b.start));
    let n = 0;
    for (const seg of segs) {
      seg.partial = seg.coverage < st.partialBelow;
      seg.attempt = seg.partial ? null : ++n;
    }
    segs.forEach((seg) => {
      seg.eye = eyeFraction(seg.clip, seg.start, seg.end);
      const script = seg.coverage * seg.accuracy;
      const fluency = Math.max(0, 1 - 0.25 * seg.fillers - 0.15 * seg.ins);
      const recency = seg.partial ? 0 : n > 1 ? (seg.attempt - 1) / (n - 1) : 1;
      const eye = seg.eye ?? 0.5;
      const wEye = isAudio(seg.clip) ? 0 : st.wEye;
      const wsum = wEye + st.wScript + st.wFluency + st.wRecency || 1;
      let score = (wEye * eye + st.wScript * script + st.wFluency * fluency + st.wRecency * recency) / wsum;
      const coverage = Math.min(1, seg.coverage / 0.9);
      score *= coverage;
      seg.score = Math.round(score * 100);
      seg.parts = { eye: seg.eye, eyePending: seg.eye == null && !isAudio(seg.clip), script, fluency, recency, coverage,
        w: { eye: wEye / wsum, script: st.wScript / wsum, fluency: st.wFluency / wsum, recency: st.wRecency / wsum } };
    });
    let ranked = [...segs].sort((a, b) => (S.rejects.has(a.id) - S.rejects.has(b.id)) || (b.score - a.score));
    // While someone is working on a line, keep its takes where they are, so keys 1-9 and the cards don't move
    // under them after a reject or a re-score. The order refreshes when they change lines.
    const frozen = S.order[line];
    if (frozen && +line === S.line) {
      const pos = new Map(frozen.map((id, i) => [id, i]));
      ranked = [...segs].sort((a, b) => (pos.get(a.id) ?? 1e9) - (pos.get(b.id) ?? 1e9) || (b.score - a.score));
    }
    [...segs].sort((a, b) => (S.rejects.has(a.id) - S.rejects.has(b.id)) || (b.score - a.score)).forEach((s, i) => (s.rank = i + 1));
    S.byLine[line] = ranked;
  }
}

function scoreTip(s) {
  const p = s.parts;
  if (!p) return '';
  const row = (label, v, w) => `${label}: ${v == null ? 'pending' : pct(v)} × ${Math.round(w * 100)}%`;
  const rows = [];
  if (p.w.eye) rows.push(p.eyePending ? `Eye contact: still being analysed (counted as 50%) × ${Math.round(p.w.eye * 100)}%` : row('Eye contact', p.eye, p.w.eye));
  rows.push(row('Script accuracy', p.script, p.w.script), row('No fillers / extra words', p.fluency, p.w.fluency), row('Later take', p.recency, p.w.recency));
  if (p.coverage < 1) rows.push(`× ${pct(p.coverage)} because it only covers part of the line`);
  return `Score ${s.score}/100\n${rows.join('\n')}\nChange the weights in Settings.`;
}

function lineSegs(lineIdx) {
  const all = S.byLine[lineIdx] || [];
  return S.settings.showPartial ? all : all.filter((s) => !s.partial || pickedId(lineIdx) === s.id);
}
const spokenLines = () => (S.A?.lines || []).filter((l) => !l.header && l.n > 0);
const lineByIdx = (i) => S.A?.lines[i];
const pickedId = (lineIdx) => S.state.picks?.[lineByIdx(lineIdx)?.key];
const scoreClass = (x) => (x >= 75 ? 'good' : x >= 50 ? 'mid' : 'bad');
const clipName = (id) => { const c = (S.state?.clips || []).find((x) => x.id === id); return c ? (c.proxy ? c.original : c.name) : id; };
const clipInfo = (id) => (S.state?.clips || []).find((c) => c.id === id);
const isAudio = (id) => clipInfo(id)?.has_video === false;
const fmtSize = (b) => (b == null ? '' : b > 1e9 ? `${(b / 1e9).toFixed(1)} GB` : b > 1e6 ? `${(b / 1e6).toFixed(1)} MB` : `${Math.round(b / 1e3)} KB`);

/* ---------------- data loading ---------------- */

async function refreshState() {
  S.state = await api.get('/api/state');
  S.settings = { ...DEFAULTS, ...(S.state.settings || {}) };
  S.rejects = new Set(S.state.rejects || []);
  renderHeader();
}

async function refreshAnalysis() {
  if (!S.state?.folder) return;
  S.A = await api.get(`/api/analysis?split=${S.settings.split}`);
  S.auto = {};
  computeAll();
  if (S.line == null || !lineByIdx(S.line) || lineByIdx(S.line).header) S.line = spokenLines()[0]?.idx ?? null;
  if (S.seg && !S.segById[S.seg]) S.seg = null;
  if (!S.clip && S.state.clips.length) S.clip = S.state.clips[0].id;
  render();
  if (S.view === 'script' && !S.seg && S.line != null && lineSegs(S.line).length && !inSetup()) selectLine(S.line, false);
}

// Running clips also change signature each processed minute, which is when new eye-tracking data is saved.
function doneSignature() {
  return (S.state?.clips || []).map((c) => `${c.id}${c.media.status[0]}${c.asr.status[0]}${c.regaze?.status[0] || ''}${c.media.status === 'running' ? Math.floor((c.media.ready_s || 0) / 60) : ''}`).join(',');
}

async function poll() {
  try {
    const prevFolder = S.state?.folder;
    const fresh = await api.get('/api/state');
    if (!S.state || fresh.folder !== prevFolder) {
      S.state = fresh;
      S.settings = { ...DEFAULTS, ...(fresh.settings || {}) };
      S.rejects = new Set(fresh.rejects || []);
    } else {
      S.state.clips = fresh.clips || [];
    }
    renderHeader();
    renderAspJobs();
    renderSetup();
    if (!S.loadedDone) {
      if (S.loadedClip) refreshPartial();
      else if (S.view === 'script' && S.seg) playSeg(S.segById[S.seg], false);
      else if (S.view === 'clips' && S.clip) ensureClip(S.clip);
    }
    const sig = doneSignature();
    if (sig !== S.doneSig || prevFolder !== S.state.folder) {
      S.doneSig = sig;
      await refreshAnalysis();
    } else if (S.view === 'clips') {
      renderLeft();
    }
    pollFails = 0;
    if (connState === 'lost' || connState === 'asleep') connection('ok');
  } catch (e) {
    console.warn(e);
    if (e.status === 401 || [502, 503, 504].includes(e.status)) return;
    if (++pollFails >= 2) connection('lost');
  }
}
let pollFails = 0;

let saveTimer = null;
const pendingSave = new Set();
function saveState(keys) {
  keys.forEach((k) => pendingSave.add(k));
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushSave, 250);
}
function flushSave() {
  clearTimeout(saveTimer);
  if (!pendingSave.size) return Promise.resolve();
  const keys = [...pendingSave];
  pendingSave.clear();
  return api.post('/api/state', saveBody(keys)).catch((e) => {
    keys.forEach((k) => pendingSave.add(k));
    toast(`Couldn't save your last change (${e.message}). Retrying…`, { kind: 'error', ms: 5000 });
    saveTimer = setTimeout(flushSave, 3000);
  });
}
const saveBody = (keys) => Object.fromEntries(keys.map((k) => [k, k === 'rejects' ? [...S.rejects] : k === 'settings' ? S.settings : S.state[k]]));
window.addEventListener('beforeunload', () => {
  if (pendingSave.size) navigator.sendBeacon('/api/state', new Blob([JSON.stringify(saveBody([...pendingSave]))], { type: 'application/json' }));
});

/* ---------------- playback ---------------- */

let loadToken = 0;

// While a clip is still processing, its preview is a growing file that plays up to `ready` seconds.
function previewState(id) {
  const info = clipInfo(id);
  if (!info) return { ok: false, msg: '' };
  if (info.media.status === 'done') return { ok: true, done: true };
  const ready = info.media.ready_s || 0;
  if (info.has_video !== false && info.media.status === 'running' && ready > 2) return { ok: true, done: false, ready, dur: info.duration };
  return { ok: false, msg: info.media.status === 'error' ? `Video failed: ${info.media.error}` : 'Preparing video preview…' };
}

function updatePartialNote(needT) {
  const ps = S.loadedClip && previewState(S.loadedClip);
  const el = $('#player-note');
  if (!ps || !ps.ok || ps.done) { el.textContent = ''; return; }
  el.textContent = needT != null && needT > ps.ready
    ? `This moment (${fmt(needT)}) isn't processed yet — ready up to ${fmt(ps.ready)} of ${fmt(ps.dur)}`
    : `Still processing — preview ready up to ${fmt(ps.ready)} of ${fmt(ps.dur)}`;
}

// Swaps a growing preview for a newer one (or the finished file) without losing the playhead.
function refreshPartial() {
  const id = S.loadedClip, ps = previewState(id);
  const atEnd = video.paused && video.duration && video.currentTime >= video.duration - 1 && ps.ready > video.duration + 5;
  if (!(ps.done || video.error || atEnd)) { updatePartialNote(S.range?.start); return; }
  const t = video.currentTime || 0, playing = !video.paused;
  S.loadedClip = null;
  ensureClip(id, t).then((ok) => {
    if (!ok) return;
    video.currentTime = t;
    if (playing) video.play().catch(() => {});
  });
}

function ensureClip(id, needT = 0) {
  const ps = previewState(id);
  if (!ps.ok) {
    S.loadedClip = null;
    video.removeAttribute('src');
    video.load();
    $('#player-msg').textContent = ps.msg;
    $('#player-note').textContent = '';
    return Promise.resolve(false);
  }
  $('#player-msg').textContent = '';
  const covered = S.loadedClip === id && (S.loadedDone || (!ps.done && (video.duration || 0) >= Math.min(needT, ps.ready) - 0.5));
  if (covered) { updatePartialNote(needT); return Promise.resolve(true); }
  S.loadedClip = id;
  S.loadedDone = !!ps.done;
  updatePartialNote(needT);
  return new Promise((res) => {
    video.addEventListener('loadedmetadata', () => res(true), { once: true });
    video.addEventListener('error', () => res(false), { once: true });
    video.src = `/media/${id}${ps.done ? '' : `?upto=${Math.floor(ps.ready)}`}`;
  });
}

async function playRange(clip, start, end, autoplay = S.settings.autoplay) {
  const tok = ++loadToken;
  stopShuttle();
  if (!(await ensureClip(clip, start)) || tok !== loadToken) return;
  S.range = { clip, start: Math.max(0, start), end };
  video.currentTime = S.range.start;
  if (autoplay) video.play().catch(() => {});
  else video.pause();
}

function playSeg(seg, autoplay) {
  if (!seg) return;
  playRange(seg.clip, seg.start - S.settings.preRoll, seg.end + S.settings.postRoll, autoplay);
}

function togglePlay() {
  if (T.dir > 0) { pauseAll(); return; }
  if (T.dir < 0) { stopShuttle(); video.play().catch(() => {}); return; }
  if (video.paused) {
    if (S.range && !S.range.free && video.currentTime >= S.range.end - 0.05) video.currentTime = S.range.start;
    video.play().catch(() => {});
  } else video.pause();
}

/* ---------------- transport: fast forward / reverse ---------------- */

// dir: 1 = fast forward, -1 = fast reverse, 0 = normal. Chrome can't play backwards, so reverse steps the playhead.
const T = { dir: 0, speed: 1, timer: null, scrubbing: false };

function shuttle(dir) {
  if (!S.loadedClip) return;
  if (S.range) S.range.free = true;
  if (T.dir === dir) T.speed = Math.min(16, T.speed * 2);
  else { T.dir = dir; T.speed = 1; }
  clearInterval(T.timer);
  T.timer = null;
  if (dir > 0) {
    video.playbackRate = T.speed;
    video.play().catch(() => {});
  } else {
    video.pause();
    video.playbackRate = 1;
    let last = performance.now();
    T.timer = setInterval(() => {
      const now = performance.now(), t = video.currentTime - ((now - last) / 1000) * T.speed;
      last = now;
      if (t <= 0) { video.currentTime = 0; stopShuttle(); } else video.currentTime = t;
    }, 80);
  }
}

function stopShuttle() {
  clearInterval(T.timer);
  T.timer = null;
  T.dir = 0;
  T.speed = 1;
  video.playbackRate = 1;
}

function pauseAll() {
  stopShuttle();
  video.pause();
}

function stepFrame(d) {
  if (!S.loadedClip) return;
  pauseAll();
  if (S.range) S.range.free = true;
  const fps = clipInfo(S.loadedClip)?.fps || S.settings.audioFps;
  video.currentTime = Math.max(0, (video.currentTime || 0) + d / fps);
}

function updateTransport() {
  const el = $('#transport');
  el.classList.toggle('off', !S.loadedClip);
  const playing = !video.paused && !(T.dir < 0);
  const pb = $('#tp-play');
  if (pb.dataset.playing !== String(playing)) {
    pb.dataset.playing = String(playing);
    pb.innerHTML = `<span aria-hidden="true">${playing ? '❚❚' : '▶'}</span>`;
    pb.setAttribute('aria-label', playing ? 'Pause (Space or K)' : 'Play (Space)');
  }
  $('#tp-rev').classList.toggle('on', T.dir < 0);
  $('#tp-rev').setAttribute('aria-pressed', String(T.dir < 0));
  $('#tp-ff').classList.toggle('on', T.dir > 0);
  $('#tp-ff').setAttribute('aria-pressed', String(T.dir > 0));
  $('#tp-speed').textContent = T.dir && T.speed !== 1 ? `${T.dir < 0 ? '−' : ''}${T.speed}×` : T.dir < 0 ? '−1×' : '';
  const dur = clipInfo(S.loadedClip)?.duration || video.duration || 0;
  const t = video.currentTime || 0;
  $('#tp-time').textContent = S.loadedClip ? `${fmt(t)} / ${fmt(dur)}` : '–';
  $('#tp-tc').textContent = S.loadedClip ? sourceTC(S.loadedClip, t) : '';
  const sc = $('#tp-scrub');
  if (!T.scrubbing && isFinite(video.duration)) { sc.max = video.duration; sc.value = t; }
  const vt = fmt(t);
  if (sc.getAttribute('aria-valuetext') !== vt) sc.setAttribute('aria-valuetext', vt);
}

function tick() {
  if (S.range && !S.range.free && !video.paused && video.currentTime >= S.range.end) {
    video.pause();
    video.currentTime = S.range.end;
  }
  updateTransport();
  updateBadge();
  drawTimeline();
  drawPlayerWave();
  highlightWord();
  highlightStack();
  requestAnimationFrame(tick);
}

function updateBadge() {
  const b = $('#gaze-badge');
  const id = S.loadedClip;
  if (!id || !S.looking[id]) { b.classList.add('hidden'); return; }
  const v = lookAt(id, video.currentTime);
  const g = S.A.clips[id].gaze;
  const d = S.dist[id][Math.floor(video.currentTime * g.fps)];
  const key = `${v}|${isNaN(d) ? '' : Math.round(d)}`;
  if (b.dataset.key === key && !b.classList.contains('hidden')) return;
  b.dataset.key = key;
  b.classList.remove('hidden', 'look', 'away', 'noface');
  const off = isNaN(d) ? '' : `${d.toFixed(0)}° from the lens (counts as eye contact within ${S.settings.thresh}°)`;
  if (v === 1) { b.classList.add('look'); b.textContent = 'EYE CONTACT'; b.title = off; }
  else if (v === 0) { b.classList.add('away'); b.textContent = 'LOOKING AWAY'; b.title = off; }
  else { b.classList.add('noface'); b.textContent = 'NO FACE'; b.title = 'No face found in this frame, or the eyes are closed'; }
}

/* ---------------- timeline ---------------- */

function timelineWindow() {
  const id = S.loadedClip;
  if (!id) return null;
  const dur = clipInfo(id)?.duration || video.duration || 1;
  if (S.view === 'script' && S.range) {
    const pad = 1.5;
    return { id, dur, a: Math.max(0, S.range.start - pad), b: Math.min(dur, S.range.end + pad), overview: false };
  }
  const span = 16, t = video.currentTime || 0;
  let a = Math.max(0, t - span / 2);
  const b = Math.min(dur, a + span);
  a = Math.max(0, b - span);
  return { id, dur, a, b, overview: true };
}

function drawTimeline() {
  const dpr = window.devicePixelRatio || 1;
  const W = canvas.clientWidth, H = canvas.clientHeight;
  if (canvas.width !== W * dpr || canvas.height !== H * dpr) { canvas.width = W * dpr; canvas.height = H * dpr; }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  const win = timelineWindow();
  if (!win) return;
  const { id, a, b, dur } = win;
  const g = S.A?.clips[id]?.gaze, look = S.looking[id], dist = S.dist[id];
  let top = 0;

  if (win.overview) {
    const oh = 14;
    if (isAudio(id)) { ctx.fillStyle = '#1a1d22'; ctx.fillRect(0, 0, W, oh); drawWave(ctx, id, 0, dur, 0, 0, W, oh, '#5b9dff'); }
    else drawGazeStrip(ctx, id, 0, dur, 0, 0, W, oh);
    for (const seg of S.A.segments) {
      if (seg.clip !== id) continue;
      ctx.fillStyle = seg.partial ? 'rgba(255,255,255,0.18)' : 'rgba(91,157,255,0.7)';
      ctx.fillRect((seg.start / dur) * W, oh + 1, Math.max(1, ((seg.end - seg.start) / dur) * W), 3);
    }
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 1;
    ctx.strokeRect((a / dur) * W + 0.5, 0.5, ((b - a) / dur) * W, oh + 4);
    top = oh + 8;
  }

  const X = (t) => ((t - a) / (b - a)) * W;
  const stripH = isAudio(id) ? 0 : 16;
  if (stripH) drawGazeStrip(ctx, id, a, b, top, 0, W, stripH);
  drawWave(ctx, id, a, b, 0, top + stripH + 2, W, H - 22 - top - stripH - 4, isAudio(id) ? 'rgba(91,157,255,0.55)' : 'rgba(91,157,255,0.22)');

  // deviation curve: distance from camera direction (top = on camera)
  if (g && dist) {
    const cy0 = top + stripH + 3, ch = H - 22 - cy0 - 4, maxD = Math.max(30, S.settings.thresh * 3);
    ctx.strokeStyle = 'rgba(255,255,255,0.2)';
    ctx.setLineDash([3, 3]);
    const ty = cy0 + (S.settings.thresh / maxD) * ch;
    ctx.beginPath(); ctx.moveTo(0, ty); ctx.lineTo(W, ty); ctx.stroke();
    ctx.setLineDash([]);
    ctx.strokeStyle = 'rgba(200,210,230,0.8)';
    ctx.lineWidth = 1.25;
    ctx.beginPath();
    let pen = false;
    const i0 = Math.max(0, Math.floor(a * g.fps)), i1 = Math.min(dist.length - 1, Math.ceil(b * g.fps));
    for (let i = i0; i <= i1; i++) {
      const d = dist[i];
      if (isNaN(d)) { pen = false; continue; }
      const x = X(i / g.fps), y = cy0 + (Math.min(d, maxD) / maxD) * ch;
      if (pen) ctx.lineTo(x, y); else { ctx.moveTo(x, y); pen = true; }
    }
    ctx.stroke();
  }

  // words
  const words = S.A?.clips[id]?.words || [];
  const wy = H - 22;
  ctx.font = '11px -apple-system, sans-serif';
  ctx.textBaseline = 'middle';
  for (const w of words) {
    if (w.e < a || w.s > b) continue;
    const x0 = X(w.s), x1 = X(w.e);
    ctx.fillStyle = '#262b33';
    ctx.fillRect(x0, wy, Math.max(1, x1 - x0 - 1), 18);
    ctx.save();
    ctx.beginPath(); ctx.rect(x0, wy, x1 - x0 - 1, 18); ctx.clip();
    ctx.fillStyle = '#cfd4da';
    ctx.fillText(w.w, x0 + 2, wy + 9);
    ctx.restore();
  }

  // selected range
  if (S.range && S.range.clip === id) {
    ctx.fillStyle = 'rgba(91,157,255,0.10)';
    ctx.fillRect(X(S.range.start), top, X(S.range.end) - X(S.range.start), H - top);
    ctx.strokeStyle = 'rgba(91,157,255,0.8)';
    ctx.beginPath();
    ctx.moveTo(X(S.range.start) + 0.5, top); ctx.lineTo(X(S.range.start) + 0.5, H);
    ctx.moveTo(X(S.range.end) - 0.5, top); ctx.lineTo(X(S.range.end) - 0.5, H);
    ctx.stroke();
  }

  // playhead
  const px = X(video.currentTime || 0);
  ctx.fillStyle = '#fff';
  ctx.fillRect(px - 0.5, top, 1.5, H - top);
  if (win.overview) ctx.fillRect(((video.currentTime || 0) / dur) * W - 0.5, 0, 1.5, 18);

  canvas._win = win;
  canvas._top = top;
}

function drawGazeStrip(ctx, id, a, b, y, x0, W, h) {
  const look = S.looking[id], g = S.A?.clips[id]?.gaze;
  ctx.fillStyle = '#1a1d22';
  ctx.fillRect(x0, y, W, h);
  if (!look) return;
  const i0 = Math.max(0, Math.floor(a * g.fps)), i1 = Math.min(look.length, Math.ceil(b * g.fps));
  const sub = look.subarray(i0, i1);
  for (const r of runs(sub)) {
    const t0 = (i0 + r.a) / g.fps, t1 = (i0 + r.b) / g.fps;
    ctx.fillStyle = r.v === 1 ? '#3ddc84' : r.v === 0 ? '#ff5c5c' : '#6b717c';
    const xa = x0 + ((t0 - a) / (b - a)) * W, xb = x0 + ((t1 - a) / (b - a)) * W;
    ctx.fillRect(xa, y, Math.max(1, xb - xa), h);
    if (r.v === 0) { ctx.fillStyle = hatch(ctx); ctx.fillRect(xa, y, Math.max(1, xb - xa), h); }
  }
}

// Diagonal stripes on "looking away", so it reads without relying on red vs green.
function hatch(ctx) {
  if (!hatch.p) {
    const c = document.createElement('canvas');
    c.width = c.height = 6;
    const x = c.getContext('2d');
    x.strokeStyle = 'rgba(0,0,0,0.45)';
    x.lineWidth = 1.5;
    x.beginPath(); x.moveTo(0, 6); x.lineTo(6, 0); x.stroke();
    hatch.p = c;
  }
  return ctx.createPattern(hatch.p, 'repeat');
}

function drawWave(ctx, id, a, b, x0, y, W, h, color) {
  const wv = S.A?.clips[id]?.wave;
  if (!wv || !wv.peaks.length || b <= a) return;
  const mid = y + h / 2;
  ctx.fillStyle = color;
  for (let px = 0; px < W; px++) {
    const t0 = a + (px / W) * (b - a), t1 = a + ((px + 1) / W) * (b - a);
    const i0 = Math.max(0, Math.floor(t0 * wv.rate)), i1 = Math.min(wv.peaks.length, Math.max(i0 + 1, Math.ceil(t1 * wv.rate)));
    let m = 0;
    for (let i = i0; i < i1; i++) if (wv.peaks[i] > m) m = wv.peaks[i];
    const amp = Math.sqrt(m / 255) * (h / 2);
    if (amp > 0.3) ctx.fillRect(x0 + px, mid - amp, 1, amp * 2);
  }
}

function drawPlayerWave() {
  const cv = $('#wave');
  const id = S.loadedClip;
  const show = id && isAudio(id);
  cv.classList.toggle('hidden', !show);
  if (!show) return;
  const dpr = window.devicePixelRatio || 1;
  const W = cv.clientWidth, H = cv.clientHeight;
  if (cv.width !== W * dpr || cv.height !== H * dpr) { cv.width = W * dpr; cv.height = H * dpr; }
  const ctx = cv.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  const win = timelineWindow();
  if (!win) return;
  const t = video.currentTime || 0;
  const pad = 30, wh = H * 0.5, wy = H * 0.12;
  const X = (s) => pad + ((s - win.a) / (win.b - win.a)) * (W - 2 * pad);
  drawWave(ctx, id, win.a, win.b, pad, wy, W - 2 * pad, wh, '#3a4f73');
  ctx.save();
  ctx.beginPath(); ctx.rect(pad, wy, Math.max(0, X(t) - pad), wh); ctx.clip();
  drawWave(ctx, id, win.a, win.b, pad, wy, W - 2 * pad, wh, '#5b9dff');
  ctx.restore();
  if (S.range && S.range.clip === id) {
    ctx.fillStyle = 'rgba(91,157,255,0.08)';
    ctx.fillRect(X(S.range.start), wy, X(S.range.end) - X(S.range.start), wh);
  }
  ctx.fillStyle = '#fff';
  ctx.fillRect(X(t) - 0.5, wy - 6, 1.5, wh + 12);
  const words = S.A?.clips[id]?.words || [];
  const cur = words.find((w) => w.s <= t + 0.05 && t < w.e + 0.15);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = '600 28px -apple-system, sans-serif';
  ctx.fillStyle = '#e6e8eb';
  if (cur) ctx.fillText(cur.w, W / 2, wy + wh + (H - wy - wh) / 2);
  ctx.font = '12px -apple-system, sans-serif';
  ctx.fillStyle = '#8b929c';
  ctx.fillText(`${clipName(id)}  ·  ${fmt(t)}`, W / 2, 16);
  ctx.textAlign = 'left';
}

canvas.addEventListener('click', (e) => {
  const win = canvas._win;
  if (!win) return;
  const r = canvas.getBoundingClientRect();
  const x = e.clientX - r.left, y = e.clientY - r.top;
  let t;
  if (win.overview && y < canvas._top) t = (x / r.width) * win.dur;
  else t = win.a + (x / r.width) * (win.b - win.a);
  if (S.range && (t < S.range.start || t > S.range.end)) S.range = null;
  video.currentTime = Math.max(0, t);
});

/* ---------------- rendering ---------------- */

function render() {
  document.querySelectorAll('.tabs button').forEach((b) => {
    b.classList.toggle('active', b.dataset.view === S.view);
    b.setAttribute('aria-selected', b.dataset.view === S.view);
  });
  renderHeader();
  renderLeft();
  renderRight();
  renderDiff();
  renderKeys();
}

const isBusy = (c) => c.media.status !== 'done' || c.asr.status !== 'done' || ['queued', 'running'].includes(c.regaze?.status);
const isFailed = (c) => c.media.status === 'error' || c.asr.status === 'error';

function renderHeader() {
  const st = S.state;
  const name = st?.name || (st?.folder || '').split('/').filter(Boolean).pop() || '';
  $('#folder').textContent = name;
  $('#folder').title = st?.cloud ? name : st?.folder || '';
  $('#btn-aspera').classList.toggle('hidden', !!st?.cloud);
  $('#btn-account').classList.toggle('hidden', !st?.cloud);
  if (st?.cloud) $('#btn-account').textContent = st.user || 'Account';
  $('#btn-export').disabled = !S.A?.segments?.length;
  const dl = (st?.aspera_jobs || []).flatMap((j) => j.files).filter((f) => f.status === 'running' || f.status === 'queued');
  const dlText = dl.length ? `Aspera: downloading ${dl.length} file${dl.length > 1 ? 's' : ''}${dl[0].status === 'running' ? ` (${dl[0].name} ${pct(dl[0].progress)})` : ''} · ` : '';
  const ups = Object.values(S.uploading).filter((u) => !u.done);
  const upText = ups.length ? `Uploading ${ups.length} file${ups.length > 1 ? 's' : ''} ${pct(ups.reduce((a, u) => a + u.sent, 0) / (ups.reduce((a, u) => a + u.size, 0) || 1))} · ` : '';
  const pill = $('#progress');
  if (!st?.folder) { pill.innerHTML = esc(dlText + upText); pill.className = 'progress'; return; }
  const clips = st.clips || [];
  const errs = clips.filter(isFailed);
  const busy = clips.filter((c) => isBusy(c) && !errs.includes(c));
  let text, cls = 'progress';
  if (!clips.length) text = st.cloud ? 'No clips yet: add some in New review' : 'No video or audio files found here';
  else if (!busy.length) { text = `✓ ${clips.length} clip${clips.length > 1 ? 's' : ''} ready`; cls += ' ready'; }
  else {
    const tr = clips.find((c) => c.asr.status === 'running'), md = clips.find((c) => c.media.status === 'running');
    text = `Processing ${clips.length - busy.length} of ${clips.length}`
      + (tr ? ` · transcript ${pct(tr.asr.progress)}` : md ? ` · preview & eye tracking ${pct(md.media.progress)}` : '');
    cls += ' busy';
  }
  const weak = [...new Set(clips.map((c) => c.model).filter((m) => m && m !== st.whisper_model))];
  let html = `<button class="pill" onclick="openStatus()" title="Show progress for each clip">${esc(dlText + upText + text)}</button>`;
  if (weak.length) html += `<button class="pill warn-model" onclick="openStatus()">⚠ draft transcripts</button>`;
  if (errs.length) html += `<button class="pill err" onclick="openStatus()">${errs.length} failed: see why</button>`;
  pill.className = cls;
  if (pill.innerHTML !== html) pill.innerHTML = html;
  const ann = errs.length ? `${errs.length} clip${errs.length > 1 ? 's' : ''} failed` : !busy.length && clips.length ? 'All clips ready' : '';
  if (ann !== S.lastAnnounce) { S.lastAnnounce = ann; $('#announce').textContent = ann; }
}

function stageLabel(s, running) {
  if (s.status === 'done') return '<span class="stat done">✓ done</span>';
  if (s.status === 'error') return '<span class="stat error">✕ failed</span>';
  if (s.status === 'running') return `<span class="stat">${running} <span class="pb"><i style="width:${Math.round((s.progress || 0) * 100)}%"></i></span> ${pct(s.progress)}</span>`;
  return '<span class="stat">waiting</span>';
}

function friendlyError(msg) {
  const m = String(msg || '');
  if (/no audio or video stream|Invalid data|moov atom/i.test(m)) return "Couldn't read this file. It may be damaged, still copying, or in a format ffmpeg can't open.";
  if (/huggingface|unreachable|ConnectionError/i.test(m)) return "Couldn't download the speech-to-text model. Check the internet connection, then restart amilooking.";
  if (/ffmpeg/i.test(m)) return 'Converting this file failed. It may be damaged or use an unusual codec.';
  return 'Processing failed.';
}

function openStatus() {
  const st = S.state, clips = st?.clips || [];
  const weak = [...new Set(clips.map((c) => c.model).filter((m) => m && m !== st.whisper_model))];
  modal(`<h3 id="modal-title">Processing</h3>
    <div class="hint">Each clip gets a playable preview with eye tracking, then a transcript. You can start reviewing as soon as a clip's transcript is done;
      scores may still shift a little until everything has finished.</div>
    ${weak.length ? `<div class="notice">Some transcripts are drafts made with the smaller <b>${esc(weak.join(', '))}</b> model, because <b>${esc(st.whisper_model)}</b> wasn't available.
      They're redone automatically once it is.${st.cloud ? '' : ` To download it, run <code>.venv/bin/python -c "from faster_whisper import WhisperModel; WhisperModel('${esc(st.whisper_model)}')"</code> and restart.`}</div>` : ''}
    <table class="status-table"><tr><th>Clip</th><th>Preview & eye tracking</th><th>Transcript</th></tr>
    ${clips.map((c) => `<tr><td class="nm" title="${esc(c.name)}">${esc(clipName(c.id))}</td>
      <td>${stageLabel(c.regaze?.status === 'running' ? { ...c.regaze, status: 'running' } : c.media, c.regaze?.status === 'running' ? 're-checking' : '')}</td>
      <td>${S.state.started === false ? '<span class="stat">starts when you open the review</span>' : stageLabel(c.asr, '')}</td></tr>
      ${isFailed(c) ? `<tr class="errrow"><td colspan="3"><b>${esc(friendlyError(c.media.error || c.asr.error))}</b>
        <details><summary>Technical details</summary><pre class="code">${esc(c.media.error || c.asr.error || '')}</pre></details></td></tr>` : ''}`).join('')}
    </table>
    <div class="foot"><span class="grow"></span><button class="primary" onclick="closeModal()">Close</button></div>`);
}

function renderLeft() {
  const head = $('#left-head'), el = $('#left');
  if (!S.state?.folder) {
    head.innerHTML = '<span>Start</span>';
    el.innerHTML = `<div class="empty-note">Bring in your video and script to begin.<br><button onclick="openSetup(true)">New review…</button></div>`;
    return;
  }
  if (inSetup()) {
    head.innerHTML = '<span>Setup</span>';
    el.innerHTML = `<div class="empty-note">Add your script and open the review to start transcription.<br><button onclick="openSetup(false)">Continue setup…</button></div>`;
    return;
  }
  if (S.view === 'script') renderLines(head, el);
  else renderClips(head, el);
}

const transcribing = () => (S.state?.clips || []).some((c) => c.asr.status !== 'done' && c.asr.status !== 'error');

function renderLines(head, el) {
  const ls = spokenLines();
  const nPicked = ls.filter((l) => pickedId(l.idx) && S.segById[pickedId(l.idx)]).length;
  head.innerHTML = `<span class="grow">Script${ls.length ? ` <span class="sub">· ${nPicked} of ${ls.length} picked</span>` : ''}</span>
    ${ls.length && nPicked < ls.length ? '<button class="small" onclick="nextUnpicked()" title="Jump to the next line without a pick (N)">Next unpicked <kbd>N</kbd></button>' : ''}
    <button class="small" onclick="editScript()">Edit script</button>
    ${ls.length ? `<div class="pick-progress" aria-hidden="true"><i style="width:${(nPicked / ls.length) * 100}%"></i></div>` : ''}`;
  const lines = S.A?.lines || [];
  if (!lines.length) {
    el.innerHTML = `<div class="empty-note">Add your script so each take can be matched to the line it covers.<br><button onclick="editScript()">Add script</button></div>`;
    return;
  }
  const waiting = transcribing();
  let n = 0;
  el.innerHTML = lines.map((l) => {
    if (l.header) return `<div class="line-header">${esc(l.text)}</div>`;
    if (!l.n) return `<div class="line-header" style="text-transform:none;font-weight:400">${esc(l.text)}</div>`;
    n++;
    const segs = lineSegs(l.idx);
    const pid = pickedId(l.idx);
    const picked = pid && S.segById[pid];
    const best = segs.find((s) => !S.rejects.has(s.id));
    let chip = '', mark = '<span class="mk todo" title="Not picked yet">○</span>';
    if (picked) { chip = `<span class="chip picked" title="Your pick scores ${picked.score}">★ ${picked.score}</span>`; mark = '<span class="mk done" title="Picked">★</span>'; }
    else if (best) chip = `<span class="chip ${scoreClass(best.score)}" title="Best take scores ${best.score} of 100">${best.score}</span>`;
    if (!segs.length) mark = '<span class="mk none" title="No takes">–</span>';
    const count = segs.length ? `${segs.length} take${segs.length === 1 ? '' : 's'}` : waiting ? '<span class="waiting">waiting…</span>' : 'no takes found';
    return `<div class="line ${l.idx === S.line ? 'sel' : ''} ${segs.length ? '' : 'none'} ${picked ? 'is-picked' : ''}" data-line="${l.idx}"
      role="option" aria-selected="${l.idx === S.line}" tabindex="${l.idx === S.line ? 0 : -1}">
      <div class="ln">${mark}${n}</div><div class="lt">${esc(l.text)}</div>
      <div class="lm">${chip}<span>${count}</span></div></div>`;
  }).join('');
  el.setAttribute('role', 'listbox');
  el.setAttribute('aria-label', 'Script lines');
  el.querySelectorAll('.line').forEach((d) => d.addEventListener('click', () => selectLine(+d.dataset.line)));
  el.querySelector('.line.sel')?.scrollIntoView({ block: 'nearest' });
}

function nextUnpicked() {
  const ls = spokenLines();
  const i = ls.findIndex((l) => l.idx === S.line);
  const order = [...ls.slice(i + 1), ...ls.slice(0, i + 1)];
  const next = order.find((l) => !pickedId(l.idx) && lineSegs(l.idx).length);
  if (next) selectLine(next.idx);
  else toast(ls.every((l) => pickedId(l.idx) || !lineSegs(l.idx).length) ? 'Every line with takes has a pick. Ready to export.' : 'No other unpicked lines');
}

function statHtml(label, s) {
  if (s.status === 'done') return `<span class="stat done">✓ ${label}</span>`;
  if (s.status === 'error') return `<span class="stat error" title="${esc(s.error || '')}">✕ ${label}</span>`;
  return `<span class="stat">${label} <span class="pb"><i style="width:${Math.round((s.progress || 0) * 100)}%"></i></span></span>`;
}

function renderClips(head, el) {
  head.innerHTML = `<span class="grow">Clips <span class="sub" title="Browse each file on its own, and find stretches of eye contact even without a script">· ${S.state.clips.length} files</span></span>`;
  el.innerHTML = S.state.clips.map((c) => {
    const eye = S.looking[c.id] && c.duration ? eyeFraction(c.id, 0, c.duration) : null;
    const takes = (S.A?.segments || []).filter((s) => s.clip === c.id && !s.partial).length;
    return `<div class="clip ${c.id === S.clip ? 'sel' : ''}" data-clip="${c.id}">
      <div class="cn" title="${esc(c.name)}">${esc(clipName(c.id))}${c.proxy ? ' <span class="tag proxy">proxy</span>' : ''}</div>
      <div class="cm"><span>${fmt(c.duration)}</span>${c.has_video === false ? '<span>audio</span>' : ''}${c.remote ? '<span title="Downloaded from Aspera">Aspera</span>' : ''}${eye != null ? `<span>eye ${pct(eye)}</span>` : ''}${takes ? `<span>${takes} takes</span>` : ''}</div>
      <div class="cm">${statHtml('preview', c.media)}${statHtml('transcript', c.asr)}</div></div>`;
  }).join('') || '<div class="empty-note">No clips</div>';
  el.querySelectorAll('.clip').forEach((d) => d.addEventListener('click', () => selectClip(d.dataset.clip)));
}

function renderRight() {
  const head = $('#right-head'), el = $('#right');
  if (!S.state?.folder) { head.innerHTML = ''; el.innerHTML = ''; return; }
  if (S.view === 'script') renderTakes(head, el);
  else renderClipSide(head, el);
}

function renderTakes(head, el) {
  const l = lineByIdx(S.line);
  const all = S.byLine[S.line] || [];
  const nPartial = all.filter((s) => s.partial).length;
  head.innerHTML = `<span class="grow">Takes${l ? ` · line ${spokenLines().findIndex((x) => x.idx === l.idx) + 1}` : ''}
      <span class="sub" title="Ranked by score when you open the line. Hover a score to see how it's made.">best first</span></span>
    ${nPartial ? `<label title="Takes that cover less than ${pct(S.settings.partialBelow)} of the line, such as false starts"><input type="checkbox" id="show-partial" ${S.settings.showPartial ? 'checked' : ''}> show ${nPartial} partial</label>` : ''}`;
  $('#show-partial')?.addEventListener('change', (e) => { S.settings.showPartial = e.target.checked; saveState(['settings']); render(); });
  if (!l) { el.innerHTML = ''; return; }
  const segs = lineSegs(S.line);
  if (!segs.length) {
    el.innerHTML = `<div class="empty-note">${transcribing() ? 'No takes found yet. Clips are still being transcribed, so takes will appear here as each one finishes.'
      : 'No takes of this line were found. If it was said differently, edit the script to match, or look for it in the Clips view.'}</div>`;
    return;
  }
  const pid = pickedId(S.line);
  const provisional = (S.state.clips || []).some(isBusy);
  const bar = (label, v, color, tip) => `<div class="bar" title="${esc(tip)}"><label>${label}</label><div class="track"><i style="width:${(v ?? 0) * 100}%;background:${color}"></i></div><span>${v == null ? '…' : pct(v)}</span></div>`;
  el.innerHTML = (provisional ? '<div class="notice small">Scores are provisional: some clips are still being analysed.</div>' : '') + segs.map((s, i) => {
    const missing = s.items.filter((x) => x.k === 'miss').length;
    const meta = [`${(s.end - s.start).toFixed(1)}s`];
    if (s.fillers) meta.push(`<span class="warn">${s.fillers} filler${s.fillers > 1 ? 's' : ''}</span>`);
    if (missing) meta.push(`<span class="warn">${missing} word${missing > 1 ? 's' : ''} missing</span>`);
    if (s.subs + s.ins) meta.push(`<span class="warn">${s.subs + s.ins} changed</span>`);
    if (s.partial) meta.push('<span class="warn">partial</span>');
    const rejected = S.rejects.has(s.id);
    const eyeColor = s.eye == null ? 'var(--noface)' : s.eye >= 0.75 ? 'var(--look)' : s.eye >= 0.5 ? 'var(--warn)' : 'var(--away)';
    const p = s.parts || {};
    return `<div class="take ${s.id === S.seg ? 'sel' : ''} ${s.id === pid ? 'picked' : ''} ${rejected ? 'rejected' : ''}" data-seg="${s.id}"
      role="option" aria-selected="${s.id === S.seg}" tabindex="-1">
      <div class="take-top"><span class="tnum">${i < 9 ? `<kbd title="Press ${i + 1}">${i + 1}</kbd> ` : ''}${s.partial ? 'Partial take' : `Take ${s.attempt}`}
          <span class="rank" title="Ranking by score">#${s.rank}</span>${rejected ? '<span class="tag rej">Rejected</span>' : ''}${s.id === pid ? '<span class="tag pk">Picked</span>' : ''}</span>
        <span class="tclip" title="${esc(clipName(s.clip))} at ${sourceTC(s.clip, s.start)}">${esc(clipName(s.clip).split('/').pop())} · ${sourceTC(s.clip, s.start)}</span>
        <span class="score ${scoreClass(s.score)}" title="${esc(scoreTip(s))}">${s.score}</span></div>
      <div class="bars">
        ${isAudio(s.clip) ? '' : bar('Eye', s.eye, eyeColor, p.eyePending ? 'Eye contact is still being analysed' : 'Share of the take spent looking into the lens')}
        ${bar('Script', s.coverage * s.accuracy, 'var(--accent)', 'How closely the words match the script')}
        ${bar('Fluency', p.fluency, '#9b8cff', 'Fewer fillers ("um", "so") and extra words is better')}
        ${bar('Later', p.recency, '#6b717c', 'Later attempts are usually better; this gives them a small bonus')}
      </div>
      <canvas data-mini="${s.id}" role="img" aria-label="Eye contact over this take"></canvas>
      <div class="meta">${meta.join('<span>·</span>')}</div>
      <div class="actions"><button class="${s.id === pid ? 'on' : ''}" data-act="pick" aria-pressed="${s.id === pid}"
          title="${S.settings.advance ? 'Use this take in the export, then go to the next line (Shift+Enter to stay)' : 'Use this take in the export'}">${s.id === pid ? '✓ Picked' : 'Pick'} <kbd>↵</kbd></button>
        <button data-act="reject" aria-pressed="${rejected}" title="Skip this take: it moves down the ranking and is never auto-filled">${rejected ? 'Unreject' : 'Reject'} <kbd>X</kbd></button></div></div>`;
  }).join('');
  el.setAttribute('role', 'listbox');
  el.setAttribute('aria-label', 'Takes of this line');
  el.querySelectorAll('.take').forEach((d) => {
    d.addEventListener('click', (e) => {
      const act = e.target.closest('button')?.dataset.act;
      const seg = S.segById[d.dataset.seg];
      if (act === 'pick') return togglePick(seg);
      if (act === 'reject') return toggleReject(seg);
      selectSeg(seg.id, true);
    });
  });
  el.querySelectorAll('canvas[data-mini]').forEach((cv) => {
    const s = S.segById[cv.dataset.mini];
    const dpr = window.devicePixelRatio || 1;
    cv.width = cv.clientWidth * dpr; cv.height = cv.clientHeight * dpr;
    const ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (isAudio(s.clip)) {
      cv.style.height = '22px';
      cv.height = 22 * dpr;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      drawWave(ctx, s.clip, s.start, s.end, 0, 0, cv.clientWidth, 22, '#5b9dff');
    } else drawGazeStrip(ctx, s.clip, s.start, s.end, 0, 0, cv.clientWidth, cv.clientHeight);
  });
  el.querySelector('.take.sel')?.scrollIntoView({ block: 'nearest' });
}

function renderClipSide(head, el) {
  const c = clipInfo(S.clip);
  head.innerHTML = `<span class="grow">${c ? esc(clipName(c.id)) : 'Clip'}</span>`;
  if (!c) { el.innerHTML = ''; return; }
  const shown = S.state.cloud ? c.name : c.path;
  const source = `<div class="section"><h4>Source</h4><div class="src-path" title="${esc(shown)}">${esc(shown)}</div>
    ${c.remote ? `<div class="src-path">Aspera: ${esc(c.remote.remote)}</div>` : ''}
    ${c.timecode || c.tc_seconds != null ? `<div class="src-path">Start TC ${esc(c.timecode || tcString(c.tc_seconds, S.settings.audioFps))}</div>` : ''}</div>`;
  if (isAudio(c.id)) {
    const segs = (S.A?.segments || []).filter((s) => s.clip === c.id && !s.partial).sort((x, y) => x.start - y.start);
    el.innerHTML = source + `<div class="section"><h4>Audio file · ${segs.length} matched reads</h4>
      <div style="color:var(--dim);font-size:12px">No gaze tracking for audio. Click a read to play it.</div></div>` +
      segs.map((s) => `<div class="chunk" data-seg="${s.id}"><span class="ct" style="color:var(--accent)">${fmt(s.start)} – ${fmt(s.end)}</span>
        <span class="cd">L${spokenLines().findIndex((l) => l.idx === s.line) + 1} · ${s.score}</span><span class="cx">${esc(lineByIdx(s.line).text)}</span></div>`).join('');
    el.querySelectorAll('.chunk').forEach((d) => d.addEventListener('click', () => playSeg(S.segById[d.dataset.seg], true)));
    return;
  }
  const center = S.looking[c.id] ? centerFor(c.id) : null;
  const manual = !!manualCenter(c.id);
  const chunks = clipChunks(c.id);
  const words = S.A?.clips[c.id]?.words || [];
  const total = chunks.reduce((a, r) => a + r.end - r.start, 0);
  el.innerHTML = source + `
    <div class="section"><h4>Where the lens is</h4>
      ${center ? `<div>${manual ? 'Set by you from a frame' : 'Found automatically'}</div>
      <div class="hint">If eye contact looks wrong, pause on a frame where you're looking straight into the lens and use this frame.</div>
      <div class="row"><button class="small" onclick="calibrate(false)">This frame is me looking at the lens <kbd>C</kbd></button>
        <button class="small" onclick="calibrate(true)">…use it for every clip <kbd>⇧C</kbd></button>
        ${manual ? '<button class="small" onclick="resetCalib()">Go back to automatic</button>' : ''}</div>`
      : '<div class="hint">Waiting for eye tracking…</div>'}
    </div>
    <div class="section"><h4>Eye-contact stretches of ${S.settings.minChunk}s or more · ${chunks.length} · ${fmt(total)} total</h4>
      <div class="row"><button class="small" onclick="exportChunks()" ${chunks.length ? '' : 'disabled'}
        title="A Premiere XML sequence of just these stretches from this clip (not your script picks)">Export these stretches as a sequence</button></div></div>
    ${chunks.map((r, i) => {
      const text = words.filter((w) => w.s >= r.start && w.e <= r.end).map((w) => w.w).join(' ');
      return `<div class="chunk ${S.chunk === i ? 'sel' : ''}" data-chunk="${i}"><span class="ct">${fmt(r.start)} – ${fmt(r.end)}</span>
        <span class="cd">${(r.end - r.start).toFixed(1)}s</span><span class="cx">${esc(text) || '<i>no speech</i>'}</span></div>`;
    }).join('')}`;
  el.querySelectorAll('.chunk').forEach((d) => d.addEventListener('click', () => selectChunk(+d.dataset.chunk)));
  el.querySelector('.chunk.sel')?.scrollIntoView({ block: 'nearest' });
}

function clipChunks(id) {
  const c = clipInfo(id);
  if (!c || !S.looking[id]) return [];
  return lookRuns(id, 0, c.duration, 1).filter((r) => r.end - r.start >= S.settings.minChunk);
}

/* ---------------- stacked takes: every take of the line, one row each ---------------- */

const GAZE_COLORS = { 1: 'rgba(61,220,132,0.55)', 0: 'rgba(255,92,92,0.55)', '-1': 'rgba(107,113,124,0.6)' };

// CSS gradient of eye contact over [s, e], so a cell shows where within the word the look changes.
function gazeGradient(id, s, e) {
  const l = S.looking[id], g = S.A?.clips[id]?.gaze;
  if (!l || e <= s) return 'transparent';
  const a = Math.max(0, Math.floor(s * g.fps)), b = Math.min(l.length, Math.max(a + 1, Math.ceil(e * g.fps)));
  if (a >= l.length) return 'transparent';
  const sub = Array.from(l.subarray(a, b), (x) => (x === 1 ? 1 : x === 0 ? 0 : -1));
  const stops = runs(sub).flatMap((r) => {
    const c = GAZE_COLORS[r.v];
    return [`${c} ${(r.a / sub.length) * 100}%`, `${c} ${(r.b / sub.length) * 100}%`];
  });
  return `linear-gradient(90deg, ${stops.join(', ')})`;
}

function renderStack() {
  const el = $('#stack');
  const segs = S.view === 'script' && S.line != null ? lineSegs(S.line) : [];
  el.classList.toggle('hidden', !segs.length);
  if (!segs.length) { el.innerHTML = ''; return; }
  const align = S.settings.stackAlign || 'words';
  const pid = pickedId(S.line);
  const label = (s, i) => `<div class="sl" data-seg="${s.id}" title="${esc(clipName(s.clip))} @ ${fmt(s.start)}">
      <span class="sr">${i + 1}</span><span class="st">${s.id === pid ? '★ ' : ''}${s.partial ? 'Partial' : `Take ${s.attempt}`}</span>
      <span class="se">${isAudio(s.clip) ? '' : pct(s.eye)}</span></div>`;
  let body;
  if (align === 'words') {
    const tokens = lineByIdx(S.line).tokens || [];
    const cols = tokens.map((t) => `minmax(0, ${Math.max(3, t.length + 1)}fr)`).join(' ');
    const header = `<div class="srow head"><div class="sl"></div><div class="cells" style="grid-template-columns:${cols}">${
      tokens.map((t) => `<div class="cell">${esc(t)}</div>`).join('')}</div></div>`;
    body = header + segs.map((s, i) => {
      const cells = tokens.map((tok, j) => {
        const c = s.cols?.[j];
        if (!c) return `<div class="cell miss" title="not said: ${esc(tok)}">${esc(tok)}</div>`;
        const mark = c.pre ? `<i class="extra" title="${c.pre.length} extra word${c.pre.length > 1 ? 's' : ''} before this one: ${esc(c.pre.join(' '))}">+${c.pre.length}</i>` : '';
        const bg = isAudio(s.clip) ? 'rgba(91,157,255,0.25)' : gazeGradient(s.clip, c.s, c.e);
        return `<div class="cell ${c.k}" data-seg="${s.id}" data-s="${c.s}" data-e="${c.e}" style="background:${bg}"
          title="${esc(c.k === 'sub' ? `said “${c.w}”, script “${tok}”` : c.w)} · ${fmt(c.s)}">${mark}${esc(c.w)}</div>`;
      });
      return `<div class="srow ${s.id === S.seg ? 'sel' : ''} ${S.rejects.has(s.id) ? 'rejected' : ''}">${label(s, i)}
        <div class="cells" style="grid-template-columns:${cols}">${cells.join('')}</div></div>`;
    }).join('');
  } else {
    const span = Math.max(...segs.map((s) => s.end - s.start)) + 0.4;
    body = segs.map((s, i) => `<div class="srow ${s.id === S.seg ? 'sel' : ''} ${S.rejects.has(s.id) ? 'rejected' : ''}">${label(s, i)}
      <div class="tl"><canvas data-stack="${s.id}" data-span="${span}"></canvas></div></div>`).join('');
  }
  el.innerHTML = `<div class="stack-head"><span class="grow">All takes of this line · ${segs.length}</span>
      <span class="lg"><i style="background:${GAZE_COLORS[1]}"></i>eye contact <i class="away-swatch"></i>looking away <i style="background:${GAZE_COLORS[-1]}"></i>no face</span>
      <span class="seg" role="group" aria-label="Line up takes by"><button class="${align === 'words' ? 'on' : ''}" aria-pressed="${align === 'words'}" data-align="words" title="Each script word in its own column, to compare delivery word by word">By word</button><button class="${align === 'time' ? 'on' : ''}" aria-pressed="${align === 'time'}" data-align="time" title="Each take on a time scale, to compare pace">By time</button></span></div>
    <div class="stack-body">${body}</div>`;
  el.querySelectorAll('[data-align]').forEach((b) => b.addEventListener('click', () => { S.settings.stackAlign = b.dataset.align; saveState(['settings']); renderStack(); }));
  el.querySelectorAll('.sl[data-seg]').forEach((d) => d.addEventListener('click', () => selectSeg(d.dataset.seg)));
  el.querySelectorAll('.cell[data-seg]').forEach((d) => d.addEventListener('click', () => playFromWord(d.dataset.seg, +d.dataset.s)));
  el.querySelectorAll('canvas[data-stack]').forEach((cv) => {
    const s = S.segById[cv.dataset.stack], span = +cv.dataset.span;
    drawStackTime(cv, s, span);
    cv.addEventListener('click', (e) => {
      const r = cv.getBoundingClientRect();
      playFromWord(s.id, s.start - 0.2 + ((e.clientX - r.left) / r.width) * span);
    });
  });
}

function drawStackTime(cv, s, span) {
  const dpr = window.devicePixelRatio || 1, W = cv.clientWidth, H = cv.clientHeight;
  cv.width = W * dpr; cv.height = H * dpr;
  const ctx = cv.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const a = s.start - 0.2, b = a + span, X = (t) => ((t - a) / span) * W;
  if (isAudio(s.clip)) { ctx.fillStyle = '#1a1d22'; ctx.fillRect(0, 0, W, H); drawWave(ctx, s.clip, a, b, 0, 0, W, H, 'rgba(91,157,255,0.6)'); }
  else drawGazeStrip(ctx, s.clip, a, b, 0, 0, W, H);
  ctx.fillStyle = 'rgba(0,0,0,0.45)';
  ctx.fillRect(0, 0, X(s.start), H);
  ctx.fillRect(X(s.end), 0, W - X(s.end), H);
  ctx.font = '11px -apple-system, sans-serif';
  ctx.textBaseline = 'middle';
  for (const it of s.items) {
    if (it.k === 'miss' || it.s == null) continue;
    ctx.fillStyle = it.k === 'sub' || it.k === 'ins' ? '#ffd27a' : it.k === 'fill' ? '#c9ccd2' : '#0d0f12';
    ctx.fillText(it.w, X(it.s) + 2, H / 2, Math.max(4, X(it.e) - X(it.s) - 2));
  }
  if (S.range?.clip === s.clip && s.id === S.seg) {
    ctx.fillStyle = '#fff';
    ctx.fillRect(X(video.currentTime) - 0.5, 0, 1.5, H);
  }
}

function playFromWord(segId, t) {
  const seg = S.segById[segId];
  if (!seg) return;
  if (S.seg !== segId) { S.seg = segId; renderRight(); renderDiff(); }
  playRange(seg.clip, Math.max(seg.start - S.settings.preRoll, t - 0.1), seg.end + S.settings.postRoll, true);
}

let lastStackCur = null;
function highlightStack() {
  const el = $('#stack');
  if (el.classList.contains('hidden')) return;
  const t = video.currentTime;
  let cur = null;
  for (const c of el.querySelectorAll(`.cell[data-seg="${CSS.escape(S.seg || '')}"]`)) if (+c.dataset.s <= t && t < +c.dataset.e) { cur = c; break; }
  if (cur !== lastStackCur) { lastStackCur?.classList.remove('cur'); cur?.classList.add('cur'); lastStackCur = cur; }
  const cv = S.seg && el.querySelector(`canvas[data-stack="${CSS.escape(S.seg)}"]`);
  if (cv && !video.paused) drawStackTime(cv, S.segById[S.seg], +cv.dataset.span);
}

function renderDiff() {
  renderStack();
  const el = $('#diff');
  if (S.view === 'script') {
    const seg = S.segById[S.seg];
    if (!seg) { el.innerHTML = S.A?.lines?.length ? '' : ''; return; }
    el.innerHTML = `<div class="legend"><span>What was said, compared with the script:</span><span class="sub">changed word</span><span class="ins">extra word</span><span class="fill">filler (um)</span><span class="miss">missing</span></div>` +
      seg.items.map((it) => {
        if (it.k === 'miss') return `<span class="miss">${esc(it.w)}</span>`;
        const title = it.k === 'sub' ? ` title="script: ${esc(it.x)}"` : '';
        return `<span class="w ${it.k}" data-s="${it.s}" data-e="${it.e}"${title}>${esc(it.w)}</span>`;
      }).join(' ');
  } else {
    const words = S.A?.clips[S.clip]?.words;
    if (!words) { el.innerHTML = `<span style="color:var(--dim)">Transcript not ready yet.</span>`; return; }
    el.innerHTML = (isAudio(S.clip) ? '' : `<div class="legend"><span>Underline: solid green = eye contact, dashed red = looking away</span></div>`) +
      words.map((w) => {
        const v = lookAt(S.clip, (w.s + w.e) / 2);
        return `<span class="w ${v === 1 ? 'g1' : v === 0 ? 'g0' : ''}" data-s="${w.s}" data-e="${w.e}">${esc(w.w)}</span>`;
      }).join(' ');
  }
  el.querySelectorAll('.w').forEach((w) => w.addEventListener('click', () => {
    const t = +w.dataset.s;
    if (S.range && (t < S.range.start || t > S.range.end)) S.range = null;
    video.currentTime = t;
    if (video.paused) video.play().catch(() => {});
  }));
}

let lastCur = null;
function highlightWord() {
  const t = video.currentTime;
  let cur = null;
  for (const w of $('#diff').querySelectorAll('.w')) if (+w.dataset.s <= t && t < +w.dataset.e) { cur = w; break; }
  if (cur === lastCur) return;
  lastCur?.classList.remove('cur');
  cur?.classList.add('cur');
  if (cur && S.view === 'clips' && !video.paused) cur.scrollIntoView({ block: 'nearest' });
  lastCur = cur;
}

// [keys, what it does, shown in the footer]
const SHORTCUTS = {
  script: [['↑ ↓', 'Previous / next line', 1], ['← →', 'Previous / next take', 1], ['1–9', 'Jump to take', 1], ['↵', 'Pick take (and go to the next line)', 1],
    ['⇧↵', 'Pick take and stay on this line'], ['X', 'Reject take', 1], ['N', 'Next line without a pick', 1], ['R', 'Replay take', 1],
    ['⌘Z / ⌘⇧Z', 'Undo / redo pick or reject']],
  clips: [['↑ ↓', 'Previous / next clip', 1], ['← →', 'Previous / next eye-contact stretch', 1],
    ['C', 'This frame is me looking at the lens', 1], ['⇧C', 'Use this frame for every clip']],
  both: [['Space', 'Play / pause', 1], ['J K L', 'Reverse / pause / forward (press again to go faster)', 1], [', .', 'Step one frame back / forward'],
    ['V', 'Switch between Script and Clips', 1], ['?', 'All keyboard shortcuts', 1], ['Esc', 'Close a dialog']],
};

function renderKeys() {
  const k = [...SHORTCUTS[S.view], ...SHORTCUTS.both].filter((x) => x[2]);
  $('#keys').innerHTML = k.map(([a, b]) => `<span><kbd>${a}</kbd> ${esc(b.replace(/ \(.*\)$/, ''))}</span>`).join('');
}

function openShortcuts() {
  const sec = (title, rows) => `<h5>${title}</h5><dl class="keys-list">${rows.map(([a, b]) => `<dt><kbd>${a}</kbd></dt><dd>${esc(b)}</dd>`).join('')}</dl>`;
  modal(`<h3 id="modal-title">Keyboard shortcuts</h3>${sec('Script view', SHORTCUTS.script)}${sec('Clips view', SHORTCUTS.clips)}${sec('Anywhere', SHORTCUTS.both)}
    <h5>In the script editor</h5><dl class="keys-list"><dt><kbd>⌘↵</kbd></dt><dd>Save the script</dd></dl>
    <div class="foot"><span class="grow"></span><button class="primary" onclick="closeModal()">Close</button></div>`);
}

/* ---------------- actions ---------------- */

function selectLine(idx, autoplay = true) {
  S.line = idx;
  S.order = {};
  if (S.A) {
    computeAll();
    S.order[idx] = (S.byLine[idx] || []).map((s) => s.id);
  }
  const segs = lineSegs(idx);
  const pid = pickedId(idx);
  const seg = segs.find((s) => s.id === pid) || segs.find((s) => !S.rejects.has(s.id)) || segs[0];
  S.seg = seg?.id || null;
  renderLeft(); renderRight(); renderDiff();
  if (seg) playSeg(seg, autoplay);
  else { S.range = null; video.pause(); }
  playerHint();
}

// What the empty player says, so a black box never looks broken.
function playerHint() {
  const el = $('#player-msg');
  if (S.loadedClip || (S.view === 'script' ? S.seg : S.clip)) return;
  let msg = '';
  if (!S.state?.folder) msg = 'Start a new review to bring in your takes and script.';
  else if (inSetup()) msg = 'Finish setting up the review to start.';
  else if (!(S.state.clips || []).length) msg = S.state.cloud ? 'No clips yet. Open New review to upload some.' : 'No video or audio files in this folder.';
  else if (S.view === 'script' && S.line != null && !lineSegs(S.line).length)
    msg = transcribing() ? `Transcribing… takes of this line appear as each clip finishes (${S.state.clips.filter((c) => c.asr.status === 'done').length} of ${S.state.clips.length} done).`
      : 'No takes of this line were found.';
  else if (S.view === 'script' && S.line == null) msg = 'Pick a line on the left.';
  el.textContent = msg;
}

function selectSeg(id, autoplay = true) {
  S.seg = id;
  renderRight(); renderDiff();
  playSeg(S.segById[id], autoplay);
}

function moveLine(d) {
  const ls = spokenLines();
  if (!ls.length) return;
  let i = ls.findIndex((l) => l.idx === S.line);
  i = Math.max(0, Math.min(ls.length - 1, (i < 0 ? 0 : i + d)));
  selectLine(ls[i].idx);
}

function moveSeg(d) {
  const segs = lineSegs(S.line);
  if (!segs.length) return;
  let i = segs.findIndex((s) => s.id === S.seg);
  i = Math.max(0, Math.min(segs.length - 1, i + d));
  selectSeg(segs[i].id);
}

/* Undo keeps snapshots of picks and rejects; anything else (script, settings) isn't undoable here. */
S.redo = [];
function snapshot() { return { picks: { ...(S.state.picks || {}) }, rejects: [...S.rejects] }; }
function remember() { S.undo.push(snapshot()); if (S.undo.length > 100) S.undo.shift(); S.redo = []; }
function restore(from, to) {
  const snap = from.pop();
  if (!snap) return toast('Nothing to undo');
  to.push(snapshot());
  S.state.picks = snap.picks;
  S.rejects = new Set(snap.rejects);
  saveState(['picks', 'rejects']);
  computeAll();
  renderLeft(); renderRight(); renderStack();
}
const undo = () => restore(S.undo, S.redo);
const redo = () => restore(S.redo, S.undo);

const lineNo = (idx) => spokenLines().findIndex((l) => l.idx === idx) + 1;

function togglePick(seg, advance = false) {
  if (!seg) return;
  remember();
  const key = lineByIdx(seg.line).key;
  S.state.picks ||= {};
  const picking = S.state.picks[key] !== seg.id;
  if (!picking) delete S.state.picks[key];
  else { S.state.picks[key] = seg.id; S.rejects.delete(seg.id); }
  S.seg = seg.id;
  saveState(['picks', 'rejects']);
  computeAll();
  renderLeft(); renderRight(); renderStack();
  toast(picking ? `Picked ${seg.partial ? 'the partial take' : `take ${seg.attempt}`} for line ${lineNo(seg.line)}` : `Unpicked line ${lineNo(seg.line)}`,
    { action: ['Undo', undo] });
  if (picking && advance) {
    const ls = spokenLines(), i = ls.findIndex((l) => l.idx === seg.line);
    if (i >= 0 && i < ls.length - 1) selectLine(ls[i + 1].idx);
  }
}

function toggleReject(seg) {
  if (!seg) return;
  remember();
  const rejecting = !S.rejects.has(seg.id);
  if (!rejecting) S.rejects.delete(seg.id);
  else {
    S.rejects.add(seg.id);
    const key = lineByIdx(seg.line).key;
    if (S.state.picks?.[key] === seg.id) delete S.state.picks[key];
  }
  saveState(['picks', 'rejects']);
  computeAll();
  renderLeft(); renderRight(); renderStack();
  toast(rejecting ? `Rejected ${seg.partial ? 'the partial take' : `take ${seg.attempt}`}` : 'Take restored', { action: ['Undo', undo] });
}

function selectClip(id) {
  S.clip = id;
  S.chunk = null;
  S.range = null;
  render();
  ensureClip(id).then((ok) => { if (ok) video.currentTime = 0; });
}

function moveClip(d) {
  const cs = S.state.clips;
  if (!cs.length) return;
  let i = cs.findIndex((c) => c.id === S.clip);
  i = Math.max(0, Math.min(cs.length - 1, i + d));
  selectClip(cs[i].id);
}

function selectChunk(i) {
  const r = clipChunks(S.clip)[i];
  if (!r) return;
  S.chunk = i;
  renderRight();
  playRange(S.clip, r.start, r.end, true);
}

function moveChunk(d) {
  const n = clipChunks(S.clip).length;
  if (!n) return;
  selectChunk(S.chunk == null ? (d > 0 ? 0 : n - 1) : Math.max(0, Math.min(n - 1, S.chunk + d)));
}

function calibrate(all) {
  const id = S.loadedClip;
  const g = id && S.A.clips[id]?.gaze;
  if (!g) return toast('Load a clip with gaze data first');
  const t = video.currentTime, a = Math.max(0, Math.floor((t - 0.4) * g.fps)), b = Math.min(g.st.length, Math.ceil((t + 0.4) * g.fps));
  const xs = [], ys = [], [gx, gy] = gazeXY(g);
  for (let i = a; i < b; i++) if (g.st[i] === 1) { xs.push(gx[i]); ys.push(gy[i]); }
  if (xs.length < 2) return toast('No face detected at the playhead');
  const c = { cx: median(xs), cy: median(ys), src: gazeSource(g) };
  S.state.calib ||= {};
  const before = JSON.parse(JSON.stringify(S.state.calib));
  if (all) for (const cl of S.state.clips) S.state.calib[cl.id] = c;
  else S.state.calib[id] = c;
  saveState(['calib']);
  computeAll();
  render();
  toast(all ? 'Eye contact now measured from this frame in every clip' : 'Eye contact in this clip now measured from this frame', {
    ms: 7000, action: ['Undo', () => { S.state.calib = before; saveState(['calib']); computeAll(); render(); }] });
}

function resetCalib() {
  delete S.state.calib[S.clip];
  saveState(['calib']);
  computeAll();
  render();
}

function setView(v) {
  if (S.view === v) return;
  S.view = v;
  $('#player-msg').textContent = '';
  if (v === 'clips') {
    if (S.range) S.clip = S.range.clip;
    S.range = null;
    S.chunk = null;
    render();
    if (S.clip) ensureClip(S.clip);
  } else {
    render();
    if (S.seg) playSeg(S.segById[S.seg], false);
  }
}

/* ---------------- new review: takes, then script, then open ---------------- */

S.setup = { active: false, files: [], draft: null };
const inSetup = () => S.state?.folder && S.state.started === false;
const SCRIPT_TYPES = '.txt,.md,.fountain,.docx,.doc,.odt,.rtf,.html,.htm';
const MEDIA_TYPES = 'video/*,audio/*,.mxf,.mts,.m2ts,.bwf,.caf,.mkv';

async function openSetup(fresh = !inSetup()) {
  if (S.state?.cloud && fresh) return openProjects();
  if (fresh) S.setup = { active: true, files: [], draft: S.setup.draft };
  else {
    S.setup.active = true;
    S.setup.files = (S.state.files || []).map((f) => `${S.state.folder.replace(/\/$/, '')}/${f}`);
  }
  const script = S.setup.draft ?? (fresh ? '' : S.state.script || '');
  const cloud = S.state?.cloud;
  const takes = cloud
    ? `<label class="dropzone" id="drop-media" tabindex="0"><input type="file" id="media-input" multiple accept="${MEDIA_TYPES}" hidden>
        <span><b>Drag your clips here</b> or click to choose files</span><span class="dim">Video or audio. Uploads run in the background.</span></label>
      <div class="hint" style="margin:6px 0 0">Big camera files? <button class="link" onclick="openProxyHelp()">Upload small proxies instead</button>: much faster, and your cut still links to the originals.</div>
      <div id="big-files"></div>`
    : `<div class="row"><button onclick="setupFiles()">Choose files…</button><button onclick="setupFolder()">Choose a folder…</button>
        <button onclick="setupAspera()" title="Download clips from IBM Aspera on Cloud">From Aspera…</button></div>`;
  modal(`<h3 id="modal-title">${cloud ? esc(S.state.name || 'New review') : 'New review'}</h3>
    <div class="steps">
      <div class="step" id="step-video"><div class="sn">1</div><div class="sb"><h4>Bring in your takes <span class="dim">(video or audio)</span></h4>
        ${takes}<div id="setup-files" class="setup-files"></div></div></div>
      <div class="step" id="step-script"><div class="sn">2</div><div class="sb"><h4>Add your script</h4>
        <div class="row"><label class="btn"><input type="file" id="script-input" accept="${SCRIPT_TYPES}" hidden>Load a script file…</label>
          <span class="hint">Word, text, RTF or HTML, or paste it below. You can also drop the file on the box.</span></div>
        <textarea id="script-text" spellcheck="false" aria-label="Script" placeholder="INTRO&#10;Paste your script here, straight from the doc. Each sentence becomes a line you can pick a take for.&#10;Headings like INTRO or ACT 1 become sections; soundbites (Name: …) and [bracketed] text are notes."></textarea>
        <div class="row split-row"><span class="hint">Make a line to pick for each</span>
          <span class="seg" role="radiogroup" aria-label="Split the script into"><button type="button" data-split="sentence" role="radio">sentence</button><button type="button" data-split="line" role="radio">line of the script</button></span>
          <span class="hint" id="line-count"></span></div></div></div>
      <div class="step" id="step-open"><div class="sn">3</div><div class="sb"><h4>Open the review</h4>
        <div class="hint" id="setup-note"></div>
        <button class="primary" id="setup-open" onclick="setupOpen()">Open review</button></div></div>
    </div>`, () => { S.setup.draft = $('#script-text').value; S.setup.active = false; return true; });
  $('#script-text').value = script;
  S.setup.split = S.settings.split;
  document.querySelectorAll('[data-split]').forEach((b) => b.addEventListener('click', () => { S.setup.split = b.dataset.split; renderSetup(); }));
  $('#script-text').addEventListener('input', renderSetup);
  $('#script-input').addEventListener('change', (e) => e.target.files[0] && loadScriptFile(e.target.files[0]));
  dropTarget($('#script-text'), (files) => files[0] && loadScriptFile(files[0]));
  if (cloud) {
    $('#media-input').addEventListener('change', (e) => { addMedia([...e.target.files]); e.target.value = ''; });
    $('#drop-media').addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('#media-input').click(); } });
    dropTarget($('#drop-media'), addMedia);
  }
  renderSetup();
}

function dropTarget(el, onFiles) {
  el.addEventListener('dragover', (e) => { e.preventDefault(); el.classList.add('over'); });
  el.addEventListener('dragleave', () => el.classList.remove('over'));
  el.addEventListener('drop', (e) => { e.preventDefault(); el.classList.remove('over'); onFiles([...e.dataTransfer.files]); });
}

function countLines(text, split) {
  const body = text.split('\n').filter((l) => l.trim() && !l.trim().startsWith('#')).map((l) => l.replace(/\[[^\]]*\]/g, ''));
  if (split === 'line') return body.filter((l) => l.trim()).length;
  return body.join(' ').split(/(?<=[.!?])\s+/).filter((s) => /\w/.test(s)).length;
}

function renderSetup() {
  const el = $('#setup-files');
  if (!el || !S.setup.active) return;
  const cloud = S.state?.cloud;
  const clips = S.state?.folder && inSetup() ? S.state.clips || [] : [];
  const names = new Set(clips.map((c) => c.name));
  const ups = Object.values(S.uploading).filter((u) => !(u.done && names.has(u.final)));
  const serverUps = (S.state?.uploads || []).filter((u) => u.state === 'copying' && !names.has(u.name));
  const status = (c) => c.media.status === 'done' ? '✓ ready' : c.media.status === 'error' ? `<span class="err">✕ ${esc(friendlyError(c.media.error))}</span>`
    : c.media.status === 'running' ? `preparing ${pct(c.media.progress)}` : 'waiting to process';
  el.innerHTML = [
    ...ups.map((u) => `<div class="sf"><span class="nm">⬆ ${esc(u.name)}</span><span class="dim">${fmtSize(u.size)}</span>
      <span class="dim">${u.error ? `<span class="err">✕ ${esc(u.error)}</span>` : u.done ? 'uploaded, copying…' : `<span class="pb"><i style="width:${(u.sent / u.size) * 100}%"></i></span> ${pct(u.sent / u.size)}`}</span>
      ${u.done || u.error ? '<span></span>' : `<button class="small x" aria-label="Cancel upload of ${esc(u.name)}" data-cancel="${esc(u.id)}">✕</button>`}</div>`),
    ...serverUps.filter((u) => !ups.some((x) => x.final === u.name)).map((u) => `<div class="sf"><span class="nm">⬆ ${esc(u.name)}</span><span class="dim">${fmtSize(u.size)}</span><span class="dim">copying…</span><span></span></div>`),
    ...clips.map((c) => `<div class="sf"><span class="nm" title="${esc(cloud ? c.name : c.path)}">${c.has_video === false ? '🎙' : '🎬'} ${esc(c.proxy ? c.original : c.name)}${c.proxy ? ' <span class="tag proxy">proxy</span>' : ''}</span>
      <span class="dim">${c.duration ? fmt(c.duration) : ''}</span><span class="dim">${status(c)}</span>
      ${cloud || S.setup.files.length ? `<button class="small x" aria-label="Remove ${esc(c.name)}" data-rm="${esc(cloud ? c.id : c.path)}">✕</button>` : '<span></span>'}</div>`),
  ].join('') + (clips.length ? `<div class="dim" style="margin-top:4px">${clips.length} file${clips.length > 1 ? 's' : ''}${cloud ? '' : ` in ${esc(S.state.folder)}`}</div>`
    : ups.length || serverUps.length ? '' : `<div class="dim">${cloud ? 'Nothing uploaded yet.' : 'No takes yet.'}</div>`);
  el.querySelectorAll('button[data-rm]').forEach((b) => b.addEventListener('click', () => setupRemove(b.dataset.rm)));
  el.querySelectorAll('button[data-cancel]').forEach((b) => b.addEventListener('click', () => cancelUpload(b.dataset.cancel)));
  const pending = ups.some((u) => !u.error) || serverUps.length;
  const hasVideo = clips.length > 0 || pending, text = $('#script-text').value, hasScript = !!text.trim();
  document.querySelectorAll('[data-split]').forEach((b) => { const on = b.dataset.split === S.setup.split; b.classList.toggle('on', on); b.setAttribute('aria-checked', on); });
  $('#line-count').textContent = hasScript ? `→ about ${countLines(text, S.setup.split)} lines` : '';
  $('#step-video').classList.toggle('done', clips.length > 0);
  $('#step-script').classList.toggle('done', hasScript);
  $('#step-open').classList.toggle('off', !hasVideo);
  const open = $('#setup-open');
  open.disabled = !hasVideo;
  open.textContent = hasScript ? 'Open review' : 'Open without a script';
  $('#setup-note').textContent = !hasVideo ? 'Bring in at least one take first.'
    : (hasScript ? `Transcription starts when you open, using your script to get names and spellings right.`
      : 'Without a script you can still find the stretches where you look into the lens in each clip, and add a script later.')
      + (pending ? ' Files still uploading are added as they arrive.' : ' Previews and eye tracking are already being prepared.');
}

async function loadScriptFile(file) {
  try {
    let text;
    if (/\.(txt|md|fountain)$/i.test(file.name)) text = await file.text();
    else {
      const r = await fetch(`/api/script-file?name=${encodeURIComponent(file.name)}`, { method: 'POST', body: file });
      if (!r.ok) throw await apiError(r);
      text = (await r.json()).text;
    }
    $('#script-text').value = text.trim();
    renderSetup();
    toast(`Loaded ${file.name}`);
  } catch (e) { toast(e.message, { kind: 'error' }); }
}

async function setupNew(body) {
  await flushSave();
  try {
    await api.post('/api/new', body);
  } catch (e) { return toast(e.message, { kind: 'error' }); }
  S.line = S.seg = S.clip = S.loadedClip = null;
  S.range = null;
  S.undo = []; S.redo = [];
  await refreshState();
  // the server resolves paths (e.g. /tmp → /private/tmp); match its spelling so removal finds them
  S.setup.files = (S.state.files || []).map((f) => `${S.state.folder.replace(/\/$/, '')}/${f}`);
  S.doneSig = '';
  renderSetup();
  poll();
}

async function setupFiles() {
  const { files } = await (await api.post('/api/pick-files')).json();
  if (!files.length) return;
  S.setup.files = [...new Set([...(inSetup() ? S.setup.files : []), ...files])];
  await setupNew({ files: S.setup.files });
}

async function setupFolder() {
  const { folder } = await (await api.post('/api/pick-folder')).json();
  if (!folder) return;
  S.setup.files = [];
  await setupNew({ folder });
}

async function setupRemove(key) {
  if (S.state.cloud) {
    try { await api.post('/api/remove-file', { clip: key }); } catch (e) { return toast(e.message, { kind: 'error' }); }
    await refreshState();
    return renderSetup();
  }
  S.setup.files = S.setup.files.filter((f) => f !== key);
  if (!S.setup.files.length) return toast('Keep at least one file, or choose different ones');
  await setupNew({ files: S.setup.files });
}

function setupAspera() {
  S.setup.draft = $('#script-text').value;
  S.setup.fromAspera = true;
  closeModal(true);
  openAspera();
}

async function setupOpen() {
  const script = $('#script-text').value;
  S.state.script = script;
  S.settings.split = S.setup.split || S.settings.split;
  S.setup = { active: false, files: [], draft: null };
  closeModal(true);
  await api.post('/api/state', { script, settings: S.settings });
  await api.post('/api/start');
  await refreshState();
  S.doneSig = '';
  S.view = script.trim() ? 'script' : 'clips';
  await poll();
  render();
  if (S.view === 'script' && S.line != null) selectLine(S.line, false);
  else if (S.clip) selectClip(S.clip);
  playerHint();
}

/* ---------------- hosted: reviews list and uploads ---------------- */

async function openProjects() {
  let list = [];
  try { list = (await api.get('/api/projects')).projects; } catch (e) { toast(e.message, { kind: 'error' }); }
  const ago = (t) => { const m = (Date.now() / 1000 - t) / 60; return m < 60 ? `${Math.max(1, Math.round(m))} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : new Date(t * 1000).toLocaleDateString(); };
  modal(`<h3 id="modal-title">Reviews</h3>
    <div class="new-review"><input id="new-name" placeholder="Name this review, e.g. Standup: Miami flooding" aria-label="Review name">
      <button class="primary" onclick="createReview()">Start a new review</button></div>
    ${list.length ? `<h5>Your reviews</h5><div class="proj-list">${list.map((p) => `<div class="proj ${p.id === S.state.folder?.split('/').pop() ? 'cur' : ''}">
        <button class="link nm" data-open="${esc(p.id)}">${esc(p.name)}</button>
        <span class="dim">${p.clips} clip${p.clips === 1 ? '' : 's'} · ${p.picks} pick${p.picks === 1 ? '' : 's'} · ${ago(p.modified)}</span>
        <button class="small" data-del="${esc(p.id)}" aria-label="Delete ${esc(p.name)}">Delete</button></div>`).join('')}</div>`
      : '<div class="hint">You have no reviews yet. Name one above to start.</div>'}
    <div class="hint">Reviews are private to you. Delete ones you're done with: their footage takes up space on the shared server.</div>
    <div class="foot"><span class="grow"></span><button onclick="closeModal()">Close</button></div>`);
  $('#new-name').addEventListener('keydown', (e) => { if (e.key === 'Enter') createReview(); });
  $('#new-name').focus();
  document.querySelectorAll('[data-open]').forEach((b) => b.addEventListener('click', () => openReview(b.dataset.open)));
  document.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async () => {
    if (!confirm('Delete this review and its uploaded clips? This can\'t be undone.')) return;
    try { await api.post('/api/projects/delete', { id: b.dataset.del }); } catch (e) { return toast(e.message, { kind: 'error' }); }
    await refreshState(); render(); openProjects();
  }));
}

async function createReview() {
  const name = $('#new-name').value.trim();
  S.setup = { active: true, files: [], draft: null };
  await setupNew({ name });
  openSetup(false);
}

async function openReview(id) {
  await flushSave();
  try { await api.post('/api/open', { id }); } catch (e) { return toast(e.message, { kind: 'error' }); }
  closeModal(true);
  S.line = S.seg = S.clip = S.loadedClip = null;
  S.range = null;
  S.undo = []; S.redo = [];
  await refreshState();
  S.doneSig = '';
  await poll();
  if (inSetup()) openSetup(false);
}

const UPLOAD_CONCURRENCY = 4;

const BIG_FILE = 1.5e9;
const isProxyName = (n) => /\.proxy\.mp4$|[_\- ]proxy\.[a-z0-9]+$/i.test(n);

// Uploads small files right away; for big originals, offers to make proxies first.
function addMedia(files) {
  const busy = new Set(Object.values(S.uploading || {}).filter((u) => !u.done && !u.error && !u.cancelled).map((u) => u.name));
  const dupes = files.filter((f) => busy.has(f.name));
  if (dupes.length) toast(`Already uploading ${dupes.map((f) => f.name).join(', ')}`);
  files = files.filter((f) => !busy.has(f.name));
  const big = files.filter((f) => f.size > BIG_FILE && !isProxyName(f.name));
  const small = files.filter((f) => !big.includes(f));
  if (small.length) uploadFiles(small);
  const el = $('#big-files');
  if (!big.length || !el) return;
  const total = big.reduce((a, f) => a + f.size, 0);
  el.innerHTML = `<div class="notice">${big.length === 1 ? `<b>${esc(big[0].name)}</b> is` : `${big.length} files are`} ${fmtSize(total)}.
    Uploading proxies instead is usually 10–20× faster.
    <div class="row" style="margin-top:6px"><button class="small primary" id="big-proxy">Show me how</button>
    <button class="small" id="big-anyway">Upload the original${big.length > 1 ? 's' : ''} anyway</button></div></div>`;
  $('#big-proxy').onclick = () => { el.innerHTML = ''; openProxyHelp(); };
  $('#big-anyway').onclick = () => { el.innerHTML = ''; uploadFiles(big); };
}

const PROXY_CMD = 'bash <(curl -fsSL https://raw.githubusercontent.com/aschmitz860/amilooking/main/tools/make-proxies.sh)';

function openProxyHelp() {
  const back = S.setup.active;
  modal(`<h3>Upload proxies instead of originals</h3>
    <div class="hint">A proxy is a small 720p copy of a clip, about 1 GB an hour instead of 10 GB or more. amilooking reviews it exactly the same way,
      and exports and the Premiere panel link your cut back to the original files on your computer.</div>
    <h5>1. Make the proxies on your Mac</h5>
    <div class="hint" style="margin-top:0">Open <b>Terminal</b>, paste this, type a space, drag your footage folder into the window, and press Return.
      It needs ffmpeg (<code>brew install ffmpeg</code>), and uses your Mac's video encoder, so it's fast.</div>
    <div class="copy-row"><pre class="code" id="proxy-cmd">${esc(PROXY_CMD)}</pre><button class="small" id="proxy-copy">Copy</button></div>
    <h5>2. Upload them</h5>
    <div class="hint" style="margin-top:0">They're saved in an <b>amilooking proxies</b> folder inside your footage folder, named like <code>C0122.MP4.proxy.mp4</code>.
      Drag those into the review. Keep the originals where they are: that's what Premiere will use.</div>
    <div class="foot"><span class="grow"></span>${back ? '<button class="primary" onclick="openSetup(false)">Back to the review</button>' : '<button class="primary" onclick="closeModal()">Done</button>'}</div>`);
  $('#proxy-copy').onclick = () => navigator.clipboard.writeText(PROXY_CMD).then(() => { $('#proxy-copy').textContent = 'Copied'; });
}

async function uploadFiles(files) {
  for (const file of files) {
    const id = Math.random().toString(36).slice(2);
    const u = S.uploading[id] = { id, name: file.name, size: file.size, sent: 0, done: false, xhrs: new Set() };
    renderSetup();
    try {
      const up = await (await api.post('/api/upload/start', { name: file.name, size: file.size })).json();
      u.key = up.key; u.uploadId = up.upload_id; u.final = up.key.split('/').pop();
      const sent = new Array(up.parts + 1).fill(0), etags = [];
      let next = 1;
      const worker = async () => {
        while (next <= up.parts && !u.cancelled) {
          const n = next++;
          const blob = file.slice((n - 1) * up.part_size, Math.min(n * up.part_size, file.size));
          etags.push({ n, etag: await putPart(u, up.urls[n], blob, (b) => { sent[n] = b; u.sent = sent.reduce((a, x) => a + x, 0); }) });
        }
      };
      await Promise.all(Array.from({ length: Math.min(UPLOAD_CONCURRENCY, up.parts) }, worker));
      if (u.cancelled) continue;
      await api.post('/api/upload/complete', { key: up.key, upload_id: up.upload_id, parts: etags });
      u.done = true; u.sent = u.size;
    } catch (e) {
      if (!u.cancelled) { u.error = e.message || 'upload failed'; toast(`Upload of ${file.name} failed: ${u.error}`, { kind: 'error' }); }
    }
    renderSetup();
    renderHeader();
  }
  poll();
}

function putPart(u, url, blob, onProgress, tries = 3) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    u.xhrs.add(x);
    x.open('PUT', url);
    x.upload.onprogress = (e) => { onProgress(e.loaded); renderSetupSoon(); };
    x.onload = () => {
      u.xhrs.delete(x);
      if (x.status >= 200 && x.status < 300) { onProgress(blob.size); resolve(x.getResponseHeader('ETag')); }
      else if (tries > 1) putPart(u, url, blob, onProgress, tries - 1).then(resolve, reject);
      else reject(new Error(`storage returned ${x.status}`));
    };
    x.onerror = () => { u.xhrs.delete(x); tries > 1 && !u.cancelled ? setTimeout(() => putPart(u, url, blob, onProgress, tries - 1).then(resolve, reject), 2000) : reject(new Error('network error')); };
    x.send(blob);
  });
}

let setupTimer = null;
function renderSetupSoon() { if (!setupTimer) setupTimer = setTimeout(() => { setupTimer = null; renderSetup(); renderHeader(); }, 400); }

async function cancelUpload(id) {
  const u = S.uploading[id];
  if (!u) return;
  u.cancelled = true;
  u.xhrs.forEach((x) => x.abort());
  if (u.key) api.post('/api/upload/abort', { key: u.key, upload_id: u.uploadId }).catch(() => {});
  delete S.uploading[id];
  renderSetup();
}

window.addEventListener('beforeunload', (e) => {
  if (Object.values(S.uploading).some((u) => !u.done && !u.error && !u.cancelled)) { e.preventDefault(); e.returnValue = ''; }
});

async function openAccount() {
  let me = {};
  try { me = await api.get('/api/me'); } catch {}
  modal(`<h3 id="modal-title">Account</h3>
    <div>Signed in as <b>${esc(me.email || S.state.user || '')}</b></div>
    <h5>Premiere panel</h5>
    <div class="hint">The amilooking panel in Premiere needs this server's address and your personal token.
      ${me.has_token ? 'You already have a token; making a new one turns the old one off.' : ''}</div>
    <div id="token-out"></div>
    <div class="row"><button onclick="makeToken()">${me.has_token ? 'Make a new token' : 'Get my panel token'}</button>
      <a class="btn" href="/amilooking.ccx" download>Download the Premiere panel</a></div>
    <div class="foot"><a class="btn" href="/auth/logout">Sign out</a><span class="grow"></span><button class="primary" onclick="closeModal()">Close</button></div>`);
}

async function makeToken() {
  try {
    const r = await (await api.post('/api/token')).json();
    $('#token-out').innerHTML = `<div class="form" style="grid-template-columns:110px 1fr auto">
      <label>Server</label><input readonly value="${esc(r.url)}"><button class="small" data-copy="${esc(r.url)}">Copy</button>
      <label>Token</label><input readonly value="${esc(r.token)}"><button class="small" data-copy="${esc(r.token)}">Copy</button></div>
      <div class="hint">Paste both into the panel's settings (the gear). This token is shown only once.</div>`;
    document.querySelectorAll('[data-copy]').forEach((b) => b.addEventListener('click', () => navigator.clipboard.writeText(b.dataset.copy).then(() => toast('Copied'))));
  } catch (e) { toast(e.message, { kind: 'error' }); }
}

/* ---------------- modals ---------------- */

let modalGuard = null, modalReturn = null;
function modal(html, guard = null) {
  const card = $('#modal-card'), wasOpen = !$('#modal').classList.contains('hidden');
  if (!wasOpen) modalReturn = document.activeElement;
  card.innerHTML = `<button class="modal-x" onclick="closeModal()" aria-label="Close">✕</button>${html}`;
  const h = card.querySelector('h3');
  if (h) { h.id ||= 'modal-title'; card.setAttribute('aria-labelledby', h.id); }
  $('#modal').classList.remove('hidden');
  modalGuard = guard;
  const first = card.querySelector('input:not([type=hidden]):not([hidden]):not([readonly]), textarea, select, .foot button.primary, button:not(.modal-x)');
  (first || card).focus();
}
function closeModal(force) {
  if (!force && modalGuard && !modalGuard()) return;
  modalGuard = null;
  $('#modal').classList.add('hidden');
  if (modalReturn && document.contains(modalReturn)) modalReturn.focus();
  else document.activeElement?.blur();
  modalReturn = null;
}
$('#modal').addEventListener('mousedown', (e) => { if (e.target.id === 'modal') closeModal(); });
// Keeps Tab inside the open dialog.
$('#modal').addEventListener('keydown', (e) => {
  if (e.key !== 'Tab') return;
  const els = [...$('#modal-card').querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')]
    .filter((x) => !x.disabled && !x.hidden && x.offsetParent !== null);
  if (!els.length) return;
  const first = els[0], last = els[els.length - 1];
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
});

function editScript() {
  if (!S.state?.folder) return toast('Start a review first');
  modal(`<h3>Script</h3>
    <div class="hint">Paste your script. Each sentence becomes a line you can pick a take for.
      Headings like <code>INTRO</code> or <code>ACT 1</code> (or lines starting with <code>#</code>) become sections; soundbites (<code>Name: …</code>) and <code>[bracketed]</code> text are notes, not speech.</div>
    <textarea id="script-text" spellcheck="false" placeholder="# Intro&#10;Hey everyone, welcome back to the channel.&#10;Today we're talking about..."></textarea>
    <div class="foot"><label>Split into <select id="split-mode">
      <option value="sentence">sentences</option><option value="line">lines (one per line break)</option></select></label>
      <span class="grow"></span><button onclick="closeModal()">Cancel</button><button class="primary" onclick="saveScript()">Save <kbd>⌘↵</kbd></button></div>`,
    () => ($('#script-text').value === (S.state.script || '') && $('#split-mode').value === S.settings.split) || confirm('Discard your changes to the script?'));
  $('#script-text').value = S.state.script || '';
  $('#split-mode').value = S.settings.split;
  $('#script-text').addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); saveScript(); } });
  $('#script-text').focus();
}

async function saveScript() {
  const oldPicks = pickedSegments();
  S.state.script = $('#script-text').value;
  S.settings.split = $('#split-mode').value;
  closeModal(true);
  await flushSave();
  await api.post('/api/state', { script: S.state.script, settings: S.settings });
  S.line = null;
  await refreshAnalysis();
  carryPicks(oldPicks);
  if (S.line != null) selectLine(S.line, false);
}

function pickedSegments() {
  return Object.entries(S.state.picks || {}).flatMap(([key, id]) => {
    const seg = S.segById[id];
    if (!seg) return [];
    const n = spokenLines().findIndex((l) => l.key === key) + 1;
    return [{ key, id, clip: seg.clip, start: seg.start, end: seg.end, n }];
  });
}

// Line keys are the line's words, so editing a line changes its key. Picks follow the audio instead: each one
// moves to whichever new line's take overlaps the old pick most.
function carryPicks(old) {
  if (!old.length) return;
  const moved = new Set(old.map((p) => p.id)), lost = [];
  const picks = Object.fromEntries(Object.entries(S.state.picks || {}).filter(([, id]) => !moved.has(id)));
  for (const p of old) {
    let best = null, bestOv = 0;
    for (const seg of S.A.segments) {
      if (seg.clip !== p.clip) continue;
      const ov = Math.min(seg.end, p.end) - Math.max(seg.start, p.start);
      if (ov > bestOv) { best = seg; bestOv = ov; }
    }
    const key = best && bestOv >= 0.5 * Math.min(best.end - best.start, p.end - p.start) && lineByIdx(best.line).key;
    if (key && !picks[key]) picks[key] = best.id;
    else lost.push(p.n ? `line ${p.n}` : 'a removed line');
  }
  const changed = JSON.stringify(picks) !== JSON.stringify(S.state.picks || {});
  S.state.picks = picks;
  if (changed) saveState(['picks']);
  render();
  if (lost.length) toast(`${lost.length} pick${lost.length > 1 ? 's' : ''} no longer match the script (${lost.join(', ')}). Pick again.`, { kind: 'error', ms: 9000 });
}

// [key, label, min, max, step, help, format]
const pctFmt = (v) => `${Math.round(v * 100)}%`;
const secFmt = (v) => `${(+v).toFixed(2).replace(/0$/, '')}s`;
const SETTINGS_FORM = {
  ranking: [
    ['wEye', 'Eye contact', 0, 100, 1, 'Looking into the lens'],
    ['wScript', 'Script accuracy', 0, 100, 1, 'Saying the words as written'],
    ['wFluency', 'Fluency', 0, 100, 1, 'No "um"s, "so"s or extra words'],
    ['wRecency', 'Later takes', 0, 100, 1, 'A small bonus for later attempts, which are usually better'],
  ],
  playback: [
    ['preRoll', 'Pad before each take', 0, 1.5, 0.05, 'Extra time kept before the first word, in previews and in the Premiere cut', secFmt],
    ['postRoll', 'Pad after each take', 0, 1.5, 0.05, 'Extra time kept after the last word', secFmt],
    ['partialBelow', 'Count a take as partial below', 0, 1, 0.05, 'Takes covering less of the line than this are false starts, hidden unless you ask', pctFmt],
  ],
  eye: [
    ['thresh', 'Eye-contact tolerance', 3, 25, 0.5, 'How far your eyes can drift from the lens and still count, in degrees', (v) => `${v}°`],
    ['yScaleModel', 'Extra up/down tolerance', 1, 3, 0.1, 'Up and down glances count this many times less than side to side', (v) => `${v}×`],
    ['yScale', 'Extra up/down tolerance (face landmarks)', 1, 3, 0.1, 'The same, for the older face-landmarks method', (v) => `${v}×`],
    ['smooth', 'Smoothing', 0, 1, 0.05, 'Averages gaze over this window to ignore jitter', secFmt],
    ['gapFill', 'Ignore glances shorter than', 0, 1, 0.05, 'Very short look-aways still count as eye contact', secFmt],
    ['minLook', 'Ignore eye contact shorter than', 0, 2, 0.1, 'Very short looks at the lens count as looking away', secFmt],
    ['minChunk', 'Shortest eye-contact stretch (Clips view)', 0.5, 10, 0.5, 'Stretches shorter than this are not listed', secFmt],
  ],
};

function openSettings() {
  const wsum = () => SETTINGS_FORM.ranking.reduce((a, f) => a + S.settings[f[0]], 0) || 1;
  const row = (f) => {
    if (f[0] === 'yScale' && S.settings.gazeSource !== 'landmarks') return '';
    if (f[0] === 'yScaleModel' && S.settings.gazeSource === 'landmarks') return '';
    const v = S.settings[f[0]], out = f[6] ? f[6](v) : f[0].startsWith('w') ? `${Math.round((v / wsum()) * 100)}%` : v;
    return `<label for="set-${f[0]}">${f[1]}<small>${f[5]}</small></label><input type="range" id="set-${f[0]}" data-k="${f[0]}" min="${f[2]}" max="${f[3]}" step="${f[4]}" value="${v}"><output for="set-${f[0]}">${out}</output>`;
  };
  const allAudio = (S.state?.clips || []).length && S.state.clips.every((c) => c.has_video === false);
  modal(`<h3>Settings <span class="dim" style="font-size:12px;font-weight:400">saved with this review</span></h3>
    <h5>How takes are ranked <span class="dim">(share of the score)</span></h5><div class="form">${SETTINGS_FORM.ranking.map(row).join('')}</div>
    <div class="hint" id="rank-preview"></div>
    <h5>Playback & export</h5><div class="form">${SETTINGS_FORM.playback.map(row).join('')}</div>
    <div class="checks"><label><input type="checkbox" id="set-autoplay" ${S.settings.autoplay ? 'checked' : ''}> Play a take as soon as I select it</label>
      <label><input type="checkbox" id="set-advance" ${S.settings.advance ? 'checked' : ''}> After picking a take with ↵, go to the next line</label></div>
    ${allAudio ? '' : `<details class="adv"><summary>Advanced: eye-contact detection</summary><div class="form">${SETTINGS_FORM.eye.map(row).join('')}</div>
      <div class="checks"><label>Method <select id="set-gazesrc"><option value="model">Gaze model (recommended)</option><option value="landmarks">Face landmarks (older, for comparison)</option></select></label></div></details>`}
    <div class="foot"><button onclick="resetSettings()">Reset to defaults</button><span class="grow"></span><button class="primary" onclick="closeModal()">Done</button></div>`);
  const preview = () => {
    const l = S.line != null && lineByIdx(S.line), top = l && (S.byLine[S.line] || [])[0];
    $('#rank-preview').textContent = top ? `With these weights, the top take for line ${lineNo(S.line)} is take ${top.attempt ?? '(partial)'}, scoring ${top.score}.` : '';
  };
  preview();
  let t = null;
  document.querySelectorAll('.form input[type=range]').forEach((inp) => inp.addEventListener('input', () => {
    S.settings[inp.dataset.k] = +inp.value;
    document.querySelectorAll('.form input[type=range]').forEach((x) => {
      const f = Object.values(SETTINGS_FORM).flat().find((ff) => ff[0] === x.dataset.k);
      x.nextElementSibling.textContent = f[6] ? f[6](+x.value) : f[0].startsWith('w') ? `${Math.round((+x.value / wsum()) * 100)}%` : x.value;
    });
    clearTimeout(t);
    t = setTimeout(() => { S.order = {}; computeAll(); render(); preview(); saveState(['settings']); }, 120);
  }));
  $('#set-autoplay').addEventListener('change', (e) => { S.settings.autoplay = e.target.checked; saveState(['settings']); });
  $('#set-advance').addEventListener('change', (e) => { S.settings.advance = e.target.checked; saveState(['settings']); });
  if (!$('#set-gazesrc')) return;
  $('#set-gazesrc').value = S.settings.gazeSource;
  $('#set-gazesrc').addEventListener('change', (e) => { S.settings.gazeSource = e.target.value; computeAll(); render(); saveState(['settings']); openSettings(); $('details.adv').open = true; });
}

function resetSettings() {
  S.settings = { ...DEFAULTS, split: S.settings.split };
  saveState(['settings']);
  computeAll(); render(); openSettings();
}

/* ---------------- export ---------------- */

const FPS_CHOICES = [23.976, 24, 25, 29.97, 30, 50, 59.94, 60];

function exportCounts() {
  let picked = 0, auto = 0, none = 0;
  for (const l of spokenLines()) {
    if (S.segById[S.state.picks?.[l.key]]) picked++;
    else if ((S.byLine[l.idx] || []).some((s) => !S.rejects.has(s.id) && !s.partial)) auto++;
    else none++;
  }
  return { picked, auto, none };
}

function openExport() {
  if (!S.A?.segments.length) return toast('No takes to export yet');
  const { picked, auto, none } = exportCounts();
  const anyAudio = S.state.clips.some((c) => c.has_video === false);
  const cloud = S.state.cloud, dest = S.settings.exportDest || 'panel';
  const seen = S.state.panel_seen_s;
  const panelOk = seen != null && seen < 30;
  modal(`<h3>Export</h3>
    <div class="summary"><b>${picked}</b> line${picked === 1 ? '' : 's'} picked${auto ? ` · <b>${auto}</b> without a pick` : ''}${none ? ` · <b>${none}</b> with no usable take` : ''}</div>
    <div class="dest" role="radiogroup" aria-label="Where to send it">
      <label class="opt"><input type="radio" name="dest" value="panel" ${dest === 'panel' ? 'checked' : ''}><b>Premiere panel</b>
        <span class="dim">Builds the sequence right in Premiere, with markers. ${panelOk ? '<span class="ok">● Panel connected</span>'
          : `<span class="warn">Panel not connected:</span> install it, then open <i>Window › UXP Plugins › amilooking</i>${cloud ? ' and paste your token from Account' : ''}.`}</span></label>
      <label class="opt"><input type="radio" name="dest" value="xml" ${dest === 'xml' ? 'checked' : ''}><b>Premiere XML file</b>
        <span class="dim">Works with any Premiere. Import it with <i>File › Import</i>.${cloud ? '' : ' It links to the files on this computer.'}</span></label>
      <label class="opt"><input type="radio" name="dest" value="shot" ${dest === 'shot' ? 'checked' : ''}><b>Shot list</b>
        <span class="dim">Every pick with source timecode and transcript, for a producer or an edit assistant.</span></label>
    </div>
    <div class="form" style="grid-template-columns:170px 1fr">
      <label for="exp-name">Sequence name</label><input id="exp-name" value="${esc(defaultSeqName())}">
      ${cloud ? `<label for="exp-root" class="only-xml">Media folder on your computer</label><input class="only-xml" id="exp-root" value="${esc(S.settings.mediaRoot || '')}"
        placeholder="e.g. /Volumes/Footage/Miami standup">` : ''}
      ${anyAudio ? `<label for="exp-fps" class="no-shot">Timeline frame rate for audio-only clips</label>
      <select id="exp-fps" class="no-shot">${FPS_CHOICES.map((f) => `<option value="${f}" ${f === S.settings.audioFps ? 'selected' : ''}>${f}</option>`).join('')}</select>` : ''}
    </div>
    ${cloud ? '<div class="hint only-xml">The XML points to your own copies of the clips, so enter the folder they\'re in. If Premiere can\'t find them, use <i>Link Media</i> and point it there.</div>' : ''}
    <div class="checks">
      ${auto ? `<label><input type="checkbox" id="exp-fill" ${picked ? '' : 'checked'}> Use the top-scored take for the ${auto} line${auto === 1 ? '' : 's'} without a pick <span class="dim">(marked AUTO)</span></label>` : '<input type="checkbox" id="exp-fill" hidden>'}
      <label class="no-shot"><input type="checkbox" id="exp-look" checked> Add markers where I look away (cut points for B-roll)</label>
      <label class="no-shot"><input type="checkbox" id="exp-lines" checked> Add a marker at each script line</label>
    </div>
    <div class="foot"><span class="grow"></span><button onclick="closeModal()">Cancel</button>
      <span class="only-shot"><button onclick="doShotList('csv')">Download CSV</button></span>
      <button class="primary" id="exp-go"></button></div>`);
  const sync = () => {
    const d = document.querySelector('input[name=dest]:checked').value;
    S.settings.exportDest = d;
    document.querySelectorAll('.only-xml').forEach((x) => x.classList.toggle('hidden', d !== 'xml'));
    document.querySelectorAll('.only-shot').forEach((x) => x.classList.toggle('hidden', d !== 'shot'));
    document.querySelectorAll('.no-shot').forEach((x) => x.classList.toggle('hidden', d === 'shot'));
    $('#exp-go').textContent = { panel: 'Send to Premiere', xml: 'Download XML', shot: 'Open printable shot list' }[d];
    $('#exp-go').onclick = { panel: doSendToPremiere, xml: doExport, shot: () => doShotList('html') }[d];
  };
  document.querySelectorAll('input[name=dest]').forEach((r) => r.addEventListener('change', () => { sync(); saveState(['settings']); }));
  sync();
  $('#exp-fps')?.addEventListener('change', (e) => { S.settings.audioFps = +e.target.value; saveState(['settings']); });
  $('#exp-root')?.addEventListener('change', (e) => { S.settings.mediaRoot = e.target.value.trim(); saveState(['settings']); });
}

// Drop-frame timecode (29.97/59.94 with ';') skips frame numbers 0 and 1 (0-3 at 59.94) each minute except every tenth.
function tcFrames(frames, fps, drop = false) {
  const base = Math.round(fps);
  if (drop) {
    const D = base / 15, per10 = base * 600 - 9 * D, perMin = base * 60 - D;
    const d = Math.floor(frames / per10), m = frames % per10;
    frames += 9 * D * d + (m > D ? D * Math.floor((m - D) / perMin) : 0);
  }
  const f = frames % base, s = Math.floor(frames / base) % 60, m = Math.floor(frames / base / 60) % 60, h = Math.floor(frames / base / 3600);
  const [a, b, c, e] = [h, m, s, f].map((x) => String(x).padStart(2, '0'));
  return `${a}:${b}:${c}${drop ? ';' : ':'}${e}`;
}
const tcString = (sec, fps) => tcFrames(Math.round((sec || 0) * Math.round(fps)), fps);

function tcToFrames(tc, fps) {
  const p = tc.split(/[:;.]/).map(Number);
  if (p.length !== 4 || p.some(isNaN)) return 0;
  const base = Math.round(fps), drop = tc.includes(';');
  let n = ((p[0] * 60 + p[1]) * 60 + p[2]) * base + p[3];
  if (drop) { const mins = p[0] * 60 + p[1]; n -= (base / 15) * (mins - Math.floor(mins / 10)); }
  return n;
}

function sourceTC(clipId, t) {
  const c = clipInfo(clipId);
  const fps = c?.fps || S.settings.audioFps;
  const base = Math.round(fps);
  if (!c?.timecode && c?.tc_seconds != null) return tcFrames(Math.round((c.tc_seconds + t) * base), fps);
  const drop = !!c?.timecode?.includes(';') && Math.abs(fps * 1.001 - base) < 0.01;
  return tcFrames((c?.timecode ? tcToFrames(c.timecode, fps) : 0) + Math.round(t * fps), fps, drop);
}

function shotRows(fill) {
  const st = S.settings;
  const rows = [];
  spokenLines().forEach((l, n) => {
    let seg = S.segById[S.state.picks?.[l.key]];
    const picked = !!seg;
    if (!seg && fill) seg = (S.byLine[l.idx] || []).find((s) => !S.rejects.has(s.id) && !s.partial);
    const c = seg && clipInfo(seg.clip);
    const inT = seg ? Math.max(0, seg.start - st.preRoll) : null, outT = seg ? seg.end + st.postRoll : null;
    const missing = seg ? seg.items.filter((x) => x.k === 'miss').map((x) => x.w) : [];
    const changed = seg ? seg.items.filter((x) => x.k === 'sub').map((x) => `${x.w} (script: ${x.x})`) : [];
    const notes = [];
    if (!seg) notes.push('NO TAKE FOUND');
    else if (!picked) notes.push('auto: top-ranked');
    if (missing.length) notes.push(`missing: ${missing.join(' ')}`);
    if (changed.length) notes.push(`changed: ${changed.join(', ')}`);
    if (seg?.fillers) notes.push(`${seg.fillers} filler(s)`);
    rows.push({
      order: rows.length + 1, line: n + 1, script: l.text,
      file: c ? clipName(c.id).split('/').pop() : '', local: S.state.cloud ? '' : c?.path || '', aspera: c?.remote?.remote || '',
      tcIn: seg ? sourceTC(seg.clip, inT) : '', tcOut: seg ? sourceTC(seg.clip, outT) : '',
      clipIn: seg ? fmt(inT) : '', duration: seg ? (outT - inT).toFixed(2) : '',
      take: seg ? (seg.partial ? 'partial' : seg.attempt) : '', score: seg?.score ?? '',
      eye: seg && !isAudio(seg.clip) ? pct(seg.eye) : '', script_pct: seg ? pct(seg.coverage * seg.accuracy) : '',
      notes: notes.join('; '), transcript: seg ? seg.items.filter((x) => x.k !== 'miss').map((x) => x.w).join(' ') : '',
    });
  });
  return rows;
}

const SHOT_COLS = [['order', '#'], ['line', 'Line'], ['script', 'Script'], ['file', 'File'], ['tcIn', 'Src TC In'], ['tcOut', 'Src TC Out'],
  ['duration', 'Dur (s)'], ['take', 'Take'], ['score', 'Score'], ['eye', 'Eye'], ['script_pct', 'Script'], ['notes', 'Notes'],
  ['transcript', 'Transcript'], ['aspera', 'Aspera path'], ['local', 'Local path']];

async function doShotList(kind) {
  const name = ($('#exp-name').value.trim() || defaultSeqName()) + ' shot list';
  const rows = shotRows($('#exp-fill').checked);
  const win = kind === 'html' ? window.open('', '_blank') : null;
  let content;
  if (kind === 'csv') {
    const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    content = [SHOT_COLS.map((c) => q(c[1])).join(','), ...rows.map((r) => SHOT_COLS.map((c) => q(r[c[0]])).join(','))].join('\n');
  } else {
    const cols = SHOT_COLS.filter((c) => !['local'].includes(c[0]));
    content = `<!doctype html><meta charset="utf-8"><title>${esc(name)}</title>
<style>body{font:12px -apple-system,sans-serif;margin:24px}h1{font-size:18px}table{border-collapse:collapse;width:100%}
th,td{border:1px solid #ccc;padding:4px 6px;vertical-align:top;text-align:left}th{background:#f2f2f2}
td.tc{font-family:Menlo,monospace;white-space:nowrap}tr.none td{color:#b00}@media print{body{margin:8px}}</style>
<h1>${esc(name)}</h1><p>${esc(S.state.cloud ? S.state.name : S.state.folder)} · ${new Date().toLocaleString()} · ${rows.length} lines</p>
<table><tr>${cols.map((c) => `<th>${c[1]}</th>`).join('')}</tr>
${rows.map((r) => `<tr class="${r.file ? '' : 'none'}">${cols.map((c) => `<td class="${c[0].startsWith('tc') ? 'tc' : ''}">${esc(r[c[0]] ?? '')}</td>`).join('')}</tr>`).join('\n')}
</table>`;
  }
  try {
    const r = await api.post('/api/shotlist', { name, kind, content });
    const blob = new Blob([content], { type: kind === 'csv' ? 'text/csv' : 'text/html' });
    const url = URL.createObjectURL(blob);
    if (win) win.location = url;
    else { const a = document.createElement('a'); a.href = url; a.download = `${name}.csv`; a.click(); }
    closeModal(true);
    toast(S.state.cloud ? `Shot list ${kind === 'csv' ? 'downloaded' : 'opened in a new tab'}` : `Shot list ${kind === 'csv' ? 'downloaded' : 'opened'}. A copy is in ${r.headers.get('X-Saved-To')}`, { ms: 6000 });
  } catch (e) { win?.close(); toast(`Shot list failed: ${e.message}`, { kind: 'error' }); }
}

function defaultSeqName() {
  const f = S.state.name || (S.state.folder || '').split('/').filter(Boolean).pop() || 'amilooking';
  return `${f} selects`;
}

function buildScriptRanges(fill, lookMarkers, lineMarkers) {
  const st = S.settings;
  const picks = [];
  let missing = 0;
  spokenLines().forEach((l, n) => {
    let seg = S.segById[S.state.picks?.[l.key]], auto = false;
    if (!seg && fill) { seg = (S.byLine[l.idx] || []).find((s) => !S.rejects.has(s.id) && !s.partial); auto = !!seg; }
    if (!seg) { missing++; return; }
    picks.push({ seg, line: l, n: n + 1, auto });
  });
  const ranges = [];
  for (const p of picks) {
    const start = Math.max(0, p.seg.start - st.preRoll), end = p.seg.end + st.postRoll;
    const prev = ranges[ranges.length - 1];
    const lm = { start: p.seg.start, name: `L${p.n}${p.auto ? ' AUTO' : ''} T${p.seg.attempt ?? 'p'} ·${p.seg.score}: ${p.line.text.slice(0, 60)}`,
      comment: `${p.auto ? 'Auto-filled (top-scored take, not reviewed). ' : ''}${p.line.text}` };
    if (prev && prev.clip === p.seg.clip && prev.take === p.seg.take && start <= prev.end + 0.75 && start >= prev.start) {
      prev.end = Math.max(prev.end, end);
      if (lineMarkers) prev.markers.push(lm);
    } else {
      ranges.push({ clip: p.seg.clip, take: p.seg.take, start, end, markers: lineMarkers ? [lm] : [] });
    }
  }
  if (lookMarkers) for (const r of ranges) {
    for (const a of lookRuns(r.clip, r.start, r.end, 0)) if (a.end - a.start >= 0.4) r.markers.push({ start: a.start, end: a.end, name: 'Look away' });
  }
  return { ranges, missing };
}

async function doExport() {
  const name = $('#exp-name').value.trim() || defaultSeqName();
  const { ranges, missing } = buildScriptRanges($('#exp-fill').checked, $('#exp-look').checked, $('#exp-lines').checked);
  closeModal();
  if (!ranges.length) return toast('Nothing to export: no lines have takes');
  await download(name, ranges, missing ? `${missing} line${missing > 1 ? 's' : ''} skipped (no take)` : '');
}

async function doSendToPremiere() {
  const name = $('#exp-name').value.trim() || defaultSeqName();
  const { ranges, missing } = buildScriptRanges($('#exp-fill').checked, $('#exp-look').checked, $('#exp-lines').checked);
  closeModal();
  if (!ranges.length) return toast('Nothing to send: no lines have takes');
  try {
    const r = await (await api.post('/api/premiere/send', { name, ranges, seq_fps: S.settings.audioFps })).json();
    const seen = S.state.panel_seen_s, panelOk = seen != null && seen < 30;
    toast(`Sent ${r.count} clip${r.count > 1 ? 's' : ''}. ${panelOk ? 'Now click Build in the amilooking panel in Premiere.' : 'Open Window › UXP Plugins › amilooking in Premiere and click Build.'}`
      + (missing ? ` ${missing} line${missing > 1 ? 's' : ''} had no take and were left out.` : ''), { ms: 9000 });
  } catch (e) { toast(`Send failed: ${e.message}`, { kind: 'error' }); }
}

async function exportChunks() {
  const chunks = clipChunks(S.clip);
  const ranges = chunks.map((r) => ({ clip: S.clip, start: Math.max(0, r.start - 0.1), end: r.end + 0.1, markers: [] }));
  const base = (clipName(S.clip).split('/').pop() || 'clip').replace(/\.[^.]+$/, '');
  await download(`${base} eye contact`, ranges, '');
}

async function download(name, ranges, note) {
  try {
    const r = await api.post('/api/export', { name, ranges, seq_fps: S.settings.audioFps, media_root: S.settings.mediaRoot });
    const blob = await r.blob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${name}.xml`;
    a.click();
    URL.revokeObjectURL(a.href);
    toast(`Downloaded ${name}.xml (${ranges.length} clip${ranges.length > 1 ? 's' : ''}). In Premiere, use File › Import.${note ? ` ${note}.` : ''}`, { ms: 8000 });
  } catch (e) { toast(`Export failed: ${e.message}`, { kind: 'error' }); }
}

/* ---------------- Aspera on Cloud ---------------- */

S.asp = { path: '/', items: [], sel: new Set(), status: null, localDir: '' };

async function openAspera() {
  modal(`<h3>Aspera on Cloud</h3><div id="asp-body" class="hint">Connecting…</div>`);
  try {
    S.asp.status = await api.get('/api/aspera/status');
  } catch (e) { $('#asp-body').textContent = e.message; return; }
  const st = S.asp.status;
  if (!st.ascli) return aspInstall();
  if (!st.username || !st.public_key) return aspSetup();
  aspBrowse(S.asp.path);
}

function aspInstall() {
  $('#modal-card').innerHTML = `<h3>Aspera on Cloud</h3>
    <div class="hint">The Aspera integration uses IBM's command-line client <code>ascli</code>, which isn't installed. In Terminal run:</div>
    <pre class="code">brew install ruby
$(brew --prefix ruby)/bin/gem install aspera-cli</pre>
    <div class="foot"><span class="grow"></span><button onclick="closeModal()">Close</button><button class="primary" onclick="openAspera()">Check again</button></div>`;
}

function aspSetup(error) {
  const st = S.asp.status;
  $('#modal-card').innerHTML = `<h3>Connect Aspera on Cloud</h3>
    ${error ? `<div class="asp-error">${esc(error)}</div>` : ''}
    <div class="form" style="grid-template-columns:150px 1fr">
      <label>Aspera URL</label><input id="asp-url" value="${esc(st.url)}" placeholder="https://yourorg.ibmaspera.com">
      <label>Your Aspera email</label><input id="asp-user" value="${esc(st.username)}" placeholder="you@company.com">
      <label>Workspace (optional)</label><input id="asp-ws" value="${esc(st.workspace || '')}" placeholder="default workspace">
      <label>Download to</label><input id="asp-local" value="${esc(st.local_root)}">
      <label title="Only if your organization blocks IBM's generic client">Organization API client ID</label><input id="asp-cid" value="${esc(st.client_id || '')}" placeholder="optional — from your Aspera admin">
      <label>Client secret</label><input id="asp-secret" type="password" placeholder="${st.has_client_secret ? 'saved — leave blank to keep' : 'optional'}">
    </div>
    ${st.public_key ? `
    <div class="hint" style="margin-top:14px"><b>One-time step:</b> in Aspera on Cloud, click your avatar › <b>Account Settings</b> › <b>Profile</b> ›
      <b>Public Key</b>, paste this key, and save. It lets this tool sign in as you without a password; the private key stays in
      <code>~/.amilooking/</code> on this Mac.</div>
    <textarea id="asp-pub" readonly style="height:120px;font:11px Menlo,monospace">${esc(st.public_key)}</textarea>
    <div class="row" style="display:flex;gap:6px;margin-top:6px"><button class="small" onclick="aspCopyKey()">Copy key</button>
      <button class="small" onclick="window.open(${esc(JSON.stringify(st.url))}, '_blank')">Open Aspera on Cloud</button></div>` : ''}
    <div id="asp-test" class="hint"></div>
    <div class="foot">${st.username && st.public_key ? '<button onclick="aspBrowse(S.asp.path)">Back to files</button>' : ''}<span class="grow"></span>
      <button onclick="closeModal()">Cancel</button>
      <button class="${st.public_key ? '' : 'primary'}" onclick="aspSave()">${st.public_key ? 'Save' : 'Save & create key'}</button>
      ${st.public_key ? '<button class="primary" onclick="aspTest()">Test connection</button>' : ''}</div>`;
}

async function aspSave() {
  const body = { url: $('#asp-url').value, username: $('#asp-user').value, workspace: $('#asp-ws').value, local_root: $('#asp-local').value,
    client_id: $('#asp-cid').value, client_secret: $('#asp-secret').value };
  if (!body.username.includes('@')) return toast('Enter the email you use to log in to Aspera');
  try {
    S.asp.status = await (await api.post('/api/aspera/setup', body)).json();
    aspSetup();
  } catch (e) { aspSetup(e.message); }
}

function aspCopyKey() {
  navigator.clipboard.writeText(S.asp.status.public_key).then(() => toast('Public key copied'));
}

async function aspTest() {
  await aspSave();
  $('#asp-test').textContent = 'Testing…';
  try {
    const me = await (await api.post('/api/aspera/test')).json();
    $('#asp-test').innerHTML = `<span style="color:var(--look)">Connected as ${esc(me.name || '')} (${esc(me.email || '')})</span>`;
    setTimeout(() => aspBrowse('/'), 700);
  } catch (e) {
    $('#asp-test').innerHTML = `<span class="asp-error">${esc(e.message)}</span>`;
  }
}

async function aspBrowse(path) {
  S.asp.path = path || '/';
  S.asp.sel = new Set();
  const crumbs = S.asp.path.split('/').filter(Boolean);
  $('#modal-card').innerHTML = `<h3>Aspera on Cloud <span style="font-weight:400;color:var(--dim);font-size:13px">${esc(S.asp.status.username)}</span></h3>
    <div class="crumbs"><a data-p="/">Home</a>${crumbs.map((c, i) => ` / <a data-p="/${crumbs.slice(0, i + 1).map(encodeURIComponent).join('/')}">${esc(c)}</a>`).join('')}</div>
    <div id="asp-list" class="asp-list"><div class="hint" style="padding:12px">Loading…</div></div>
    <div id="asp-jobs"></div>
    <div class="foot"><button onclick="aspSetup()">Account…</button><button onclick="aspSelectMedia()">Select all media</button>
      <span class="grow" id="asp-selinfo" style="color:var(--dim)"></span>
      <button onclick="closeModal()">Close</button><button class="primary" id="asp-dl" onclick="aspDownload()" disabled>Download & review</button></div>`;
  $('#modal-card').querySelectorAll('.crumbs a').forEach((a) => a.addEventListener('click', () => aspBrowse(decodeURIComponent(a.dataset.p))));
  renderAspJobs();
  try {
    const r = await api.get(`/api/aspera/browse?path=${encodeURIComponent(S.asp.path)}`);
    S.asp.items = r.items;
    S.asp.localDir = r.local_dir;
    renderAspList();
  } catch (e) {
    if (/registered|public key|401|403|auth/i.test(e.message)) return aspSetup(e.message);
    $('#asp-list').innerHTML = `<div class="asp-error" style="margin:12px">${esc(e.message)}</div>`;
  }
}

function renderAspList() {
  const el = $('#asp-list');
  if (!el) return;
  if (!S.asp.items.length) { el.innerHTML = '<div class="hint" style="padding:12px">Empty folder</div>'; return; }
  el.innerHTML = S.asp.items.map((it, i) => {
    const folder = it.type === 'folder';
    return `<div class="asp-row ${folder ? 'folder' : ''} ${it.media || folder ? '' : 'dim'}" data-i="${i}">
      <span>${folder ? '' : `<input type="checkbox" ${S.asp.sel.has(i) ? 'checked' : ''} ${it.media ? '' : 'disabled'}>`}</span>
      <span class="nm">${folder ? '📁 ' : it.media ? '🎙 ' : ''}${esc(it.name)}</span>
      <span class="lc">${it.local ? '✓ downloaded' : ''}</span>
      <span class="sz">${folder ? '' : fmtSize(it.size)}</span>
      <span class="md">${it.modified ? esc(String(it.modified).slice(0, 16).replace('T', ' ')) : ''}</span></div>`;
  }).join('');
  el.querySelectorAll('.asp-row').forEach((row) => row.addEventListener('click', (e) => {
    const it = S.asp.items[+row.dataset.i];
    if (it.type === 'folder') return aspBrowse(`${S.asp.path.replace(/\/$/, '')}/${it.name}`);
    if (!it.media) return;
    const i = +row.dataset.i;
    if (S.asp.sel.has(i)) S.asp.sel.delete(i); else S.asp.sel.add(i);
    renderAspList();
  }));
  const sel = [...S.asp.sel].map((i) => S.asp.items[i]);
  $('#asp-selinfo').textContent = sel.length ? `${sel.length} selected · ${fmtSize(sel.reduce((a, x) => a + (x.size || 0), 0))} → ${S.asp.localDir}` : `Downloads go to ${S.asp.localDir}`;
  $('#asp-dl').disabled = !sel.length;
}

function aspSelectMedia() {
  S.asp.items.forEach((it, i) => { if (it.media) S.asp.sel.add(i); });
  renderAspList();
}

async function aspDownload() {
  const files = [...S.asp.sel].map((i) => ({ name: S.asp.items[i].name, size: S.asp.items[i].size }));
  await flushSave();
  try {
    const setup = !!S.setup.fromAspera;
    S.setup.fromAspera = false;
    await api.post('/api/aspera/download', { remote_dir: S.asp.path, files, open: true, setup });
    closeModal(true);
    S.line = S.seg = S.clip = S.loadedClip = null;
    S.range = null;
    await refreshState();
    S.doneSig = '';
    await poll();
    toast(`Downloading ${files.length} file${files.length > 1 ? 's' : ''} from Aspera — each one is processed as soon as it lands`, 5000);
    if (setup) openSetup(false);
  } catch (e) { toast(`Download failed: ${e.message}`); }
}

function renderAspJobs() {
  const el = $('#asp-jobs');
  if (!el) return;
  const files = (S.state?.aspera_jobs || []).flatMap((j) => j.files.map((f) => ({ ...f, dir: j.remote_dir })));
  const active = files.filter((f) => f.status !== 'done' || !f.skipped).slice(-8);
  el.innerHTML = active.length ? `<div class="section" style="padding:8px 0 0;border:none"><h4>Transfers</h4>${active.map((f) =>
    `<div class="asp-job"><span class="nm">${esc(f.name)}</span><span class="stat ${f.status}">${f.status === 'error' ? `✕ ${esc(f.error || '')}`
      : f.status === 'done' ? '✓ done' : `<span class="pb"><i style="width:${Math.round((f.progress || 0) * 100)}%"></i></span> ${pct(f.progress)}`}</span></div>`).join('')}</div>` : '';
}

/* ---------------- misc ---------------- */

let toastTimer = null;
// opts: a duration in ms, or { kind: 'error' | 'info', ms, action: [label, fn] }. Errors stay until dismissed.
function toast(msg, opts = {}) {
  if (typeof opts === 'number') opts = { ms: opts };
  const { kind = 'info', action = null } = opts;
  const ms = opts.ms ?? (action ? 6000 : 3500);
  const t = $('#toast');
  t.className = kind === 'error' ? 'error' : '';
  t.setAttribute('role', kind === 'error' ? 'alert' : 'status');
  t.innerHTML = `<span class="msg"></span>${action ? '<button class="small act"></button>' : ''}<button class="small x" aria-label="Dismiss">✕</button>`;
  t.querySelector('.msg').textContent = msg;
  if (action) {
    const b = t.querySelector('.act');
    b.textContent = action[0];
    b.onclick = () => { hide(); action[1](); };
  }
  const hide = () => { clearTimeout(toastTimer); t.classList.add('hidden'); };
  t.querySelector('.x').onclick = hide;
  clearTimeout(toastTimer);
  if (kind !== 'error') toastTimer = setTimeout(hide, ms);
}

document.addEventListener('keydown', (e) => {
  if (!$('#modal').classList.contains('hidden')) { if (e.key === 'Escape') closeModal(); return; }
  if (e.target.matches('input, textarea, select, [contenteditable]')) return;
  const mod = e.metaKey || e.ctrlKey;
  const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  if (mod && k === 'z' && !e.altKey) { e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
  if (mod || e.altKey) return;
  // Space and Enter press a keyboard-focused button; after a mouse click they still play and pick.
  if ((k === ' ' || k === 'Enter') && e.target.matches('button, a, summary')) {
    if (e.target.matches(':focus-visible')) return;
    e.target.blur();
  }
  if (k === 'Escape') { if (!$('#toast').classList.contains('hidden') && $('#toast').classList.contains('error')) $('#toast').classList.add('hidden'); return; }
  const script = S.view === 'script';
  if (k === '?' || (k === '/' && e.shiftKey)) { e.preventDefault(); openShortcuts(); return; }
  if (k === 'v') { setView(script ? 'clips' : 'script'); return; }
  if (k === ' ') { e.preventDefault(); togglePlay(); return; }
  if (k === 'j') { shuttle(-1); return; }
  if (k === 'k') { pauseAll(); return; }
  if (k === 'l') { shuttle(1); return; }
  if (k === ',') { stepFrame(-1); return; }
  if (k === '.') { stepFrame(1); return; }
  if (k === 'ArrowUp') { e.preventDefault(); script ? moveLine(-1) : moveClip(-1); return; }
  if (k === 'ArrowDown') { e.preventDefault(); script ? moveLine(1) : moveClip(1); return; }
  if (k === 'ArrowLeft') { e.preventDefault(); script ? moveSeg(-1) : moveChunk(-1); return; }
  if (k === 'ArrowRight') { e.preventDefault(); script ? moveSeg(1) : moveChunk(1); return; }
  if (!script) { if (k === 'c') calibrate(e.shiftKey); return; }
  if (k === 'Enter') { e.preventDefault(); togglePick(S.segById[S.seg], S.settings.advance && !e.shiftKey); return; }
  if (k === 'p') { togglePick(S.segById[S.seg]); return; }
  if (k === 'n') { nextUnpicked(); return; }
  if (k === 'x') { toggleReject(S.segById[S.seg]); return; }
  if (k === 'r') { playSeg(S.segById[S.seg], true); return; }
  if (/^[1-9]$/.test(k)) { const s = lineSegs(S.line)[+k - 1]; if (s) selectSeg(s.id); }
});

document.querySelectorAll('.tabs button').forEach((b) => b.addEventListener('click', () => setView(b.dataset.view)));
$('#btn-open').addEventListener('click', () => openSetup(!inSetup()));
$('#btn-account').addEventListener('click', openAccount);
$('#btn-keys').addEventListener('click', openShortcuts);
$('#btn-aspera').addEventListener('click', openAspera);
$('#wave').addEventListener('click', togglePlay);
$('#tp-play').addEventListener('click', togglePlay);
$('#tp-rev').addEventListener('click', () => shuttle(-1));
$('#tp-ff').addEventListener('click', () => shuttle(1));
$('#tp-scrub').addEventListener('input', (e) => {
  T.scrubbing = true;
  if (T.dir) stopShuttle();
  if (S.range) S.range.free = true;
  video.currentTime = +e.target.value;
});
$('#tp-scrub').addEventListener('change', () => { T.scrubbing = false; });
video.addEventListener('ended', stopShuttle);
$('#btn-settings').addEventListener('click', openSettings);
$('#btn-export').addEventListener('click', openExport);
video.addEventListener('click', togglePlay);

(async function init() {
  await refreshState();
  S.doneSig = doneSignature();
  await refreshAnalysis();
  render();
  if (S.line != null) selectLine(S.line, false);
  else playerHint();
  requestAnimationFrame(tick);
  setInterval(poll, 1500);
  if (!S.state.folder) openSetup(true);
  else if (inSetup()) openSetup(false);
})();
