"""Plain text from a script file: .txt/.md as-is, Word/ODT/HTML/RTF converted. Uses macOS textutil when it's
there; elsewhere (the hosted server) a small built-in converter."""
import html
import io
import re
import shutil
import subprocess
import tempfile
import zipfile
from pathlib import Path

PLAIN = {".txt", ".md", ".fountain", ""}
SUPPORTED = PLAIN | {".docx", ".doc", ".rtf", ".odt", ".html", ".htm"}


def _clean(text: str) -> str:
    return text.replace("\r\n", "\n").replace("\r", "\n").replace("\u2028", "\n").strip()


def _xml_paragraphs(xml: str, para: str, text: str) -> str:
    out = []
    for p in re.findall(rf"<{para}\b[^>]*>(.*?)</{para}>", xml, re.S):
        p = re.sub(r"<(w:tab|text:tab)\b[^>]*/>", "\t", p)
        p = re.sub(r"<(w:br|text:line-break)\b[^>]*/>", "\n", p)
        out.append(html.unescape("".join(re.findall(rf"<{text}\b[^>]*>([^<]*)</{text}>", p)) if text else re.sub(r"<[^>]+>", "", p)))
    return "\n".join(out)


def _rtf(data: str) -> str:
    data = re.sub(r"\\'([0-9a-f]{2})", lambda m: bytes([int(m.group(1), 16)]).decode("cp1252", "replace"), data)
    data = re.sub(r"\\u(-?\d+)\??", lambda m: chr(int(m.group(1)) % 65536), data)
    data = re.sub(r"\\(par|line)\b ?", "\n", data)
    data = re.sub(r"\{\\\*[^{}]*\}|\{\\(fonttbl|colortbl|stylesheet|info)[^{}]*(\{[^{}]*\}[^{}]*)*\}", "", data)
    data = re.sub(r"\\[a-z]+-?\d* ?|[{}]", "", data)
    return data


def read(name: str, data: bytes) -> str:
    ext = Path(name).suffix.lower()
    if ext not in SUPPORTED:
        raise ValueError(f"{Path(name).name}: use a .txt, .docx, .odt, .rtf or .html script, or paste the text")
    if ext in PLAIN:
        return _clean(data.decode("utf-8", errors="replace"))
    if shutil.which("textutil"):
        with tempfile.NamedTemporaryFile(suffix=ext) as f:
            f.write(data)
            f.flush()
            r = subprocess.run(["textutil", "-convert", "txt", "-stdout", f.name], capture_output=True, text=True)
        if r.returncode == 0:
            return _clean(r.stdout)
    try:
        if ext == ".docx":
            with zipfile.ZipFile(io.BytesIO(data)) as z:
                return _clean(_xml_paragraphs(z.read("word/document.xml").decode("utf-8"), "w:p", "w:t"))
        if ext == ".odt":
            with zipfile.ZipFile(io.BytesIO(data)) as z:
                return _clean(_xml_paragraphs(z.read("content.xml").decode("utf-8"), "text:(?:p|h)", ""))
        if ext in (".html", ".htm"):
            s = data.decode("utf-8", errors="replace")
            s = re.sub(r"(?is)<(script|style)\b.*?</\1>", "", s)
            s = re.sub(r"(?i)<br\s*/?>|</(p|div|h\d|li)>", "\n", s)
            return _clean(html.unescape(re.sub(r"<[^>]+>", "", s)))
        if ext == ".rtf":
            return _clean(_rtf(data.decode("latin-1")))
    except (zipfile.BadZipFile, KeyError, UnicodeDecodeError) as e:
        raise ValueError(f"Couldn't read {Path(name).name}: {e}")
    raise ValueError(f"{Path(name).name}: old Word .doc files can't be read here; save it as .docx or paste the text")
