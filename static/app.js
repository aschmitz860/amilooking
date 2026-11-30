'use strict';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const median = (a) => { if (!a.length) return 0; const b = Float64Array.from(a).sort(); const m = b.length >> 1; return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2; };
const fmt = (t) => { if (t == null || isNaN(t)) return '–'; const m = Math.floor(t / 60); const s = t - m * 60; return `${m}:${s.toFixed(1).padStart(4, '0')}`; };
const pct = (x) => (x == null ? '–' : `${Math.round(x * 100)}%`);

const api = {
  async get(url) { const r = await fetch(url); if (!r.ok) throw new Error((await r.json()).detail || r.statusText); return r.json(); },
  async post(url, body) {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
    if (!r.ok) { let d = r.statusText; try { d = (await r.json()).detail || d; } catch {} throw new Error(d); }
    return r;
  },
};

const DEFAULTS = {
  split: 'sentence',
  thresh: 9, yScale: 1.6, yScaleModel: 1, smooth: 0.3, gapFill: 0.3, minLook: 0.5,
  preRoll: 0.15, postRoll: 0.3, minChunk: 1.5, partialBelow: 0.6,
  wEye: 50, wScript: 35, wFluency: 10, wRecency: 5,
  autoplay: true, showPartial: false, audioFps: 29.97, gazeSource: 'model',
};

const S = {
  state: null, A: null, settings: { ...DEFAULTS },
  view: 'script', line: null, seg: null, clip: null, chunk: null,
  looking: {}, dist: {}, auto: {}, segById: {}, byLine: {}, clipOrder: {},
  rejects: new Set(), range: null, loadedClip: null, doneSig: '',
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
      score *= Math.min(1, seg.coverage / 0.9);
      seg.score = Math.round(score * 100);
    });
    const ranked = [...segs].sort((a, b) => (S.rejects.has(a.id) - S.rejects.has(b.id)) || (b.score - a.score));
    ranked.forEach((s, i) => (s.rank = i + 1));
    S.byLine[line] = ranked;
  }
}

function lineSegs(lineIdx) {
  const all = S.byLine[lineIdx] || [];
  return S.settings.showPartial ? all : all.filter((s) => !s.partial || pickedId(lineIdx) === s.id);
}
const spokenLines = () => (S.A?.lines || []).filter((l) => !l.header && l.n > 0);
const lineByIdx = (i) => S.A?.lines[i];
const pickedId = (lineIdx) => S.state.picks?.[lineByIdx(lineIdx)?.key];
const scoreClass = (x) => (x >= 75 ? 'good' : x >= 50 ? 'mid' : 'bad');
const clipName = (id) => S.state.clips.find((c) => c.id === id)?.name || id;
const clipInfo = (id) => S.state.clips.find((c) => c.id === id);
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
  } catch (e) { console.warn(e); }
}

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
    toast(`Save failed: ${e.message} — will retry`, 5000);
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
  if (T.dir) { stopShuttle(); video.play().catch(() => {}); return; }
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
  else { T.dir = dir; T.speed = 2; }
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

function updateTransport() {
  const el = $('#transport');
  el.classList.toggle('off', !S.loadedClip);
  const playing = !video.paused && T.dir === 0;
  $('#tp-play').textContent = playing ? '❚❚' : '▶';
  $('#tp-rev').classList.toggle('on', T.dir < 0);
  $('#tp-ff').classList.toggle('on', T.dir > 0);
  $('#tp-speed').textContent = T.dir ? `${T.dir < 0 ? '−' : ''}${T.speed}×` : '';
  const dur = clipInfo(S.loadedClip)?.duration || video.duration || 0;
  $('#tp-time').textContent = S.loadedClip ? `${fmt(video.currentTime || 0)} / ${fmt(dur)}` : '–';
  const sc = $('#tp-scrub');
  if (!T.scrubbing && isFinite(video.duration)) { sc.max = video.duration; sc.value = video.currentTime || 0; }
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
  b.classList.remove('hidden', 'look', 'away', 'noface');
  if (v === 1) { b.classList.add('look'); b.innerHTML = `EYE CONTACT <small>${isNaN(d) ? '' : d.toFixed(0) + '°'}</small>`; }
  else if (v === 0) { b.classList.add('away'); b.innerHTML = `LOOKING AWAY <small>${isNaN(d) ? '' : d.toFixed(0) + '°'}</small>`; }
  else { b.classList.add('noface'); b.textContent = 'NO FACE'; }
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
    ctx.fillStyle = r.v === 1 ? '#3ddc84' : r.v === 0 ? '#ff5c5c' : '#4a4f58';
    const xa = x0 + ((t0 - a) / (b - a)) * W, xb = x0 + ((t1 - a) / (b - a)) * W;
    ctx.fillRect(xa, y, Math.max(1, xb - xa), h);
  }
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
  document.querySelectorAll('.tabs button').forEach((b) => b.classList.toggle('active', b.dataset.view === S.view));
  renderHeader();
  renderLeft();
  renderRight();
  renderDiff();
  renderKeys();
}

