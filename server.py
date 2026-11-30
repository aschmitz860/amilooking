import argparse
import hashlib
import json
import os
import queue
import socket
import subprocess
import threading
import time
import traceback
import webbrowser
from datetime import datetime
from pathlib import Path

import uvicorn
from fastapi import Body, FastAPI, HTTPException
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles

import align
import aspera
import media
import premiere
import transcribe
from gaze import GazeTracker

ROOT = Path(__file__).parent
DATA_DIRNAME = ".amilooking"
GAZE_FPS = 10.0
BEST_MODEL = transcribe.best_available()


def _gaze_engine() -> str:
    try:
        import gazenet
        import onnxruntime  # noqa: F401
        gazenet.ensure_model()
        return gazenet.NAME
    except Exception as e:
        print(f"gaze model unavailable, using landmarks only: {e}")
        return "landmarks"


GAZE_ENGINE = _gaze_engine()


def _write_json(path: Path, data):
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, separators=(",", ":")))
    tmp.replace(path)


class Clip:
    def __init__(self, path: Path, folder: Path, data: Path):
        st = path.stat()
        self.path = path
        self.name = str(path.relative_to(folder))
        self.mtime = st.st_mtime
        self.id = hashlib.sha1(f"{self.name}|{st.st_size}|{st.st_mtime_ns}".encode()).hexdigest()[:12]
        self.dir = data / "cache" / self.id
        self.dir.mkdir(parents=True, exist_ok=True)
        self.lock = threading.Lock()
        self._info = None
        self._gaze = None
        self._transcript = None
        self._wave = None
        self.remote = None
        self.asr_queued = False
        self.media = {"status": "done" if self.wave_path.exists() and self.proxy_path.exists() else "queued", "progress": 0}
        # Re-analysis of gaze for clips whose preview is already built, when the gaze engine has changed.
        self.regaze = {"status": "queued" if self.media["status"] == "done" and self._gaze_outdated() else "done", "progress": 0}
        self.asr = {"status": "done" if self.transcript_path.exists() and not self._transcript_outdated() else "queued",
                    "progress": 0}

    probe_path = property(lambda self: self.dir / "probe.json")
    proxy_path = property(lambda self: self.dir / "proxy.mp4")
    gaze_path = property(lambda self: self.dir / "gaze.json")
    wave_path = property(lambda self: self.dir / "waveform.json")
    transcript_path = property(lambda self: self.dir / "transcript.json")

    def info(self) -> dict:
        with self.lock:
            if self._info is None:
                if self.probe_path.exists():
                    self._info = json.loads(self.probe_path.read_text())
                else:
                    self._info = media.probe(self.path)
                    _write_json(self.probe_path, self._info)
        return self._info

    def gaze(self):
        if self._gaze is None and self.gaze_path.exists():
            self._gaze = json.loads(self.gaze_path.read_text())
        return self._gaze

    def _gaze_outdated(self) -> bool:
        try:
            if not json.loads(self.probe_path.read_text()).get("has_video", True):
                return False
        except Exception:
            pass
        try:
            return self.gaze().get("engine") != GAZE_ENGINE
        except Exception:
            return True

    def transcript(self):
        if self._transcript is None and self.transcript_path.exists():
            self._transcript = json.loads(self.transcript_path.read_text())
        return self._transcript

    def _transcript_outdated(self) -> bool:
        try:
            t = self.transcript()
            used = t.get("model")
        except Exception:
            return True
        if used and t.get("pipeline", 1) < transcribe.PIPELINE_VERSION:
            return True
        if not used or not BEST_MODEL:
            return False
        order = [transcribe.MODEL_NAME, *transcribe.FALLBACKS]
        return used not in order or order.index(used) > order.index(BEST_MODEL)

    def wave(self):
        if self._wave is None and self.wave_path.exists():
            self._wave = json.loads(self.wave_path.read_text())
        return self._wave

    def summary(self) -> dict:
        info = self._info or {}
        return {"id": self.id, "name": self.name, "duration": info.get("duration"), "fps": info.get("fps"),
                "width": info.get("width"), "height": info.get("height"), "has_video": info.get("has_video", True),
                "timecode": info.get("timecode"), "tc_seconds": info.get("tc_seconds"),
                "path": str(self.path), "remote": self.remote, "media": self.media, "asr": self.asr, "regaze": self.regaze,
                "model": (self.transcript() or {}).get("model")}


