#!/bin/bash
# Usage: ./run.sh [clips folder] [--port 8777]
set -e
cd "$(dirname "$0")"
if [ ! -x .venv/bin/python ]; then
  python3 -m venv .venv
  .venv/bin/pip install -q -r requirements.txt
elif ! .venv/bin/python -c "import onnxruntime, PIL" 2>/dev/null; then
  .venv/bin/pip install -q -r requirements.txt
fi
if [ ! -f models/face_landmarker.task ]; then
  mkdir -p models
  curl -sL -o models/face_landmarker.task \
    https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/latest/face_landmarker.task
fi
exec .venv/bin/python server.py "$@"