function renderHeader() {
  const st = S.state;
  $('#folder').textContent = st?.folder || '';
  $('#folder').title = st?.folder || '';
  const dl = (st?.aspera_jobs || []).flatMap((j) => j.files).filter((f) => f.status === 'running' || f.status === 'queued');
  const dlText = dl.length ? `Aspera: downloading ${dl.length} file${dl.length > 1 ? 's' : ''}${dl[0].status === 'running' ? ` (${dl[0].name} ${pct(dl[0].progress)})` : ''} · ` : '';
  if (!st?.folder) { $('#progress').textContent = dlText; return; }
  const clips = st.clips || [];
  const errs = clips.filter((c) => c.media.status === 'error' || c.asr.status === 'error');
  const busy = clips.filter((c) => c.media.status !== 'done' || c.asr.status !== 'done').filter((c) => !errs.includes(c));
  const parts = [];
  if (!clips.length) parts.push('No video files found in this folder');
  else if (!busy.length) parts.push(`${clips.length} clip${clips.length > 1 ? 's' : ''} ready`);
  else {
    parts.push(`Processing ${clips.length - busy.length}/${clips.length}`);
    const tr = clips.find((c) => c.asr.status === 'running');
    if (tr) parts.push(`transcribing ${tr.name} ${pct(tr.asr.progress)}`);
    const md = clips.find((c) => c.media.status === 'running');
    if (md) parts.push(`tracking gaze ${md.name} ${pct(md.media.progress)}`);
  }
  const rg = clips.filter((c) => c.regaze && (c.regaze.status === 'queued' || c.regaze.status === 'running'));
  if (rg.length) {
    const r = rg.find((c) => c.regaze.status === 'running');
    parts.push(`upgrading eye-contact analysis: ${rg.length} clip${rg.length > 1 ? 's' : ''} left${r ? ` (${r.name} ${pct(r.regaze.progress)})` : ''}`);
  }
  let html = esc(dlText + parts.join(' · '));
  const weak = [...new Set(clips.map((c) => c.model).filter((m) => m && m !== st.whisper_model))];
  if (weak.length) html += ` · <span class="warn-model" title="${esc(`Some transcripts were made with ${weak.join(', ')} because ${st.whisper_model} isn't downloaded. `
    + `Once it's downloaded, restart the tool and they're redone automatically. To download it, run:\n.venv/bin/python -c "from faster_whisper import WhisperModel; WhisperModel('${st.whisper_model}')"`)}">⚠ fallback model ${esc(weak.join(', '))}</span>`;
  if (errs.length) html += ` · <span class="err" title="${esc(errs.map((c) => `${c.name}: ${c.media.error || c.asr.error}`).join('\n'))}">${errs.length} failed</span>`;
  $('#progress').innerHTML = html;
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

function renderLines(head, el) {
  head.innerHTML = `<span class="grow">Script</span><button class="small" onclick="editScript()">Edit script</button>`;
  const lines = S.A?.lines || [];
  if (!lines.length) {
    el.innerHTML = `<div class="empty-note">Paste your script so takes can be matched to lines.<br><button onclick="editScript()">Add script</button></div>`;
    return;
  }
  let n = 0;
  el.innerHTML = lines.map((l) => {
    if (l.header) return `<div class="line-header">${esc(l.text)}</div>`;
    if (!l.n) return `<div class="line-header" style="text-transform:none;font-weight:400">${esc(l.text)}</div>`;
    n++;
    const segs = lineSegs(l.idx);
    const pid = pickedId(l.idx);
    const picked = pid && S.segById[pid];
    const best = segs.find((s) => !S.rejects.has(s.id));
    let chip = '';
    if (picked) chip = `<span class="chip picked">★ ${picked.score}</span>`;
    else if (best) chip = `<span class="chip ${scoreClass(best.score)}">${best.score}</span>`;
    return `<div class="line ${l.idx === S.line ? 'sel' : ''} ${segs.length ? '' : 'none'}" data-line="${l.idx}">
      <div class="ln">${n}</div><div class="lt">${esc(l.text)}</div>
      <div class="lm">${chip}<span>${segs.length || 'no'} take${segs.length === 1 ? '' : 's'}</span></div></div>`;
  }).join('');
  el.querySelectorAll('.line').forEach((d) => d.addEventListener('click', () => selectLine(+d.dataset.line)));
  el.querySelector('.line.sel')?.scrollIntoView({ block: 'nearest' });
}