class Project:
    def __init__(self, folder: Path, files: list[str] | None = None, setup: bool = False):
        self.folder = folder
        self.data = folder / DATA_DIRNAME
        (self.data / "cache").mkdir(parents=True, exist_ok=True)
        self.state_path = self.data / "project.json"
        # files: relative paths when the user picked individual files rather than a whole folder.
        # started: False while the setup flow is still waiting for a script, so transcription can use it.
        self.state = {"script": "", "picks": {}, "rejects": [], "calib": {}, "settings": {}, "files": [], "started": True}
        if self.state_path.exists():
            self.state.update(json.loads(self.state_path.read_text()))
        if files is not None:
            self.state["files"] = sorted({str(Path(f).resolve().relative_to(folder)) for f in files})
        if setup:
            self.state["started"] = False
        self.clips: dict[str, Clip] = {}
        self.align_cache: dict[tuple, list] = {}
        self.sizes: dict[Path, int] = {}
        self.lock = threading.Lock()
        if files is not None or setup:
            self.save()
        self.rescan()

    def rescan(self, wait_stable: bool = False) -> list[Clip]:
        """Picks up files added since the last scan; returns the new clips. With wait_stable, a new file is only
        taken once its size is unchanged since the previous scan, so files still being copied are skipped."""
        with self.lock:
            known = {c.path for c in self.clips.values()}
            if self.state.get("files"):
                candidates = [self.folder / f for f in self.state["files"]]
            else:
                candidates = [p for p in self.folder.rglob("*")
                              if not any(part.startswith(".") for part in p.relative_to(self.folder).parts)]
            paths = [p for p in candidates if p.is_file() and p.suffix.lower() in media.MEDIA_EXTS and p not in known]
            if wait_stable:
                sizes = {p: p.stat().st_size for p in paths}
                paths = [p for p in paths if self.sizes.get(p) == sizes[p]]
                self.sizes = sizes
            new = [Clip(p, self.folder, self.data) for p in paths]
            manifest = aspera.read_manifest(self.folder)
            clips = list(self.clips.values()) + new
            for c in clips:
                c.remote = manifest.get(c.name)
            clips.sort(key=lambda c: (c.mtime, c.name))
            self.clips = {c.id: c for c in clips}
        return new

    def save(self):
        with self.lock:
            _write_json(self.state_path, self.state)


PROJECT: Project | None = None
media_q: queue.Queue = queue.Queue()
asr_q: queue.Queue = queue.Queue()


def open_project(folder: str, files: list[str] | None = None, setup: bool = False):
    """`files` limits the project to those files (absolute paths inside `folder`). `setup` holds transcription
    until /api/start, so it can use a script added in the meantime; gaze and previews start right away."""
    global PROJECT
    path = Path(folder).expanduser().resolve()
    if not path.is_dir():
        raise HTTPException(400, f"Not a folder: {path}")
    proj = Project(path, files, setup)
    PROJECT = proj
    _enqueue(proj, proj.clips.values())
    return proj


def _enqueue(proj: Project, clips):
    for c in clips:
        if c.media["status"] != "done" or c.regaze["status"] == "queued":
            media_q.put((proj, c))
        else:
            try:
                c.info()
            except Exception:
                pass
        if c.asr["status"] != "done" and proj.state.get("started", True) and not c.asr_queued:
            c.asr_queued = True
            asr_q.put((proj, c))


