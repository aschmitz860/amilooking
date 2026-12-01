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


def _device() -> tuple[str, str]:
    try:
        import ctranslate2
        if ctranslate2.get_cuda_device_count() > 0:
            return "cuda", "float16"
    except Exception:
        pass
    return "cpu", "int8"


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
            device, compute = _device()
            _model = WhisperModel(name, device=device, compute_type=compute, local_files_only=name != MODEL_NAME or is_cached(name))
            _model_name = name
    return _model


def load_audio(path: Path, sr: int = 16000) -> np.ndarray:
    out = subprocess.run(
        ["ffmpeg", "-v", "error", "-nostdin", "-i", str(path), "-map", "0:a:0", "-ac", "1", "-ar", str(sr),
         "-f", "f32le", "pipe:1"],
        capture_output=True, check=True,
    ).stdout
    return np.frombuffer(out, np.float32)


# Bump to re-transcribe clips made by an older pipeline.
PIPELINE_VERSION = 2

SR = 16000
GAP_MIN_S = 3.0
GAP_PAD_S = 0.5


def _words(segments, offset: float = 0.0, on_seg=None, filter_silence: bool = False) -> list[dict]:
    out = []
    for seg in segments:
        if on_seg:
            on_seg(seg)
        # Without VAD, Whisper invents text ("Thank you.") over room tone; these are the usual tells.
        if filter_silence and (seg.no_speech_prob > 0.6 and seg.avg_logprob < -0.5
                               or seg.avg_logprob < -1.0 or seg.compression_ratio > 2.4):
            continue
        for w in seg.words or []:
            text = w.word.strip()
            if text:
                out.append({"w": text, "s": round(w.start + offset, 3), "e": round(w.end + offset, 3),
                            "p": round(w.probability, 3)})
    return out


def _gaps(words: list[dict], total: float) -> list[tuple[float, float]]:
    edges = [0.0, *[x for w in words for x in (w["s"], w["e"])], total]
    return [(a, b) for a, b in zip(edges[::2], edges[1::2]) if b - a >= GAP_MIN_S]


def transcribe(path: Path, duration: float, script: str, on_progress) -> dict:
    """Main pass with VAD, then every silence of GAP_MIN_S or more is re-run without it: Silero VAD drops
    whole stretches of quiet or off-axis delivery, which shows up as script lines with no takes."""
    model = get_model()
    hotwords = f"{FILLER_PROMPT} {script_terms(script)}".strip()
    audio = load_audio(path, SR)
    total = len(audio) / SR
    opts = dict(word_timestamps=True, condition_on_previous_text=False, hotwords=hotwords, beam_size=5)
    segments, info = model.transcribe(audio, vad_filter=True, **opts)

    def main_progress(seg):
        if duration:
            on_progress(min(0.8, 0.8 * seg.end / duration))

    words = _words(segments, on_seg=main_progress)
    gaps = _gaps(words, total)
    for i, (a, b) in enumerate(gaps):
        s, e = max(0.0, a - GAP_PAD_S), min(total, b + GAP_PAD_S)
        segs, _ = model.transcribe(audio[int(s * SR):int(e * SR)], vad_filter=False, **opts)
        words += [w for w in _words(segs, offset=s, filter_silence=True) if a <= (w["s"] + w["e"]) / 2 <= b]
        on_progress(min(0.99, 0.8 + 0.19 * (i + 1) / len(gaps)))
    words.sort(key=lambda w: w["s"])
    return {"model": _model_name, "language": info.language, "words": words, "pipeline": PIPELINE_VERSION}
