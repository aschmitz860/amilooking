"""IBM Aspera on Cloud access through IBM's `ascli` (gem aspera-cli).

Auth is JWT with ascli's global client: we generate a key pair, the user pastes the public key into
their AoC profile once (Account Settings > Profile > Public Key), and ascli signs in with it."""

import glob
import json
import os
import shutil
import subprocess
import threading
import time
import traceback
import uuid
from pathlib import Path
from urllib.parse import urlparse

CONFIG_DIR = Path.home() / ".amilooking"
CONFIG_PATH = CONFIG_DIR / "aspera.json"
KEY_PATH = CONFIG_DIR / "aspera_jwt_key.pem"
DEFAULT_URL = os.environ.get("AMILOOKING_ASPERA_URL", "")
DEFAULT_LOCAL_ROOT = Path.home() / "Movies" / "amilooking-aspera"
SDK_FOLDER = "product:IBM Aspera Connect"
INCOMING = ".amilooking-incoming"
MANIFEST = "aspera.json"


class AsperaError(Exception):
    pass


def find_ascli() -> str | None:
    found = shutil.which("ascli")
    if found:
        return found
    for pattern in ("/opt/homebrew/lib/ruby/gems/*/bin/ascli", "/usr/local/lib/ruby/gems/*/bin/ascli",
                    str(Path.home() / ".gem/ruby/*/bin/ascli"), str(Path.home() / ".local/share/gem/ruby/*/bin/ascli")):
        for c in sorted(glob.glob(pattern), reverse=True):
            if os.access(c, os.X_OK):
                return c
    return None


def normalize_url(url: str) -> str:
    url = (url or DEFAULT_URL).strip()
    if not url:
        return ""
    if "://" not in url:
        url = "https://" + url
    p = urlparse(url)
    return f"https://{p.netloc}"


def load_config() -> dict:
    cfg = {"url": DEFAULT_URL, "username": "", "workspace": "", "local_root": str(DEFAULT_LOCAL_ROOT)}
    if CONFIG_PATH.exists():
        cfg.update(json.loads(CONFIG_PATH.read_text()))
    return cfg


def _private_dir():
    CONFIG_DIR.mkdir(parents=True, exist_ok=True)
    os.chmod(CONFIG_DIR, 0o700)


def save_config(cfg: dict):
    _private_dir()
    tmp = CONFIG_PATH.with_suffix(".tmp")
    tmp.write_text(json.dumps(cfg, indent=2))
    os.chmod(tmp, 0o600)
    tmp.replace(CONFIG_PATH)


def public_key() -> str | None:
    if not KEY_PATH.exists():
        return None
    r = subprocess.run(["openssl", "rsa", "-in", str(KEY_PATH), "-pubout"], capture_output=True, text=True)
    return r.stdout.strip() or None


def ensure_key() -> str:
    if not KEY_PATH.exists():
        _private_dir()
        exe = find_ascli()
        if exe:
            subprocess.run([exe, "config", "genkey", str(KEY_PATH)], capture_output=True, text=True, env=_env(exe))
        if not KEY_PATH.exists():
            subprocess.run(["openssl", "genrsa", "-out", str(KEY_PATH), "4096"], capture_output=True, check=True)
        os.chmod(KEY_PATH, 0o600)
    return public_key()


def _env(exe: str) -> dict:
    return os.environ | {"PATH": f"{Path(exe).parent}:/opt/homebrew/opt/ruby/bin:{os.environ.get('PATH', '')}"}


def _cmd(args: list[str]) -> tuple[list[str], dict]:
    exe = find_ascli()
    if not exe:
        raise AsperaError("ascli is not installed. Run: brew install ruby && $(brew --prefix ruby)/bin/gem install aspera-cli")
    cfg = load_config()
    if not cfg.get("username"):
        raise AsperaError("Aspera isn't set up yet")
    if not KEY_PATH.exists():
        raise AsperaError("No Aspera key yet. Generate one in setup.")
    cmd = [exe, *args, f"--url={cfg['url']}", f"--username={cfg['username']}", "--auth=jwt",
           f"--private-key=@file:{KEY_PATH}", f"--sdk-folder={SDK_FOLDER}", "--format=json",
           "--interactive=no", "--progress-bar=no"]
    if cfg.get("workspace"):
        cmd.append(f"--workspace={cfg['workspace']}")
    env = _env(exe)
    # Org-specific API client (Admin > Integrations > API Clients), for orgs that disable ascli's global client.
    # The secret goes through the environment: argv is visible to every local user via `ps`.
    if cfg.get("client_id") and cfg.get("client_secret"):
        cmd += [f"--client-id={cfg['client_id']}", "--client-secret=@env:AMILOOKING_AOC_CLIENT_SECRET"]
        env["AMILOOKING_AOC_CLIENT_SECRET"] = cfg["client_secret"]
    return cmd, env


def _error_text(out: str) -> str:
    if "InvalidIssuerError" in out:
        return ("Your Aspera organization doesn't accept IBM's generic command-line client (JWT::InvalidIssuerError). "
                "Your public key is fine. An Aspera admin needs to create an API client for you (Admin › Integrations › "
                "API clients, with JWT enabled for your user) and give you its client ID and secret; enter them under "
                "'Organization API client' here.")
    if "invalid_grant" in out:
        return ("Aspera rejected the sign-in (invalid_grant). Make sure the public key below is saved in Aspera › "
                "Account settings › Profile › Public key, then test again.")
    lines = [l.strip() for l in out.splitlines() if l.strip()]
    keep = [l.removeprefix("ERRR").removeprefix("INFO HINT:").strip() for l in lines
            if l.startswith("ERRR") or "HINT" in l or "Bad Request" in l or "Unauthorized" in l]
    return "\n".join(keep or lines[-3:]) or "ascli failed"