def _on_aspera_file(local_dir: Path):
    p = PROJECT
    if p is not None and p.folder == local_dir.resolve():
        _enqueue(p, p.rescan())


def watch_worker():
    """Whole-folder projects pick up files that appear later, e.g. downloads from the Aspera app."""
    while True:
        time.sleep(5)
        p = PROJECT
        if p is None or p.state.get("files"):
            continue
        try:
            _enqueue(p, p.rescan(wait_stable=True))
        except Exception:
            traceback.print_exc()


def _regaze(c: Clip):
    """The old gaze.json stays in use until the new one is complete."""
    try:
        c.regaze.update(status="running", progress=0)
        info = c.info()
        tracker = GazeTracker()
        try:
            media.frames(c.path, info, GAZE_FPS, lambda rgb, t, w, h: tracker.add(rgb, t, w, h),
                         lambda p: c.regaze.update(progress=round(p, 3)))
        finally:
            tracker.close()
        _write_json(c.gaze_path, tracker.result(GAZE_FPS))
        c._gaze = None
        c.regaze.update(status="done", progress=1)
    except Exception as e:
        traceback.print_exc()
        c.regaze.update(status="error", error=str(e))


def media_worker():
    while True:
        proj, c = media_q.get()
        if proj is not PROJECT:
            continue
        if c.wave_path.exists() and c.proxy_path.exists():
            c.media.update(status="done", progress=1)
            if c.regaze["status"] == "queued":
                _regaze(c)
            continue
        try:
            c.media.update(status="running", progress=0)
            info = c.info()
            if info.get("has_video", True):
                tracker = GazeTracker()
                snapshot_every = int(GAZE_FPS * 60)

                def on_frame(rgb, t, w, h):
                    tracker.add(rgb, t, w, h)
                    if len(tracker.st) % snapshot_every == 0:
                        _write_json(c.gaze_path, tracker.result(GAZE_FPS))
                        c._gaze = None

                def on_progress(p):
                    # the proxy's last fragment trails the gaze frames by a couple of seconds
                    c.media.update(progress=round(p * 0.9, 3), ready_s=max(0.0, round(len(tracker.st) / GAZE_FPS - 3, 1)))

                try:
                    media.decode(c.path, info, c.proxy_path, GAZE_FPS, on_frame, on_progress)
                finally:
                    tracker.close()
                _write_json(c.gaze_path, tracker.result(GAZE_FPS))
                c._gaze = None
            else:
                media.audio_proxy(c.path, c.proxy_path)
                c.media.update(progress=0.5)
            wave = media.waveform(c.path) if info["has_audio"] else {"rate": 50, "peaks": []}
            _write_json(c.wave_path, wave)
            c._wave = None
            c.media.update(status="done", progress=1)
        except Exception as e:
            traceback.print_exc()
            c.media.update(status="error", error=str(e))


def asr_worker():
    while True:
        proj, c = asr_q.get()
        c.asr_queued = False
        if proj is not PROJECT:
            continue
        c._transcript = None
        if c.transcript_path.exists() and not c._transcript_outdated():
            c.asr.update(status="done", progress=1)
            continue
        try:
            c.asr.update(status="running", progress=0)
            info = c.info()
            if not info["has_audio"]:
                result = {"model": None, "language": None, "words": []}
            else:
                result = transcribe.transcribe(c.path, info["duration"], proj.state.get("script", ""),
                                               lambda p: c.asr.update(progress=round(p, 3)))
            _write_json(c.transcript_path, result)
            c._transcript = None
            c.asr.update(status="done", progress=1)
        except Exception as e:
            traceback.print_exc()
            c.asr.update(status="error", error=str(e))


app = FastAPI()


def _project() -> Project:
    if PROJECT is None:
        raise HTTPException(409, "No folder open")
    return PROJECT


