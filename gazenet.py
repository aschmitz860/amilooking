"""Appearance-based gaze estimation: MobileGaze ResNet-34 (github.com/yakhyo/gaze-estimation, MIT code,
trained on Gaze360) run with onnxruntime on a face crop. Reads looking down at notes far better than
landmark geometry, which mistakes lowered eyes for a blink or for looking straight ahead."""
import hashlib
import os
import tempfile
import urllib.request
from pathlib import Path

import numpy as np

NAME = "mobilegaze-resnet34"
MODEL = Path(__file__).parent / "models" / "resnet34_gaze.onnx"
URL = "https://github.com/yakhyo/gaze-estimation/releases/download/weights/resnet34_gaze.onnx"
SHA256 = "c8e6b14f6095d2425241b9302aa663d9a23b7dfb9d43941352b718c91dc7f2cf"
MAX_BYTES = 100_000_000
SIZE = 448
BINS, BIN_DEG, OFFSET_DEG = 90, 4.0, 180.0
MEAN = np.array([0.485, 0.456, 0.406], np.float32)
STD = np.array([0.229, 0.224, 0.225], np.float32)


def _sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def ensure_model() -> Path:
    if MODEL.exists() and _sha256(MODEL) == SHA256:
        return MODEL
    MODEL.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=MODEL.parent, suffix=".part")
    try:
        with os.fdopen(fd, "wb") as f, urllib.request.urlopen(URL, timeout=60) as r:
            n = 0
            while chunk := r.read(1 << 20):
                n += len(chunk)
                if n > MAX_BYTES:
                    raise RuntimeError("gaze model download is larger than expected")
                f.write(chunk)
        got = _sha256(Path(tmp))
        if got != SHA256:
            raise RuntimeError(f"gaze model checksum mismatch: {got}")
        os.replace(tmp, MODEL)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)
    return MODEL


class GazeNet:
    def __init__(self):
        import onnxruntime as ort
        path = ensure_model()
        opts = ort.SessionOptions()
        opts.log_severity_level = 3
        providers = [p for p in ("CUDAExecutionProvider", "CoreMLExecutionProvider", "CPUExecutionProvider")
                     if p in ort.get_available_providers()]
        self.sess = ort.InferenceSession(str(path), opts, providers=providers)
        ins, outs = self.sess.get_inputs(), self.sess.get_outputs()
        if [i.shape for i in ins] != [[1, 3, SIZE, SIZE]] or [o.shape for o in outs] != [[1, BINS]] * 2:
            raise RuntimeError("gaze model has unexpected inputs/outputs")
        self.input = ins[0].name
        self.idx = np.arange(BINS, dtype=np.float32)

    def _decode(self, logits: np.ndarray) -> float:
        e = np.exp(logits - logits.max())
        return float((e / e.sum() * self.idx).sum() * BIN_DEG - OFFSET_DEG)

    def estimate(self, rgb: np.ndarray, box: tuple[float, float, float, float]) -> tuple[float, float] | None:
        """Gaze (gx, gy) in degrees for the face in `box` (x0, y0, x1, y1 pixels), in image space:
        +x = toward image right, +y = down."""
        from PIL import Image
        h, w = rgb.shape[:2]
        x0, y0, x1, y1 = box
        cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
        s = max(x1 - x0, y1 - y0) * 1.15
        if s < 16:
            return None
        crop = Image.fromarray(rgb).crop((int(cx - s / 2), int(cy - s / 2), int(cx + s / 2), int(cy + s / 2)))
        x = np.asarray(crop.resize((SIZE, SIZE), Image.BILINEAR), np.float32) / 255.0
        x = ((x - MEAN) / STD).transpose(2, 0, 1)[None]
        yaw, pitch = self.sess.run(None, {self.input: np.ascontiguousarray(x)})
        # The model's yaw/pitch are from the subject's point of view; flip both into image space.
        return -self._decode(yaw[0]), -self._decode(pitch[0])
