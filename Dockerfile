# Hosted (cloud) build for an NVIDIA GPU instance. See infra/ for the AWS setup.
FROM nvidia/cuda:12.6.3-cudnn-runtime-ubuntu24.04

ENV DEBIAN_FRONTEND=noninteractive PYTHONUNBUFFERED=1 \
    NVIDIA_DRIVER_CAPABILITIES=compute,utility,video \
    HF_HOME=/data/hf AMILOOKING_MODE=cloud AMILOOKING_DATA=/data
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-venv ffmpeg curl ca-certificates \
    libgl1 libegl1 libgles2 libglib2.0-0 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements-cloud.txt .
# faster-whisper depends on the CPU-only onnxruntime, which shadows onnxruntime-gpu; reinstall the GPU build last.
RUN python3 -m venv /venv && /venv/bin/pip install --no-cache-dir -r requirements-cloud.txt \
    && /venv/bin/pip uninstall -y onnxruntime \
    && /venv/bin/pip install --no-cache-dir --force-reinstall --no-deps "$(grep '^onnxruntime-gpu' requirements-cloud.txt)"
RUN mkdir -p models && curl -fsSL -o models/face_landmarker.task \
    https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/latest/face_landmarker.task
COPY gazenet.py ./
RUN /venv/bin/python -c "import gazenet; gazenet.ensure_model()"
COPY *.py ./
COPY static ./static
COPY premiere-panel ./premiere-panel
RUN cd premiere-panel && /venv/bin/python -c "import zipfile; z = zipfile.ZipFile('../static/amilooking.ccx', 'w', zipfile.ZIP_DEFLATED); [z.write(f) for f in ('manifest.json', 'index.html', 'index.js')]"

EXPOSE 8777
CMD ["/venv/bin/python", "server.py", "--port", "8777"]