@app.get("/api/state")
def get_state():
    p = PROJECT
    jobs = aspera.jobs_summary()
    if p is None:
        return {"folder": None, "aspera_jobs": jobs}
    return {"folder": str(p.folder), "clips": [c.summary() for c in p.clips.values()], **p.state,
            "whisper_model": transcribe.MODEL_NAME, "whisper_best": BEST_MODEL, "aspera_jobs": jobs}


@app.post("/api/open")
def post_open(body: dict = Body(...)):
    open_project(body["folder"])
    return get_state()


@app.post("/api/pick-folder")
def pick_folder():
    r = subprocess.run(["osascript", "-e", 'POSIX path of (choose folder with prompt "Choose your clips folder")'],
                       capture_output=True, text=True)
    if r.returncode != 0:
        return {"folder": None}
    return {"folder": r.stdout.strip()}


def _choose_files(prompt: str, types: list[str], multiple: bool) -> list[str]:
    script = (f'set fs to choose file with prompt "{prompt}" of type {{{", ".join(json.dumps(t) for t in types)}}}'
              f'{" with multiple selections allowed" if multiple else ""}\n'
              'if class of fs is not list then set fs to {fs}\n'
              'set out to ""\nrepeat with f in fs\nset out to out & POSIX path of f & linefeed\nend repeat\nreturn out')
    r = subprocess.run(["osascript", "-e", script], capture_output=True, text=True)
    return [l for l in r.stdout.splitlines() if l.strip()] if r.returncode == 0 else []


@app.post("/api/pick-files")
def pick_files():
    return {"files": _choose_files("Choose your video or voiceover files", ["public.movie", "public.audio"], True)}


@app.post("/api/new")
def post_new(body: dict = Body(...)):
    """Starts the setup flow from picked files or a folder. Transcription waits for /api/start."""
    files = [str(Path(f).expanduser().resolve()) for f in body.get("files") or []]
    if files:
        folder = Path(os.path.commonpath([str(Path(f).parent) for f in files]))
        if folder in (Path.home(), Path("/")):
            raise HTTPException(400, "Pick files from one folder, or from folders that share a parent project folder")
        open_project(str(folder), files, setup=True)
    elif body.get("folder"):
        open_project(body["folder"], [], setup=True)
    else:
        raise HTTPException(400, "No files or folder")
    return get_state()


@app.post("/api/pick-script")
def pick_script():
    """Reads a script file. Word, RTF and other formats go through macOS textutil."""
    picked = _choose_files("Choose your script", ["public.plain-text", "public.rtf", "org.openxmlformats.wordprocessingml.document",
                                                  "com.microsoft.word.doc", "org.oasis-open.opendocument.text", "public.html"], False)
    if not picked:
        return {"text": None}
    path = Path(picked[0])
    if path.suffix.lower() in (".txt", ".md", ".fountain", ""):
        text = path.read_text(errors="replace")
    else:
        r = subprocess.run(["textutil", "-convert", "txt", "-stdout", str(path)], capture_output=True, text=True)
        if r.returncode != 0:
            raise HTTPException(400, f"Couldn't read {path.name}: {r.stderr.strip()}")
        text = r.stdout
    return {"text": text.replace("\r\n", "\n").replace("\u2028", "\n"), "name": path.name}


@app.post("/api/start")
def post_start():
    p = _project()
    p.state["started"] = True
    p.save()
    _enqueue(p, p.clips.values())
    return get_state()


@app.post("/api/state")
def post_state(body: dict = Body(...)):
    p = _project()
    for k in ("script", "picks", "rejects", "calib", "settings"):
        if k in body:
            p.state[k] = body[k]
    p.save()
    return {"ok": True}


