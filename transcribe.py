import os
import re
import socket
import subprocess
import threading
from pathlib import Path

import numpy as np

MODEL_NAME = os.environ.get("AMILOOKING_WHISPER_MODEL", "large-v3-turbo")
os.environ.setdefault("HF_HUB_ETAG_TIMEOUT", "15")
os.environ.setdefault("HF_HUB_DOWNLOAD_TIMEOUT", "60")

# Encourages Whisper to keep fillers and false starts instead of cleaning them up. Passed as `hotwords`,
# which faster-whisper re-sends with every 30 s window; `initial_prompt` only reaches the first one.
FILLER_PROMPT = "Um, so, uh, I mean... like, hmm. Okay, okay, let me, let me try that again."

# Used, best first, when MODEL_NAME can't be downloaded and isn't cached.
FALLBACKS = ["large-v3", "medium.en", "medium", "small.en", "small", "base.en", "base"]

_model = None
_model_name = None
_lock = threading.Lock()


def _hub_reachable() -> bool:
    try:
        socket.create_connection(("huggingface.co", 443), timeout=5).close()
        return True
    except OSError:
        return False


def is_cached(name: str) -> bool:
    from faster_whisper.utils import download_model
    try:
        return (Path(download_model(name, local_files_only=True)) / "model.bin").exists()
    except Exception:
        return False


def best_available() -> str | None:
    """The model get_model() would load right now without a network."""
    return next((n for n in [MODEL_NAME, *FALLBACKS] if is_cached(n)), None)


def script_terms(script: str, limit: int = 40) -> str:
    """Names and uncommon words from the script, so Whisper spells them the script's way. Common words are
    left out on purpose: biasing toward them would make Whisper 'hear' the script instead of a flub."""
    seen, out = set(), []
    for sent in re.split(r"(?<=[.!?])\s+|\n+", re.sub(r"\[[^\]]*\]", " ", script)):
        sent = sent.strip().lstrip("#").strip()
        for i, w in enumerate(sent.split()):
            w = w.strip(".,;:!?\"'()—–-…")
            proper = i > 0 and w[:1].isupper() and not w.isupper()
            if (proper or len(w) >= 9 or any(ch.isdigit() for ch in w)) and w.lower() not in seen:
                seen.add(w.lower())
                out.append(w)
    return " ".join(out[:limit])


def get_model():
    """Loads the best model already on disk. Downloads only when nothing is cached: on some networks
    huggingface.co accepts the connection and then never answers, which would stall transcription."""
    global _model, _model_name
    with _lock:
        if _model is None:
            from faster_whisper import WhisperModel
            name = best_available()
            if name is None:
                if not _hub_reachable():
                    raise ConnectionError(f"No faster-whisper model on this Mac and huggingface.co is unreachable to download {MODEL_NAME}")
                print(f"[amilooking] downloading faster-whisper {MODEL_NAME} (one time)…", flush=True)
                name = MODEL_NAME
            elif name != MODEL_NAME:
                print(f"[amilooking] {MODEL_NAME} isn't downloaded; using cached {name}", flush=True)
            _model = WhisperModel(name, device="cpu", compute_type="int8", local_files_only=name != MODEL_NAME or is_cached(name))
            _model_name = name
    return _model


def load_audio(path: Path, sr: int = 16000) -> np.ndarray:
    out = subprocess.run(
        ["ffmpeg", "-v", "error", "-nostdin", "-i", str(path), "-map", "0:a:0", "-ac", "1", "-ar", str(sr),
         "-f", "f32le", "pipe:1"],
        capture_output=True, check=True,
    ).stdout
    return np.frombuffer(out, np.float32)


def transcribe(path: Path, duration: float, script: str, on_progress) -> dict:
    model = get_model()
    hotwords = f"{FILLER_PROMPT} {script_terms(script)}".strip()
    segments, info = model.transcribe(
        load_audio(path),
        word_timestamps=True,
        vad_filter=True,
        condition_on_previous_text=False,
        hotwords=hotwords,
        beam_size=5,
    )
    words = []
    for seg in segments:
        for w in seg.words or []:
            text = w.word.strip()
            if text:
                words.append({"w": text, "s": round(w.start, 3), "e": round(w.end, 3), "p": round(w.probability, 3)})
        if duration:
            on_progress(min(0.99, seg.end / duration))
    return {"model": _model_name, "language": info.language, "words": words}