function statHtml(label, s) {
  if (s.status === 'done') return `<span class="stat done">✓ ${label}</span>`;
  if (s.status === 'error') return `<span class="stat error" title="${esc(s.error || '')}">✕ ${label}</span>`;
  return `<span class="stat">${label} <span class="pb"><i style="width:${Math.round((s.progress || 0) * 100)}%"></i></span></span>`;
}

function renderClips(head, el) {
  head.innerHTML = `<span class="grow">Clips</span><span style="font-weight:400;color:var(--dim);font-size:12px">${S.state.clips.length}</span>`;
  el.innerHTML = S.state.clips.map((c) => {
    const eye = S.looking[c.id] && c.duration ? eyeFraction(c.id, 0, c.duration) : null;
    const takes = (S.A?.segments || []).filter((s) => s.clip === c.id && !s.partial).length;
    return `<div class="clip ${c.id === S.clip ? 'sel' : ''}" data-clip="${c.id}">
      <div class="cn" title="${esc(c.name)}">${esc(c.name)}</div>
      <div class="cm"><span>${fmt(c.duration)}</span>${c.has_video === false ? '<span>audio</span>' : ''}${c.remote ? '<span title="Downloaded from Aspera">Aspera</span>' : ''}${eye != null ? `<span>eye ${pct(eye)}</span>` : ''}${takes ? `<span>${takes} takes</span>` : ''}</div>
      <div class="cm">${statHtml('video', c.media)}${statHtml('transcript', c.asr)}</div></div>`;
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
  head.innerHTML = `<span class="grow">Takes${l ? ` · line ${spokenLines().findIndex((x) => x.idx === l.idx) + 1}` : ''}</span>
    ${nPartial ? `<label title="Show takes covering less than ${pct(S.settings.partialBelow)} of the line"><input type="checkbox" id="show-partial" ${S.settings.showPartial ? 'checked' : ''}> +${nPartial} partial</label>` : ''}`;
  $('#show-partial')?.addEventListener('change', (e) => { S.settings.showPartial = e.target.checked; saveState(['settings']); render(); });
  if (!l) { el.innerHTML = ''; return; }
  const segs = lineSegs(S.line);
  if (!segs.length) {
    const processing = S.state.clips.some((c) => c.asr.status !== 'done');
    el.innerHTML = `<div class="empty-note">${processing ? 'No takes found yet — still transcribing.' : 'No takes of this line were found.'}</div>`;
    return;
  }
  const pid = pickedId(S.line);
  el.innerHTML = segs.map((s, i) => {
    const missing = s.items.filter((x) => x.k === 'miss').length;
    const meta = [`${(s.end - s.start).toFixed(1)}s`];
    if (s.fillers) meta.push(`<span class="warn">${s.fillers} filler${s.fillers > 1 ? 's' : ''}</span>`);
    if (missing) meta.push(`<span class="warn">${missing} missing</span>`);
    if (s.subs + s.ins) meta.push(`<span class="warn">${s.subs + s.ins} changed</span>`);
    if (s.partial) meta.push('<span class="warn">partial</span>');
    const eyeColor = s.eye == null ? '#4a4f58' : s.eye >= 0.8 ? 'var(--look)' : s.eye >= 0.5 ? 'var(--warn)' : 'var(--away)';
    return `<div class="take ${s.id === S.seg ? 'sel' : ''} ${s.id === pid ? 'picked' : ''} ${S.rejects.has(s.id) ? 'rejected' : ''}" data-seg="${s.id}">
      <div class="take-top"><span class="tnum">${i < 9 ? `<kbd>${i + 1}</kbd> ` : ''}${s.partial ? 'Partial' : `Take ${s.attempt}`}</span>
        <span class="tclip" title="${esc(clipName(s.clip))}">${esc(clipName(s.clip))} @ ${fmt(s.start)}</span>
        <span class="score" style="color:var(--${scoreClass(s.score) === 'good' ? 'look' : scoreClass(s.score) === 'mid' ? 'warn' : 'away'})">${s.score}</span></div>
      <div class="bars">
        ${isAudio(s.clip) ? '' : `<div class="bar"><label>Eye</label><div class="track"><i style="width:${(s.eye ?? 0) * 100}%;background:${eyeColor}"></i></div><span>${pct(s.eye)}</span></div>`}
        <div class="bar"><label>Script</label><div class="track"><i style="width:${s.coverage * s.accuracy * 100}%;background:var(--accent)"></i></div><span>${pct(s.coverage * s.accuracy)}</span></div>
      </div>
      <canvas data-mini="${s.id}"></canvas>
      <div class="meta">${meta.join('<span>·</span>')}</div>
      <div class="actions"><button class="${s.id === pid ? 'on' : ''}" data-act="pick">${s.id === pid ? '★ Picked' : '☆ Pick'} <kbd>↵</kbd></button>
        <button data-act="reject">${S.rejects.has(s.id) ? 'Unreject' : 'Reject'} <kbd>X</kbd></button></div></div>`;
  }).join('');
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
  head.innerHTML = `<span class="grow">${c ? esc(c.name) : 'Clip'}</span>`;
  if (!c) { el.innerHTML = ''; return; }
  const source = `<div class="section"><h4>Source</h4><div class="src-path" title="${esc(c.path)}">${esc(c.path)}</div>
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
    <div class="section"><h4>Camera direction</h4>
      ${center ? `<div>${manual ? 'Calibrated manually' : 'Auto-detected'} (${center.cx.toFixed(1)}°, ${center.cy.toFixed(1)}°)</div>
      <div class="hint" style="color:var(--dim);font-size:12px;margin-top:4px">If eye contact looks wrong, pause on a frame where you're looking into the lens and calibrate.</div>
      <div class="row"><button class="small" onclick="calibrate(false)">Calibrate here <kbd>C</kbd></button>
        <button class="small" onclick="calibrate(true)">…for all clips <kbd>⇧C</kbd></button>
        ${manual ? '<button class="small" onclick="resetCalib()">Reset to auto</button>' : ''}</div>`
      : '<div style="color:var(--dim)">Waiting for gaze tracking…</div>'}
    </div>
    <div class="section"><h4>Eye-contact chunks ≥ ${S.settings.minChunk}s · ${chunks.length} · ${fmt(total)} total</h4>
      <div class="row"><button class="small" onclick="exportChunks()" ${chunks.length ? '' : 'disabled'}>Export chunks to Premiere</button></div></div>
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

const GAZE_COLORS = { 1: 'rgba(61,220,132,0.55)', 0: 'rgba(255,92,92,0.55)', '-1': 'rgba(74,79,88,0.6)' };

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
        const mark = c.pre ? `<i class="extra" title="said before this word: ${esc(c.pre.join(' '))}">+${c.pre.length}</i>` : '';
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
      <span class="lg"><i style="background:${GAZE_COLORS[1]}"></i>eye contact <i style="background:${GAZE_COLORS[0]}"></i>looking away <i style="background:${GAZE_COLORS[-1]}"></i>no face</span>
      <span class="seg"><button class="${align === 'words' ? 'on' : ''}" data-align="words">Line up words</button><button class="${align === 'time' ? 'on' : ''}" data-align="time">Line up time</button></span></div>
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
    el.innerHTML = `<div class="legend"><span class="sub">changed</span><span class="ins">extra</span><span class="fill">filler</span><span class="miss">missing</span></div>` +
      seg.items.map((it) => {
        if (it.k === 'miss') return `<span class="miss">${esc(it.w)}</span>`;
        const title = it.k === 'sub' ? ` title="script: ${esc(it.x)}"` : '';
        return `<span class="w ${it.k}" data-s="${it.s}" data-e="${it.e}"${title}>${esc(it.w)}</span>`;
      }).join(' ');
  } else {
    const words = S.A?.clips[S.clip]?.words;
    if (!words) { el.innerHTML = `<span style="color:var(--dim)">Transcript not ready yet.</span>`; return; }
    el.innerHTML = (isAudio(S.clip) ? '' : `<div class="legend"><span>Underline: green = eye contact, red = looking away</span></div>`) +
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

function renderKeys() {
  const k = S.view === 'script'
    ? [['↑↓', 'line'], ['←→', 'take'], ['1–9', 'jump to take'], ['Space', 'play'], ['J K L', 'reverse / pause / forward'], ['R', 'replay'], ['↵', 'pick'], ['X', 'reject'], ['Tab', 'clips view']]
    : [['↑↓', 'clip'], ['←→', 'chunk'], ['Space', 'play'], ['J K L', 'reverse / pause / forward'], ['C', 'calibrate here'], ['⇧C', 'calibrate all'], ['Tab', 'script view']];
  $('#keys').innerHTML = k.map(([a, b]) => `<span><kbd>${a}</kbd> ${b}</span>`).join('');
}

/* ---------------- actions ---------------- */

function selectLine(idx, autoplay = true) {
  S.line = idx;
  const segs = lineSegs(idx);
  const pid = pickedId(idx);
  const seg = segs.find((s) => s.id === pid) || segs.find((s) => !S.rejects.has(s.id)) || segs[0];
  S.seg = seg?.id || null;
  renderLeft(); renderRight(); renderDiff();
  if (seg) playSeg(seg, autoplay);
  else { S.range = null; video.pause(); }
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

function togglePick(seg) {
  if (!seg) return;
  const key = lineByIdx(seg.line).key;
  S.state.picks ||= {};
  if (S.state.picks[key] === seg.id) delete S.state.picks[key];
  else { S.state.picks[key] = seg.id; S.rejects.delete(seg.id); }
  S.seg = seg.id;
  saveState(['picks', 'rejects']);
  computeAll();
  renderLeft(); renderRight(); renderStack();
}

function toggleReject(seg) {
  if (!seg) return;
  if (S.rejects.has(seg.id)) S.rejects.delete(seg.id);
  else {
    S.rejects.add(seg.id);
    const key = lineByIdx(seg.line).key;
    if (S.state.picks?.[key] === seg.id) delete S.state.picks[key];
  }
  saveState(['picks', 'rejects']);
  computeAll();
  renderLeft(); renderRight(); renderStack();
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
  if (all) for (const cl of S.state.clips) S.state.calib[cl.id] = c;
  else S.state.calib[id] = c;
  saveState(['calib']);
  computeAll();
  render();
  toast(all ? 'Calibrated all clips to this frame' : 'Calibrated this clip to this frame');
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

/* ---------------- new review: video, then script, then open ---------------- */

S.setup = { active: false, files: [], draft: null };
const inSetup = () => S.state?.folder && S.state.started === false;

function openSetup(fresh = !inSetup()) {
  if (fresh) S.setup = { active: true, files: [], draft: S.setup.draft };
  else {
    S.setup.active = true;
    S.setup.files = (S.state.files || []).map((f) => `${S.state.folder.replace(/\/$/, '')}/${f}`);
  }
  const script = S.setup.draft ?? (fresh ? '' : S.state.script || '');
  modal(`<h3>New review</h3>
    <div class="steps">
      <div class="step" id="step-video"><div class="sn">1</div><div class="sb"><h4>Bring in your video</h4>
        <div class="row"><button onclick="setupFiles()">Choose video files…</button><button onclick="setupFolder()">Choose a folder…</button>
          <button onclick="setupAspera()">From Aspera…</button></div>
        <div id="setup-files" class="setup-files"></div></div></div>
      <div class="step" id="step-script"><div class="sn">2</div><div class="sb"><h4>Add your script</h4>
        <div class="row"><button onclick="setupLoadScript()">Load script file…</button><span class="hint">.txt, .docx, .rtf — or paste it below</span></div>
        <textarea id="script-text" spellcheck="false" placeholder="# Intro&#10;Paste your script here. Each sentence becomes a line you can pick a take for.&#10;Lines starting with # are section headers; [bracketed] text is treated as notes."></textarea>
        <label class="hint">Split into <select id="split-mode"><option value="sentence">sentences</option><option value="line">lines (one per line break)</option></select></label></div></div>
      <div class="step" id="step-open"><div class="sn">3</div><div class="sb"><h4>Open</h4>
        <div class="hint" id="setup-note"></div>
        <button class="primary" id="setup-open" onclick="setupOpen()">Open review</button></div></div>
    </div>`, () => { S.setup.draft = $('#script-text').value; S.setup.active = false; return true; });
  $('#script-text').value = script;
  $('#split-mode').value = S.settings.split;
  $('#script-text').addEventListener('input', renderSetup);
  renderSetup();
}

function renderSetup() {
  const el = $('#setup-files');
  if (!el || !S.setup.active) return;
  const clips = S.state?.folder && inSetup() ? S.state.clips || [] : [];
  el.innerHTML = clips.length ? clips.map((c) => `<div class="sf"><span class="nm" title="${esc(c.path)}">${c.has_video === false ? '🎙' : '🎬'} ${esc(c.name)}</span>
      <span class="dim">${c.duration ? fmt(c.duration) : ''}</span>
      <span class="dim">${c.media.status === 'done' ? '✓ ready' : c.media.status === 'error' ? `<span class="err">✕ ${esc(c.media.error || 'failed')}</span>` : `preparing ${pct(c.media.progress)}`}</span>
      ${S.setup.files.length ? `<button class="small x" title="Remove" data-path="${esc(c.path)}">✕</button>` : '<span></span>'}</div>`).join('')
    + `<div class="dim" style="margin-top:4px">${clips.length} file${clips.length > 1 ? 's' : ''} in ${esc(S.state.folder)}</div>`
    : '<div class="dim">No video yet.</div>';
  el.querySelectorAll('button[data-path]').forEach((b) => b.addEventListener('click', () => setupRemove(b.dataset.path)));
  const hasVideo = clips.length > 0, hasScript = !!$('#script-text').value.trim();
  $('#step-video').classList.toggle('done', hasVideo);
  $('#step-script').classList.toggle('done', hasScript);
  $('#step-script').classList.toggle('off', !hasVideo);
  $('#step-open').classList.toggle('off', !hasVideo);
  $('#setup-open').disabled = !hasVideo;
  $('#setup-note').textContent = !hasVideo ? 'Bring in video first.'
    : `Transcription runs on this Mac with faster-whisper and starts when you open${hasScript ? ', using your script for names and spellings' : ''}. Previews and eye tracking are already being prepared.`;
}

async function setupNew(body) {
  await flushSave();
  try {
    await api.post('/api/new', body);
  } catch (e) { return toast(e.message, 6000); }
  S.line = S.seg = S.clip = S.loadedClip = null;
  S.range = null;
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

async function setupRemove(path) {
  S.setup.files = S.setup.files.filter((f) => f !== path);
  if (!S.setup.files.length) return toast('Keep at least one file, or choose different ones');
  await setupNew({ files: S.setup.files });
}

function setupAspera() {
  S.setup.draft = $('#script-text').value;
  S.setup.fromAspera = true;
  closeModal(true);
  openAspera();
}

async function setupLoadScript() {
  try {
    const r = await (await api.post('/api/pick-script')).json();
    if (r.text == null) return;
    $('#script-text').value = r.text.trim();
    renderSetup();
    toast(`Loaded ${r.name}`);
  } catch (e) { toast(e.message, 6000); }
}

async function setupOpen() {
  const script = $('#script-text').value;
  if (!script.trim() && !confirm('Open without a script? You can still find eye-contact chunks in each clip, and add a script later.')) return;
  S.state.script = script;
  S.settings.split = $('#split-mode').value;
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
}

/* ---------------- modals ---------------- */

let modalGuard = null;
function modal(html, guard = null) {
  $('#modal-card').innerHTML = html;
  $('#modal').classList.remove('hidden');
  modalGuard = guard;
}
function closeModal(force) {
  if (!force && modalGuard && !modalGuard()) return;
  modalGuard = null;
  $('#modal').classList.add('hidden');
}
$('#modal').addEventListener('mousedown', (e) => { if (e.target.id === 'modal') closeModal(); });

function editScript() {
  if (!S.state?.folder) return toast('Open a folder first');
  modal(`<h3>Script</h3>
    <div class="hint">Paste your script. Each sentence becomes a line you can pick a take for.
      Lines starting with <code>#</code> are section headers; <code>[bracketed]</code> text is treated as notes, not speech.</div>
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
  if (lost.length) toast(`${lost.length} pick${lost.length > 1 ? 's' : ''} no longer match the script (${lost.join(', ')}) — pick again`, 8000);
}

const SETTINGS_FORM = [
  ['Eye contact detection'],
  ['thresh', 'Eye-contact tolerance (°)', 3, 25, 0.5],
  ['yScaleModel', 'Extra vertical tolerance (×)', 1, 3, 0.1],
  ['yScale', 'Extra vertical tolerance, face landmarks (×)', 1, 3, 0.1],
  ['smooth', 'Smoothing window (s)', 0, 1, 0.05],
  ['gapFill', 'Ignore glances shorter than (s)', 0, 1, 0.05],
  ['minLook', 'Ignore eye contact shorter than (s)', 0, 2, 0.1],
  ['minChunk', 'Min eye-contact chunk (s)', 0.5, 10, 0.5],
  ['Ranking weights'],
  ['wEye', 'Eye contact', 0, 100, 1],
  ['wScript', 'Script accuracy', 0, 100, 1],
  ['wFluency', 'No fillers / extra words', 0, 100, 1],
  ['wRecency', 'Later takes', 0, 100, 1],
  ['partialBelow', 'Partial take if coverage below', 0, 1, 0.05],
  ['Export'],
  ['preRoll', 'Handle before take (s)', 0, 1.5, 0.05],
  ['postRoll', 'Handle after take (s)', 0, 1.5, 0.05],
];

function openSettings() {
  modal(`<h3>Settings</h3><div class="form">${SETTINGS_FORM.map((f) => f.length === 1 ? `<h5>${f[0]}</h5>`
    : `<label for="set-${f[0]}">${f[1]}</label><input type="range" id="set-${f[0]}" data-k="${f[0]}" min="${f[2]}" max="${f[3]}" step="${f[4]}" value="${S.settings[f[0]]}"><output>${S.settings[f[0]]}</output>`).join('')}</div>
    <div class="checks"><label><input type="checkbox" id="set-autoplay" ${S.settings.autoplay ? 'checked' : ''}> Auto-play takes when selected</label>
      <label>Gaze source <select id="set-gazesrc"><option value="model">Gaze model (recommended)</option><option value="landmarks">Face landmarks (older)</option></select></label></div>
    <div class="foot"><button onclick="resetSettings()">Reset to defaults</button><span class="grow"></span><button class="primary" onclick="closeModal()">Done</button></div>`);
  let t = null;
  document.querySelectorAll('.form input[type=range]').forEach((inp) => inp.addEventListener('input', () => {
    S.settings[inp.dataset.k] = +inp.value;
    inp.nextElementSibling.textContent = inp.value;
    clearTimeout(t);
    t = setTimeout(() => { computeAll(); render(); saveState(['settings']); }, 120);
  }));
  $('#set-autoplay').addEventListener('change', (e) => { S.settings.autoplay = e.target.checked; saveState(['settings']); });
  $('#set-gazesrc').value = S.settings.gazeSource;
  $('#set-gazesrc').addEventListener('change', (e) => { S.settings.gazeSource = e.target.value; computeAll(); render(); saveState(['settings']); });
}

function resetSettings() {
  S.settings = { ...DEFAULTS, split: S.settings.split };
  saveState(['settings']);
  computeAll(); render(); openSettings();
}

/* ---------------- export ---------------- */

const FPS_CHOICES = [23.976, 24, 25, 29.97, 30, 50, 59.94, 60];

function openExport() {
  if (!S.A?.segments.length) return toast('No takes to export yet');
  const ls = spokenLines();
  const picked = ls.filter((l) => S.state.picks?.[l.key] && S.segById[S.state.picks[l.key]]).length;
  const anyAudio = S.state.clips.some((c) => c.has_video === false);
  modal(`<h3>Export</h3>
    <div class="hint">${picked} of ${ls.length} lines have a picked take.<br>
      <b>Premiere XML</b> builds a sequence that links to the files on this computer (Aspera files link to their downloaded copies) —
      in Premiere use <b>File › Import</b> and pick the .xml. If Premiere runs on another machine, copy the media there and use <i>Link Media</i>.<br>
      <b>Shot list</b> gives every pick with source timecode, Aspera path, and transcript, as CSV and as a printable page.</div>
    <div class="form" style="grid-template-columns:150px 1fr">
      <label>Sequence name</label><input id="exp-name" value="${esc(defaultSeqName())}">
      <label title="Used when the sequence has no video, and for audio-file timecode">Frame rate${anyAudio ? ' (for audio files)' : ''}</label>
      <select id="exp-fps">${FPS_CHOICES.map((f) => `<option value="${f}" ${f === S.settings.audioFps ? 'selected' : ''}>${f}</option>`).join('')}</select>
    </div>
    <div class="checks">
      <label><input type="checkbox" id="exp-fill" checked> Fill lines without a pick using the top-ranked take</label>
      <label><input type="checkbox" id="exp-look" checked> Add markers where I look away (B-roll / cut points)</label>
      <label><input type="checkbox" id="exp-lines" checked> Add a marker at each script line</label>
    </div>
    <div class="foot"><button onclick="doShotList('csv')">Shot list CSV</button><button onclick="doShotList('html')">Printable shot list</button>
      <span class="grow"></span><button onclick="closeModal()">Cancel</button>
      <button onclick="doSendToPremiere()" title="Build the cut in Premiere from the amilooking panel (Window › UXP Plugins › amilooking)">Send to Premiere</button>
      <button class="primary" onclick="doExport()">Premiere XML</button></div>`);
  $('#exp-fps').addEventListener('change', (e) => { S.settings.audioFps = +e.target.value; saveState(['settings']); });
}

function tcFrames(frames, fps) {
  const base = Math.round(fps);
  const f = frames % base, s = Math.floor(frames / base) % 60, m = Math.floor(frames / base / 60) % 60, h = Math.floor(frames / base / 3600);
  return [h, m, s, f].map((x) => String(x).padStart(2, '0')).join(':');
}
const tcString = (sec, fps) => tcFrames(Math.round((sec || 0) * Math.round(fps)), fps);

function sourceTC(clipId, t) {
  const c = clipInfo(clipId);
  const fps = c?.fps || S.settings.audioFps;
  const base = Math.round(fps);
  if (!c?.timecode && c?.tc_seconds != null) return tcFrames(Math.round((c.tc_seconds + t) * base), fps);
  let start = 0;
  if (c?.timecode) {
    const p = c.timecode.split(/[:;]/).map(Number);
    if (p.length === 4 && p.every((x) => !isNaN(x))) start = ((p[0] * 60 + p[1]) * 60 + p[2]) * base + p[3];
  }
  return tcFrames(start + Math.round(t * fps), fps);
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
      file: c ? c.name.split('/').pop() : '', local: c?.path || '', aspera: c?.remote?.remote || '',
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
<h1>${esc(name)}</h1><p>${esc(S.state.folder)} · ${new Date().toLocaleString()} · ${rows.length} lines</p>
<table><tr>${cols.map((c) => `<th>${c[1]}</th>`).join('')}</tr>
${rows.map((r) => `<tr class="${r.file ? '' : 'none'}">${cols.map((c) => `<td class="${c[0].startsWith('tc') ? 'tc' : ''}">${esc(r[c[0]] ?? '')}</td>`).join('')}</tr>`).join('\n')}
</table>`;
  }
  try {
    const r = await api.post('/api/shotlist', { name, kind, content });
    const blob = new Blob([content], { type: kind === 'csv' ? 'text/csv' : 'text/html' });
    const url = URL.createObjectURL(blob);
    if (kind === 'html') window.open(url, '_blank');
    else { const a = document.createElement('a'); a.href = url; a.download = `${name}.csv`; a.click(); }
    toast(`Shot list saved to ${r.headers.get('X-Saved-To')}`, 6000);
  } catch (e) { toast(`Shot list failed: ${e.message}`); }
}

function defaultSeqName() {
  const f = (S.state.folder || '').split('/').filter(Boolean).pop() || 'amilooking';
  return `${f} selects`;
}

function buildScriptRanges(fill, lookMarkers, lineMarkers) {
  const st = S.settings;
  const picks = [];
  let missing = 0;
  spokenLines().forEach((l, n) => {
    let seg = S.segById[S.state.picks?.[l.key]];
    if (!seg && fill) seg = (S.byLine[l.idx] || []).find((s) => !S.rejects.has(s.id) && !s.partial);
    if (!seg) { missing++; return; }
    picks.push({ seg, line: l, n: n + 1 });
  });
  const ranges = [];
  for (const p of picks) {
    const start = Math.max(0, p.seg.start - st.preRoll), end = p.seg.end + st.postRoll;
    const prev = ranges[ranges.length - 1];
    const lm = { start: p.seg.start, name: `L${p.n}: ${p.line.text.slice(0, 60)}`, comment: p.line.text };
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
    toast(`Sent ${r.count} clip${r.count > 1 ? 's' : ''} to Premiere — click Build in the amilooking panel`
      + (missing ? ` · ${missing} line${missing > 1 ? 's' : ''} skipped (no take)` : ''), 6000);
  } catch (e) { toast(`Send failed: ${e.message}`); }
}

async function exportChunks() {
  const chunks = clipChunks(S.clip);
  const ranges = chunks.map((r) => ({ clip: S.clip, start: Math.max(0, r.start - 0.1), end: r.end + 0.1, markers: [] }));
  const base = (clipName(S.clip).split('/').pop() || 'clip').replace(/\.[^.]+$/, '');
  await download(`${base} eye contact`, ranges, '');
}

async function download(name, ranges, note) {
  try {
    const r = await api.post('/api/export', { name, ranges, seq_fps: S.settings.audioFps });
    const blob = await r.blob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${name}.xml`;
    a.click();
    URL.revokeObjectURL(a.href);
    toast(`Exported ${ranges.length} clip${ranges.length > 1 ? 's' : ''}. Also saved to ${r.headers.get('X-Saved-To')}${note ? ` · ${note}` : ''}`, 6000);
  } catch (e) { toast(`Export failed: ${e.message}`); }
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
      <label>Aspera URL</label><input id="asp-url" value="${esc(st.url)}">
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
function toast(msg, ms = 3000) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), ms);
}