@app.get("/api/analysis")
def analysis(split: str = "sentence"):
    p = _project()
    lines = align.split_script(p.state.get("script", ""), split)
    script_hash = hashlib.sha1(json.dumps([l["tokens"] for l in lines]).encode()).hexdigest()
    segments, clips = [], {}
    for c in p.clips.values():
        t = c.transcript()
        g = c.gaze()
        if t is not None and lines:
            key = (c.id, script_hash)
            if key not in p.align_cache:
                p.align_cache[key] = align.align(t["words"], lines, c.id)
            segments.extend(p.align_cache[key])
        clips[c.id] = {"gaze": g, "words": t["words"] if t else None, "wave": c.wave()}
    return {"lines": [{k: l[k] for k in ("idx", "text", "header", "key", "tokens")} | {"n": len(l["tokens"])} for l in lines],
            "segments": segments, "clips": clips}


@app.post("/api/export")
def export(body: dict = Body(...)):
    p = _project()
    ranges = [r for r in body["ranges"] if r["clip"] in p.clips]
    if not ranges:
        raise HTTPException(400, "Nothing to export")
    clips = {cid: {"path": c.path, "name": c.path.name, "info": c.info()} for cid, c in p.clips.items()}
    name = body.get("name") or f"amilooking {datetime.now():%Y-%m-%d %H%M}"
    xml = premiere.build(name, ranges, clips, float(body.get("seq_fps") or 29.97))
    return _save_export(p, name, ".xml", xml, "application/xml")


TICKS_PER_SECOND = 254016000000


def _frame_ticks(fps: float) -> int:
    tb, ntsc = premiere.rate_of(fps)
    return TICKS_PER_SECOND * 1001 // (tb * 1000) if ntsc else round(TICKS_PER_SECOND / fps)


@app.post("/api/premiere/send")
def premiere_send(body: dict = Body(...)):
    """Queues a cut for the Premiere panel, which builds it with the Premiere API instead of an XML import."""
    p = _project()
    audio_fps = float(body.get("seq_fps") or 29.97)
    ranges = []
    for r in body["ranges"]:
        c = p.clips.get(r["clip"])
        if c is None:
            continue
        info = c.info()
        fps = info["fps"] if info.get("has_video", True) else audio_fps
        ranges.append({"path": str(c.path), "name": c.path.name, "start": r["start"],
                       "end": min(r["end"], info["duration"]), "markers": r.get("markers", []),
                       "has_video": info.get("has_video", True), "has_audio": info["has_audio"],
                       "fps": fps, "frame_ticks": _frame_ticks(fps)})
    if not ranges:
        raise HTTPException(400, "Nothing to send")
    job = {"id": f"{time.time():.3f}", "name": body.get("name") or "amilooking selects",
           "created": datetime.now().isoformat(timespec="seconds"), "folder": str(p.folder), "ranges": ranges}
    _write_json(p.data / "premiere_job.json", job)
    return {"id": job["id"], "count": len(ranges)}


@app.get("/api/premiere/job")
def premiere_job():
    path = _project().data / "premiere_job.json"
    if not path.exists():
        raise HTTPException(404, "Nothing sent to Premiere yet")
    return json.loads(path.read_text())


@app.post("/api/shotlist")
def shotlist(body: dict = Body(...)):
    """Saves a shot list the browser built; `kind` is csv or html."""
    p = _project()
    kind = body.get("kind", "csv")
    return _save_export(p, body.get("name") or "shot list", f".{kind}", body["content"],
                        "text/csv" if kind == "csv" else "text/html")


def _save_export(p: Project, name: str, ext: str, content: str, media_type: str) -> Response:
    out_dir = p.data / "exports"
    out_dir.mkdir(exist_ok=True)
    safe = "".join(ch if ch.isalnum() or ch in " -_." else "_" for ch in name).strip() or "export"
    path = out_dir / f"{safe}{ext}"
    path.write_text(content)
    return Response(content, media_type=media_type,
                    headers={"Content-Disposition": f'attachment; filename="{safe}{ext}"', "X-Saved-To": str(path)})


