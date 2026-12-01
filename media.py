import json
import os
import shutil
import subprocess
import tempfile
from fractions import Fraction
from pathlib import Path

import numpy as np

VIDEO_EXTS = {".mp4", ".mov", ".m4v", ".mkv", ".webm", ".avi", ".mts", ".m2ts", ".mxf"}

# Frames go to the face-crop gaze model, so faces in wide shots need the extra resolution.
GAZE_WIDTH = 1280
PROXY_LONG_SIDE = 960


def probe(path: Path) -> dict:
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-print_format", "json", "-show_streams", "-show_format", str(path)],
        capture_output=True, text=True, check=True,
    ).stdout
    info = json.loads(out)
    streams = info.get("streams", [])
    v = next((s for s in streams if s.get("codec_type") == "video" and not s.get("disposition", {}).get("attached_pic")), None)
    a = next((s for s in streams if s.get("codec_type") == "audio"), None)
    if v is None and a is None:
        raise ValueError("no audio or video stream")
    fmt_tags = info.get("format", {}).get("tags", {}) or {}
    duration = float(info.get("format", {}).get("duration") or (v or a).get("duration") or 0)

    timecode = (v or {}).get("tags", {}).get("timecode") or fmt_tags.get("timecode")
    if not timecode:
        for s in streams:
            if s.get("codec_type") == "data" and s.get("tags", {}).get("timecode"):
                timecode = s["tags"]["timecode"]
                break
    audio_rate = int(a.get("sample_rate", 48000)) if a else 48000
    # Broadcast WAV: samples since midnight
    time_reference = fmt_tags.get("time_reference")
    tc_seconds = int(time_reference) / audio_rate if time_reference and str(time_reference).isdigit() else None

    out = {
        "has_video": v is not None,
        "duration": duration,
        "has_audio": a is not None,
        "audio_channels": int(a.get("channels", 2)) if a else 0,
        "audio_rate": audio_rate,
        "audio_codec": a.get("codec_name") if a else None,
        "timecode": timecode,
        "tc_seconds": tc_seconds,
        "width": None, "height": None, "fps": None, "fps_num": None, "fps_den": None, "codec": None,
        "source": _source_tag(fmt_tags.get("amilooking_source")),
    }
    if v is not None:
        rate = _fraction(v.get("avg_frame_rate")) or _fraction(v.get("r_frame_rate")) or Fraction(30)
        rotation = 0
        for sd in v.get("side_data_list", []) or []:
            if "rotation" in sd:
                rotation = int(sd["rotation"])
        if "rotate" in v.get("tags", {}):
            rotation = int(v["tags"]["rotate"])
        w, h = int(v["width"]), int(v["height"])
        dw, dh = (h, w) if rotation % 180 else (w, h)
        out.update(width=dw, height=dh, fps=float(rate), fps_num=rate.numerator, fps_den=rate.denominator,
                   codec=v.get("codec_name"))
    return out


AUDIO_EXTS = {".wav", ".aif", ".aiff", ".mp3", ".m4a", ".aac", ".flac", ".bwf", ".caf"}
MEDIA_EXTS = VIDEO_EXTS | AUDIO_EXTS

PROXY_SUFFIX = ".proxy.mp4"
_PROXY_STEM_SUFFIXES = ("_proxy", "-proxy", " proxy")


def _source_tag(tag: str | None) -> dict | None:
    """Reads the `amilooking_source` tag tools/make-proxies.sh writes: name=…;width=…;height=…"""
    if not tag:
        return None
    out = {}
    for part in str(tag).split(";"):
        k, _, v = part.partition("=")
        out[k.strip()] = int(v) if v.strip().isdigit() else v.strip()
    return out if out.get("name") else None


def source_name(name: str, info: dict | None = None) -> tuple[str, bool]:
    """The original file a proxy stands in for, and whether `name` is a proxy. Uses the tag from
    tools/make-proxies.sh, then the `<original>.proxy.mp4` convention, then Premiere-style `_Proxy` names
    (whose original extension isn't known, so only the stem is returned)."""
    src = (info or {}).get("source")
    if src:
        return src["name"], True
    if name.lower().endswith(PROXY_SUFFIX):
        return name[: -len(PROXY_SUFFIX)], True
    stem = Path(name).stem
    for s in _PROXY_STEM_SUFFIXES:
        if stem.lower().endswith(s):
            return stem[: -len(s)], True
    return name, False


def audio_proxy(path: Path, proxy_path: Path):
    tmp = proxy_path.with_suffix(".tmp.mp4")
    subprocess.run(["ffmpeg", "-v", "error", "-nostdin", "-y", "-i", str(path), "-map", "0:a:0", "-vn",
                    "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", str(tmp)], check=True,
                   capture_output=True)
    shutil.move(tmp, proxy_path)