document.addEventListener('keydown', (e) => {
  if (!$('#modal').classList.contains('hidden')) { if (e.key === 'Escape') closeModal(); return; }
  if (e.target.matches('input, textarea, select') || e.metaKey || e.ctrlKey || e.altKey) return;
  const k = e.key;
  const script = S.view === 'script';
  if (k === 'Tab') { e.preventDefault(); setView(script ? 'clips' : 'script'); return; }
  if (k === ' ') { e.preventDefault(); togglePlay(); return; }
  if (k === 'j' || k === 'J') { shuttle(-1); return; }
  if (k === 'k' || k === 'K') { pauseAll(); return; }
  if (k === 'l' || k === 'L') { shuttle(1); return; }
  if (k === 'ArrowUp') { e.preventDefault(); script ? moveLine(-1) : moveClip(-1); return; }
  if (k === 'ArrowDown') { e.preventDefault(); script ? moveLine(1) : moveClip(1); return; }
  if (k === 'ArrowLeft') { e.preventDefault(); script ? moveSeg(-1) : moveChunk(-1); return; }
  if (k === 'ArrowRight') { e.preventDefault(); script ? moveSeg(1) : moveChunk(1); return; }
  if (k === 'c' || k === 'C') { calibrate(e.shiftKey); return; }
  if (!script) return;
  if (k === 'Enter' || k === 'p') { togglePick(S.segById[S.seg]); return; }
  if (k === 'x') { toggleReject(S.segById[S.seg]); return; }
  if (k === 'r') { playSeg(S.segById[S.seg], true); return; }
  if (/^[1-9]$/.test(k)) { const s = lineSegs(S.line)[+k - 1]; if (s) selectSeg(s.id); }
});

document.querySelectorAll('.tabs button').forEach((b) => b.addEventListener('click', () => setView(b.dataset.view)));
$('#btn-open').addEventListener('click', () => openSetup(!inSetup()));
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
  requestAnimationFrame(tick);
  setInterval(poll, 1500);
  if (!S.state.folder) openSetup(true);
  else if (inSetup()) openSetup(false);
})();