@app.get("/api/aspera/status")
def aspera_status():
    cfg = aspera.load_config()
    return {"ascli": aspera.find_ascli() is not None, "url": cfg["url"], "username": cfg["username"],
            "workspace": cfg.get("workspace", ""), "local_root": cfg["local_root"],
            "client_id": cfg.get("client_id", ""), "has_client_secret": bool(cfg.get("client_secret")),
            "public_key": aspera.public_key()}


@app.post("/api/aspera/setup")
def aspera_setup(body: dict = Body(...)):
    cfg = aspera.load_config()
    if "url" in body:
        cfg["url"] = aspera.normalize_url(body["url"])
    for k in ("username", "workspace", "local_root", "client_id"):
        if k in body:
            cfg[k] = body[k].strip()
    if body.get("client_secret", "").strip():
        cfg["client_secret"] = body["client_secret"].strip()
    if not cfg.get("client_id"):
        cfg.pop("client_secret", None)
    aspera.save_config(cfg)
    aspera.ensure_key()
    return aspera_status()


@app.post("/api/aspera/test")
def aspera_test():
    try:
        me = aspera.profile()
    except aspera.AsperaError as e:
        raise HTTPException(400, str(e))
    return {"name": me.get("name"), "email": me.get("email")}


@app.get("/api/aspera/browse")
def aspera_browse(path: str = "/"):
    try:
        items = aspera.browse(path)
    except aspera.AsperaError as e:
        raise HTTPException(400, str(e))
    for i in items:
        ext = Path(i["name"] or "").suffix.lower()
        i["media"] = i["type"] != "folder" and ext in media.MEDIA_EXTS
    local = aspera.local_dir_for(path)
    downloaded = set(aspera.read_manifest(local)) | ({f.name for f in local.iterdir()} if local.is_dir() else set())
    for i in items:
        i["local"] = i["name"] in downloaded
    return {"path": path, "local_dir": str(local), "items": items}


@app.post("/api/aspera/download")
def aspera_download(body: dict = Body(...)):
    files = [f for f in body["files"] if f.get("name")]
    if not files:
        raise HTTPException(400, "No files selected")
    job = aspera.start_download(body["remote_dir"], files, _on_aspera_file)
    if body.get("open", True):
        open_project(job["local_dir"], setup=bool(body.get("setup")))
    return job


@app.get("/media/{clip_id}")
def get_media(clip_id: str):
    c = _project().clips.get(clip_id)
    if c is None:
        raise HTTPException(404)
    if c.proxy_path.exists():
        return FileResponse(c.proxy_path, media_type="video/mp4")
    part = media.partial_proxy(c.proxy_path)
    if part.exists():
        return FileResponse(part, media_type="video/mp4", headers={"Cache-Control": "no-store"})
    raise HTTPException(404)


app.mount("/", StaticFiles(directory=ROOT / "static", html=True), name="static")


def main():
    ap = argparse.ArgumentParser(description="Review retakes against your script and find eye contact.")
    ap.add_argument("folder", nargs="?", help="folder of video or voiceover clips")
    ap.add_argument("--port", type=int, default=8777)
    ap.add_argument("--no-browser", action="store_true")
    args = ap.parse_args()

    threading.Thread(target=media_worker, daemon=True).start()
    threading.Thread(target=asr_worker, daemon=True).start()
    threading.Thread(target=watch_worker, daemon=True).start()
    if args.folder:
        open_project(args.folder)
    port = _free_port(args.port)
    url = f"http://127.0.0.1:{port}/"
    print(f"amilooking running at {url}", flush=True)
    if not args.no_browser:
        threading.Timer(1.0, lambda: webbrowser.open(url)).start()
    uvicorn.run(app, host="127.0.0.1", port=port, log_level="warning")


def _free_port(start: int) -> int:
    for port in range(start, start + 50):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            try:
                s.bind(("0.0.0.0", port))
                return port
            except OSError:
                continue
    raise RuntimeError("no free port")


if __name__ == "__main__":
    main()
