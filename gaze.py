import math
from pathlib import Path

import mediapipe as mp
import numpy as np
from mediapipe.tasks.python import BaseOptions, vision

MODEL = Path(__file__).parent / "models" / "face_landmarker.task"

# (corner, corner, upper lid, lower lid, iris center) for each eye
EYES = ((33, 133, 159, 145, 468), (362, 263, 386, 374, 473))
CHEEKS = (234, 454)
FOREHEAD, CHIN = 10, 152

# Eyeball radius / eye width (~12mm / ~30mm): converts iris offset (fraction of eye width) to an angle.
EYE_GAIN = 2.5
BLINK_OPENNESS = 0.12

NO_FACE, FACE, BLINK = 0, 1, 2


LANDMARK_WIDTH = 640


class GazeTracker:
    """Per-frame gaze direction in degrees, in image space: +x = toward image right, +y = down.

    MediaPipe finds the face and detects blinks. Gaze comes from the appearance model (gazenet) on a
    full-resolution face crop; the landmark estimate (head pose + iris offset, summed so that turning the
    head while keeping the eyes on the lens reads as one direction) is kept as `mx`/`my` and is the
    fallback if the model can't be loaded."""

    def __init__(self):
        try:
            import gazenet
            self.net, self.engine = gazenet.GazeNet(), gazenet.NAME
        except Exception as e:
            print(f"gaze model unavailable, using landmarks only: {e}")
            self.net, self.engine = None, "landmarks"
        opts = vision.FaceLandmarkerOptions(
            base_options=BaseOptions(model_asset_path=str(MODEL)),
            running_mode=vision.RunningMode.VIDEO,
            num_faces=1,
            min_face_detection_confidence=0.5,
            min_face_presence_confidence=0.5,
            min_tracking_confidence=0.5,
        )
        self.landmarker = vision.FaceLandmarker.create_from_options(opts)
        self.gx, self.gy, self.mx, self.my, self.st = [], [], [], [], []

    def add(self, rgb: np.ndarray, t: float, w: int, h: int):
        step = max(1, w // LANDMARK_WIDTH)
        small = np.ascontiguousarray(rgb[::step, ::step])
        sh, sw = small.shape[:2]
        res = self.landmarker.detect_for_video(mp.Image(image_format=mp.ImageFormat.SRGB, data=small), int(round(t * 1000)))
        if not res.face_landmarks:
            for a in (self.gx, self.gy, self.mx, self.my):
                a.append(0.0)
            self.st.append(NO_FACE)
            return
        pts = np.array([(p.x * sw, p.y * sh, p.z * sw) for p in res.face_landmarks[0]], dtype=np.float64)
        f = features(pts)
        mx = round(f["yaw"] + math.degrees(math.asin(np.clip(f["ix"] * EYE_GAIN, -1, 1))), 1)
        my = round(f["pitch"] + math.degrees(math.asin(np.clip(f["iy"] * EYE_GAIN, -1, 1))), 1)
        g = None
        if self.net is not None:
            box = (pts[:, 0].min() * w / sw, pts[:, 1].min() * h / sh, pts[:, 0].max() * w / sw, pts[:, 1].max() * h / sh)
            g = self.net.estimate(rgb, box)
        gx, gy = (round(g[0], 1), round(g[1], 1)) if g else (mx, my)
        self.gx.append(gx)
        self.gy.append(gy)
        self.mx.append(mx)
        self.my.append(my)
        self.st.append(BLINK if f["open"] < BLINK_OPENNESS else FACE)

    def close(self):
        self.landmarker.close()

    def result(self, fps: float) -> dict:
        return {"fps": fps, "engine": self.engine, "gx": self.gx, "gy": self.gy, "mx": self.mx, "my": self.my, "st": self.st}


def _eye(pts, c1, c2, up, lo, iris):
    a, b = pts[c1, :2], pts[c2, :2]
    if a[0] > b[0]:
        a, b = b, a
    axis = b - a
    width = float(np.linalg.norm(axis)) or 1.0
    u = axis / width
    n = np.array([-u[1], u[0]])  # perpendicular, pointing down in image space
    d = pts[iris, :2] - (a + b) / 2
    return float(d @ u) / width, float(d @ n) / width, float(np.linalg.norm(pts[up, :2] - pts[lo, :2])) / width


def features(pts: np.ndarray) -> dict:
    eyes = [_eye(pts, *e) for e in EYES]
    ix = sum(e[0] for e in eyes) / 2
    iy = sum(e[1] for e in eyes) / 2
    openness = sum(e[2] for e in eyes) / 2

    l, r = pts[CHEEKS[0]], pts[CHEEKS[1]]
    if l[0] > r[0]:
        l, r = r, l
    yaw = math.degrees(math.atan2(r[2] - l[2], r[0] - l[0]))
    top, chin = pts[FOREHEAD], pts[CHIN]
    pitch = math.degrees(math.atan2(chin[2] - top[2], chin[1] - top[1]))
    return {"yaw": yaw, "pitch": pitch, "ix": ix, "iy": iy, "open": openness}