def run(args: list[str], timeout: int = 120):
    cmd, env = _cmd(args)
    r = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, env=env)
    if r.returncode != 0:
        raise AsperaError(_error_text(r.stderr + "\n" + r.stdout))
    out = r.stdout.strip()
    if not out:
        return None
    try:
        return json.loads(out)
    except json.JSONDecodeError:
        start = min((i for i in (out.find("["), out.find("{")) if i >= 0), default=-1)
        return json.loads(out[start:]) if start >= 0 else out


def profile() -> dict:
    return run(["aoc", "user", "profile", "show"], timeout=60)


def browse(path: str) -> list[dict]:
    items = run(["aoc", "files", "browse", path or "/"], timeout=90) or []
    if isinstance(items, dict):
        items = [items]
    out = [{"name": i.get("name"), "type": i.get("type"), "size": i.get("size") or i.get("recursive_size"),
            "modified": i.get("modified_time")} for i in items]
    out.sort(key=lambda i: (i["type"] != "folder", (i["name"] or "").lower()))
    return out


def local_dir_for(remote_dir: str) -> Path:
    cfg = load_config()
    org = urlparse(cfg["url"]).netloc.split(".")[0]
    parts = [p for p in remote_dir.strip("/").split("/") if p and p not in (".", "..")]
    return Path(cfg["local_root"]).expanduser() / org / Path(*parts) if parts else Path(cfg["local_root"]).expanduser() / org


_manifest_lock = threading.Lock()


def read_manifest(folder: Path) -> dict:
    p = folder / ".amilooking" / MANIFEST
    try:
        return json.loads(p.read_text()) if p.exists() else {}
    except (OSError, json.JSONDecodeError):
        return {}


def _write_manifest(folder: Path, name: str, entry: dict):
    p = folder / ".amilooking" / MANIFEST
    with _manifest_lock:
        p.parent.mkdir(parents=True, exist_ok=True)
        data = read_manifest(folder)
        data[name] = entry
        tmp = p.with_suffix(f".{uuid.uuid4().hex[:6]}.tmp")
        tmp.write_text(json.dumps(data, indent=2))
        tmp.replace(p)


JOBS: dict[str, dict] = {}
_jobs_lock = threading.Lock()


def start_download(remote_dir: str, files: list[dict], on_file_done) -> dict:
    local_dir = local_dir_for(remote_dir)
    local_dir.mkdir(parents=True, exist_ok=True)
    job = {
        "id": uuid.uuid4().hex[:8], "remote_dir": remote_dir, "local_dir": str(local_dir), "status": "queued",
        "files": [{"name": f["name"], "size": f.get("size") or 0, "status": "queued", "progress": 0} for f in files],
    }
    with _jobs_lock:
        JOBS[job["id"]] = job
    threading.Thread(target=_download_worker, args=(job, on_file_done), daemon=True).start()
    return job


def _notify(on_file_done, local_dir: Path):
    """A failure here is the app's, not the transfer's, so it must not mark the file as failed."""
    try:
        on_file_done(local_dir)
    except Exception:
        traceback.print_exc()


def _download_worker(job: dict, on_file_done):
    local_dir = Path(job["local_dir"])
    staging = local_dir / INCOMING
    staging.mkdir(exist_ok=True)
    cfg = load_config()
    job["status"] = "running"
    for f in job["files"]:
        final = local_dir / f["name"]
        remote = job["remote_dir"].rstrip("/") + "/" + f["name"]
        if final.exists() and (not f["size"] or final.stat().st_size == f["size"]):
            f.update(status="done", progress=1, skipped=True)
            _notify(on_file_done, local_dir)
            continue
        f["status"] = "running"
        try:
            cmd, env = _cmd(["aoc", "files", "download", remote, f"--to-folder={staging}"])
            proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env)
            part = staging / f["name"]
            while proc.poll() is None:
                if f["size"] and part.exists():
                    f["progress"] = round(min(0.99, part.stat().st_size / f["size"]), 3)
                time.sleep(0.5)
            out, err = proc.communicate()
            if proc.returncode != 0 or not part.exists():
                raise AsperaError(_error_text(err + "\n" + out))
            shutil.move(str(part), str(final))
            for leftover in staging.glob(f["name"] + ".*"):
                leftover.unlink(missing_ok=True)
            _write_manifest(local_dir, f["name"], {"remote": remote, "url": cfg["url"], "size": f["size"],
                                                   "downloaded": time.strftime("%Y-%m-%d %H:%M:%S")})
            f.update(status="done", progress=1)
        except Exception as e:
            f.update(status="error", error=str(e))
            continue
        _notify(on_file_done, local_dir)
    job["status"] = "error" if any(f["status"] == "error" for f in job["files"]) else "done"
    try:
        staging.rmdir()
    except OSError:
        pass


def jobs_summary() -> list[dict]:
    with _jobs_lock:
        return [dict(j, files=list(j["files"])) for j in JOBS.values()]
