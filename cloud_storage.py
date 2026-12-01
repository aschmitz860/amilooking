"""Browser uploads for the hosted mode: the browser sends files straight to S3 in parts using presigned URLs,
then the server copies each finished file into the project folder for processing."""
import re
import threading
import traceback
import uuid
from pathlib import Path

PART_SIZE = 32 * 1024 * 1024
MAX_PARTS = 10000

_s3 = None


def s3():
    global _s3
    if _s3 is None:
        import boto3
        from botocore.config import Config
        _s3 = boto3.client("s3", config=Config(signature_version="s3v4", s3={"addressing_style": "virtual"}))
    return _s3


def safe_name(name: str) -> str:
    name = Path(name).name.strip()
    name = re.sub(r"[^\w .()\-+]", "_", name).lstrip(".")
    return name[:180] or "upload"


def start(bucket: str, user: str, project: str, name: str, size: int) -> dict:
    part_size = max(PART_SIZE, -(-size // MAX_PARTS))
    n = max(1, -(-size // part_size))
    key = f"uploads/{user}/{project}/{uuid.uuid4().hex[:8]}/{safe_name(name)}"
    up = s3().create_multipart_upload(Bucket=bucket, Key=key)
    return {"key": key, "upload_id": up["UploadId"], "part_size": part_size, "parts": n}


def part_urls(bucket: str, key: str, upload_id: str, numbers: list[int]) -> dict:
    return {str(i): s3().generate_presigned_url("upload_part", ExpiresIn=6 * 3600, Params={
        "Bucket": bucket, "Key": key, "UploadId": upload_id, "PartNumber": i}) for i in numbers}


def complete(bucket: str, key: str, upload_id: str, parts: list[dict]):
    s3().complete_multipart_upload(Bucket=bucket, Key=key, UploadId=upload_id, MultipartUpload={
        "Parts": sorted(({"PartNumber": int(p["n"]), "ETag": p["etag"]} for p in parts), key=lambda p: p["PartNumber"])})


def delete_project(bucket: str, user: str, project: str):
    """Removes a review's staged uploads (the S3 lifecycle would otherwise keep them for a while)."""
    prefix = f"uploads/{user}/{project}/"
    for page in s3().get_paginator("list_objects_v2").paginate(Bucket=bucket, Prefix=prefix):
        keys = [{"Key": o["Key"]} for o in page.get("Contents", [])]
        if keys:
            s3().delete_objects(Bucket=bucket, Delete={"Objects": keys, "Quiet": True})


def abort(bucket: str, key: str, upload_id: str):
    try:
        s3().abort_multipart_upload(Bucket=bucket, Key=key, UploadId=upload_id)
    except Exception:
        pass


def fetch(bucket: str, key: str, folder: Path, on_done, status: dict):
    """Copies the uploaded object into `folder` in the background. The partial file is hidden (dot prefix),
    so the project scan only sees it once it's complete."""
    def run():
        dest = folder / safe_name(key.rsplit("/", 1)[1])
        stem, ext, i = dest.stem, dest.suffix, 2
        while dest.exists():
            dest = folder / f"{stem} ({i}){ext}"
            i += 1
        tmp = folder / f".{dest.name}.part"
        try:
            status.update(state="copying", name=dest.name)
            s3().download_file(bucket, key, str(tmp))
            tmp.replace(dest)
            status.update(state="done")
            on_done(dest)
        except Exception as e:
            traceback.print_exc()
            tmp.unlink(missing_ok=True)
            status.update(state="error", error=str(e))
    threading.Thread(target=run, daemon=True).start()