def waveform(path: Path, rate: int = 50) -> dict:
    """Peak level per 1/rate s, 0-255, from a 16 kHz mono decode streamed in chunks."""
    sr = 16000
    hop = sr // rate
    proc = subprocess.Popen(["ffmpeg", "-v", "error", "-nostdin", "-i", str(path), "-map", "0:a:0", "-ac", "1",
                             "-ar", str(sr), "-f", "s16le", "pipe:1"], stdout=subprocess.PIPE)
    peaks = []
    rest = np.zeros(0, np.int16)
    while True:
        buf = proc.stdout.read(hop * 2 * 500)
        if not buf:
            break
        x = np.concatenate([rest, np.frombuffer(buf, np.int16)])
        n = len(x) // hop
        if n:
            peaks.extend((np.abs(x[: n * hop].reshape(n, hop).astype(np.int32)).max(axis=1) * 255 // 32768).tolist())
        rest = x[n * hop:]
    proc.wait()
    return {"rate": rate, "peaks": peaks}


def _fraction(s):
    try:
        f = Fraction(s)
        return f if f > 0 else None
    except (TypeError, ValueError, ZeroDivisionError):
        return None


_ENCODER = None


def _h264_encoder() -> list[str]:
    global _ENCODER
    if _ENCODER is None:
        encoders = subprocess.run(["ffmpeg", "-hide_banner", "-encoders"], capture_output=True, text=True).stdout
        if "h264_videotoolbox" in encoders:
            _ENCODER = ["-c:v", "h264_videotoolbox", "-b:v", "2500k"]
        elif "h264_nvenc" in encoders and os.environ.get("NVIDIA_VISIBLE_DEVICES"):
            _ENCODER = ["-c:v", "h264_nvenc", "-preset", "p4", "-b:v", "2500k"]
        else:
            _ENCODER = ["-c:v", "libx264", "-preset", "veryfast", "-crf", "26"]
    return _ENCODER


def partial_proxy(proxy_path: Path) -> Path:
    return proxy_path.with_suffix(".part.mp4")


def _gaze_size(info: dict) -> tuple[int, int]:
    gw = min(GAZE_WIDTH, info["width"] // 2 * 2) if info["width"] >= info["height"] else \
        int(round(min(GAZE_WIDTH, info["height"]) * info["width"] / info["height"] / 2) * 2)
    return gw, int(round(info["height"] * gw / info["width"] / 2) * 2)


def frames(path: Path, info: dict, fps: float, on_frame, on_progress):
    """Gaze frames only, for clips whose proxy already exists."""
    gw, gh = _gaze_size(info)
    cmd = ["ffmpeg", "-v", "error", "-nostdin", "-i", str(path), "-map", "0:v:0",
           "-vf", f"fps={fps},scale={gw}:{gh}", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"]
    frame_bytes, expected, n = gw * gh * 3, max(1, int(info["duration"] * fps)), 0
    with tempfile.TemporaryFile() as errf:
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=errf)
        try:
            while len(buf := proc.stdout.read(frame_bytes)) == frame_bytes:
                on_frame(np.frombuffer(buf, np.uint8).reshape(gh, gw, 3), n / fps, gw, gh)
                n += 1
                if n % 25 == 0:
                    on_progress(min(0.99, n / expected))
        finally:
            proc.stdout.close()
            proc.wait()
            errf.seek(0)
            err = errf.read().decode(errors="replace")
    if proc.returncode != 0:
        raise RuntimeError(f"ffmpeg failed: {err.strip()[-500:]}")
    return n


def decode(path: Path, info: dict, proxy_path: Path, fps: float, on_frame, on_progress):
    """Single decode pass: writes a browser-friendly proxy MP4 and streams downscaled
    RGB frames at `fps` to on_frame(rgb, t_seconds, w, h)."""
    gw, gh = _gaze_size(info)
    if info["width"] >= info["height"]:
        proxy_scale = f"scale={PROXY_LONG_SIDE}:-2"
    else:
        proxy_scale = f"scale=-2:{PROXY_LONG_SIDE}"

    tmp_proxy = partial_proxy(proxy_path)

    def build(encoder):
        cmd = ["ffmpeg", "-v", "error", "-nostdin", "-y", "-i", str(path),
               "-map", "0:v:0", "-vf", proxy_scale, *encoder, "-pix_fmt", "yuv420p"]
        if info["has_audio"]:
            cmd += ["-map", "0:a:0", "-c:a", "aac", "-b:a", "128k"]
        # Fragmented MP4 is playable while it's still being written, so review can start before the
        # whole clip is processed.
        cmd += ["-movflags", "+frag_keyframe+empty_moov+default_base_moof", "-frag_duration", "2000000", str(tmp_proxy),
                "-map", "0:v:0", "-vf", f"fps={fps},scale={gw}:{gh}",
                "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"]
        return cmd

    encoders = [_h264_encoder()]
    if "libx264" not in encoders[0]:
        encoders.append(["-c:v", "libx264", "-preset", "veryfast", "-crf", "26"])

    last_err = ""
    for enc in encoders:
        frame_bytes = gw * gh * 3
        expected = max(1, int(info["duration"] * fps))
        # stderr goes to a file: a corrupt source can log more than a pipe buffer holds, which would block
        # ffmpeg while we block reading its stdout.
        with tempfile.TemporaryFile() as errf:
            proc = subprocess.Popen(build(enc), stdout=subprocess.PIPE, stderr=errf)
            n = 0
            try:
                while True:
                    buf = proc.stdout.read(frame_bytes)
                    if len(buf) < frame_bytes:
                        break
                    rgb = np.frombuffer(buf, np.uint8).reshape(gh, gw, 3)
                    on_frame(rgb, n / fps, gw, gh)
                    n += 1
                    if n % 25 == 0:
                        on_progress(min(0.99, n / expected))
            finally:
                proc.stdout.close()
                proc.wait()
                errf.seek(0)
                err = errf.read().decode(errors="replace")
        if proc.returncode == 0:
            shutil.move(tmp_proxy, proxy_path)
            return n
        last_err = err
        if n > 0:
            break
    tmp_proxy.unlink(missing_ok=True)
    raise RuntimeError(f"ffmpeg failed: {last_err.strip()[-500:]}")
