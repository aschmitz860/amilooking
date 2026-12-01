"""Align a transcript (with retakes, false starts and chatter) against the script.

A single DP walks the transcript once. At each word it can match / substitute the next script word,
insert an extra word, skip script words, go "off script" (chatter between takes), or jump to any
script position (a restart). Every jump starts a new take, so repeated lines come out as separate
takes that can be ranked against each other."""

import math
import re

import numpy as np
from rapidfuzz import fuzz, process

FILLERS = {"um", "umm", "uh", "uhh", "uhm", "erm", "er", "ah", "hmm", "mm", "mhm"}
TOKEN_RE = re.compile(r"[a-z0-9]+(?:'[a-z0-9]+)*")
SENTENCE_RE = re.compile(r"[^.!?…]+(?:[.!?…]+[\"”’')\]]*|$)")

MATCH, NEAR, SUB = 2.0, 1.0, -1.0
INS, INS_FILLER = -1.0, -0.2
DEL = -1.0
JUMP = -4.0
OFF, OFF_FILLER = -0.5, -0.1
NEAR_SIM = 75
NEG = -1e9


_CARDINALS = ("zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen "
              "fifteen sixteen seventeen eighteen nineteen").split()
_TENS = {"twenty": 20, "thirty": 30, "forty": 40, "fifty": 50, "sixty": 60, "seventy": 70, "eighty": 80, "ninety": 90}
_ORDINALS = ("fourth fifth sixth seventh eighth ninth tenth eleventh twelfth thirteenth fourteenth fifteenth "
             "sixteenth seventeenth eighteenth nineteenth").split()
# Whisper writes most numbers as digits; normalize simple number words in the script to match.
NUMBER_WORDS = {w: str(i) for i, w in enumerate(_CARDINALS)}
NUMBER_WORDS.update({w: str(n) for w, n in _TENS.items()})
NUMBER_WORDS.update({w: f"{i + 4}th" for i, w in enumerate(_ORDINALS)})
NUMBER_WORDS.update({w[:-1] + "ieth": f"{n}th" for w, n in _TENS.items()})
NUMBER_WORDS["hundred"] = "100"


def tokens(text: str) -> list[str]:
    text = text.lower().replace("’", "'").replace("‘", "'").replace("%", " percent ")
    return [NUMBER_WORDS.get(t, t) for t in (t.replace("'", "") for t in TOKEN_RE.findall(text))]


_SECTION_WORDS = (r"intro(?:duction)?|outro|open(?:er|ing)?|cold open|tease[r]?|close|closing|conclusion|"
                  r"act|part|section|segment|scene|chapter|block|bump(?:er)?|kicker|epilogue|prologue")
_SECTION_RE = re.compile(rf"^(?:{_SECTION_WORDS})(?:\s*[-–—#]?\s*(?:\d+|[ivx]+|one|two|three|four|five|six|seven|eight|nine|ten))?"
                         r"(?:\s*[:\-–—.]\s*[^.!?]{0,60})?\s*:?$", re.I)
_LABEL_RE = re.compile(r"^((?:[A-Z][\w.'’/\-]*)(?:\s+[A-Z][\w.'’/\-]*){0,3})(?:\s*\([^)]{0,40}\))?\s*:\s+(\S.*)$")
# Labels for the person recording, whose lines stay in the script; any other "Name: ..." is a soundbite.
_NARRATOR = {"vo", "v/o", "voiceover", "voice over", "host", "narrator", "narration", "track", "anchor", "reporter",
             "correspondent", "on cam", "on-cam", "oncam", "oc", "standup", "stand-up", "stand up", "ptc", "me"}
_QUOTES = "\"“”'‘’"


def _line_kind(s: str) -> tuple[str, str]:
    """('header' | 'note' | 'spoken', text) for one pasted script line."""
    if s.startswith("#"):
        return "header", s.lstrip("#").strip()
    bare = s.strip("*_ ").strip()
    words = bare.split()
    if len(words) <= 8 and not re.search(r"[.!?…,]$", bare):
        if _SECTION_RE.match(bare):
            return "header", bare.rstrip(":").strip()
        letters = [c for c in bare if c.isalpha()]
        if letters and all(c.isupper() for c in letters) and len(words) <= 6:
            return "header", bare.rstrip(":").strip()
        if s.startswith("**") and s.rstrip().endswith("**"):
            return "header", bare.rstrip(":").strip()
    m = _LABEL_RE.match(s)
    if m:
        label = m.group(1).lower()
        if label in _NARRATOR:
            return "spoken", m.group(2).strip()
        if label not in {"note", "notes"}:
            return "note", s
    if len(s) > 1 and s[0] in _QUOTES and s.rstrip(".,!?… ")[-1:] in _QUOTES and not any(q in s[1:-2] for q in "\"“”"):
        return "note", s
    return "spoken", s


def split_script(text: str, mode: str = "sentence") -> list[dict]:
    """Cleans up a pasted script. Lines starting with '#', and short lines like "INTRO" or "ACT 2", are section
    headers. Soundbites ("Name: ...", or a line that's all one quote) and [bracketed] text are shown but not
    expected to be spoken; "VO:" and similar labels are dropped."""
    lines = []
    for raw in text.splitlines():
        s = " ".join(raw.replace("\u00a0", " ").split())
        if not s:
            continue
        kind, s = _line_kind(s)
        if kind == "header":
            lines.append({"text": s, "header": True, "tokens": []})
            continue
        if kind == "note":
            lines.append({"text": s, "header": False, "tokens": []})
            continue
        parts = [s] if mode == "line" else [p.strip() for p in SENTENCE_RE.findall(s) if p.strip()]
        prev = lines[-1] if mode != "line" and lines and lines[-1]["tokens"] else None
        merged = []
        for p in parts:
            # "water.. every day" and a line that carries on in lowercase are one sentence, not two.
            cont = mode != "line" and p[:1].islower()
            if cont and not merged and prev:
                prev["text"] += " " + p
                prev["tokens"] = tokens(_spoken(prev["text"]))
            elif merged and (cont or len(tokens(_spoken(p))) < 3):
                merged[-1] += " " + p
            elif merged and len(tokens(_spoken(merged[-1]))) < 3:
                merged[-1] += " " + p
            else:
                merged.append(p)
        for p in merged:
            lines.append({"text": p, "header": False, "tokens": tokens(_spoken(p))})
    for i, l in enumerate(lines):
        l["idx"] = i
        l["key"] = " ".join(l["tokens"]) or ("#" + l["text"])
    return lines


def _spoken(s: str) -> str:
    return re.sub(r"\[[^\]]*\]", " ", s)


def align(words: list[dict], lines: list[dict], clip_id: str) -> list[dict]:
    s_tok, s_line = [], []
    for l in lines:
        for t in l["tokens"]:
            s_tok.append(t)
            s_line.append(l["idx"])
    t_tok, t_word = [], []
    for wi, w in enumerate(words):
        for t in tokens(w["w"]):
            t_tok.append(t)
            t_word.append(wi)
    N, M = len(t_tok), len(s_tok)
    if not N or not M:
        return []

    sim = process.cdist(t_tok, s_tok, scorer=fuzz.ratio, dtype=np.uint8, workers=-1)
    idx = np.arange(M + 1)
    dt = np.int16 if M < 32000 else np.int32
    src = np.zeros((N + 1, M + 1), dtype=dt)
    typ = np.zeros((N + 1, M + 1), dtype=np.int8)  # 1 diag, 2 enter (new take), 3 insert
    e_from = np.full(N + 1, -1, dtype=np.int64)
    o_from = np.full(N + 1, -1, dtype=np.int64)

    H = np.full(M + 1, NEG)
    O = 0.0
    for i in range(1, N + 1):
        filler = t_tok[i - 1] in FILLERS
        row = sim[i - 1]
        m = np.where(row >= 100, MATCH, np.where(row >= NEAR_SIM, NEAR, SUB))
        if filler:
            m[:] = 2 * SUB

        best_j = int(np.argmax(H))
        best_h = H[best_j]
        prev_best, prev_from = (O, -1) if O >= best_h else (best_h, best_j)
        e_from[i] = o_from[i] = prev_from
        enter = prev_best + JUMP

        diag_h = H[:-1] + m
        diag_e = enter + m
        cand = np.full(M + 1, NEG)
        t = np.zeros(M + 1, dtype=np.int8)
        use_e = diag_e > diag_h
        cand[1:] = np.where(use_e, diag_e, diag_h)
        t[1:] = np.where(use_e, 2, 1)
        ins = H + (INS_FILLER if filler else INS)
        use_ins = ins > cand
        cand = np.where(use_ins, ins, cand)
        t = np.where(use_ins, 3, t).astype(np.int8)

        tmp = cand - DEL * idx
        cm = np.maximum.accumulate(tmp)
        src[i] = np.maximum.accumulate(np.where(tmp >= cm, idx, 0))
        typ[i] = t
        H = cm + DEL * idx
        O = prev_best + (OFF_FILLER if filler else OFF)

    # Backtrace
    assign = [("off", -1)] * N
    take_of = [-1] * N
    deleted = []  # (take, script_idx)
    take = 0
    j = int(np.argmax(H))
    in_h = H[j] > O
    i = N
    while i > 0:
        if not in_h:
            f = o_from[i]
            i -= 1
            if f >= 0:
                in_h, j = True, int(f)
            continue
        k = int(src[i][j])
        for d in range(k, j):
            deleted.append((take, d))
        tt = typ[i][k]
        tok_i = i - 1
        take_of[tok_i] = take
        if tt == 3:
            assign[tok_i] = ("ins", k - 1)
            j = k
        else:
            sidx = k - 1
            sv = sim[tok_i][sidx]
            assign[tok_i] = ("ok" if sv >= 100 else "near" if sv >= NEAR_SIM else "sub", sidx)
            j = k - 1
            if tt == 2:
                take += 1
                f = e_from[i]
                if f >= 0:
                    j = int(f)
                else:
                    in_h = False
        i -= 1
    n_takes = take
    take_of = [n_takes - 1 - t if t >= 0 else -1 for t in take_of]
    deleted = [(n_takes - 1 - t, d) for t, d in deleted]

    return _segments(words, lines, clip_id, t_tok, t_word, s_tok, s_line, assign, take_of, deleted)


def _segments(words, lines, clip_id, t_tok, t_word, s_tok, s_line, assign, take_of, deleted):
    line_start = {}
    for si, li in enumerate(s_line):
        line_start.setdefault(li, si)

    groups: dict[tuple, list[int]] = {}
    for ti, (kind, sidx) in enumerate(assign):
        tk = take_of[ti]
        if tk < 0 or kind == "off":
            continue
        li = s_line[max(sidx, 0)]
        groups.setdefault((tk, li), []).append(ti)
    dels: dict[tuple, set] = {}
    for tk, d in deleted:
        dels.setdefault((tk, s_line[d]), set()).add(d)

    segs = []
    for (tk, li), tis in sorted(groups.items(), key=lambda kv: kv[1][0]):
        line = lines[li]
        n_line = len(line["tokens"])
        base = line_start[li]
        aligned = [ti for ti in tis if assign[ti][0] in ("ok", "near", "sub")]
        matched = {assign[ti][1] for ti in tis if assign[ti][0] in ("ok", "near")}
        if not aligned or len(matched) < min(n_line, max(3, math.ceil(0.25 * n_line))):
            continue
        subs = sum(1 for ti in tis if assign[ti][0] == "sub")
        fillers = sum(1 for ti in tis if assign[ti][0] == "ins" and t_tok[ti] in FILLERS)
        ins = sum(1 for ti in tis if assign[ti][0] == "ins" and t_tok[ti] not in FILLERS)
        lo = min(assign[ti][1] for ti in aligned)
        hi = max(assign[ti][1] for ti in aligned)
        internal_dels = sum(1 for d in dels.get((tk, li), ()) if lo < d < hi)
        accuracy = len(matched) / max(1, len(matched) + subs + ins + internal_dels)

        first, last = aligned[0], aligned[-1]
        span = [ti for ti in tis if first <= ti <= last]
        items = []
        cursor = base
        seen_words = set()
        for ti in span:
            kind, sidx = assign[ti]
            if kind in ("ok", "near", "sub"):
                for missing in range(cursor, sidx):
                    items.append({"k": "miss", "w": s_tok[missing]})
                cursor = max(cursor, sidx + 1)
            wi = t_word[ti]
            if wi in seen_words:
                continue
            seen_words.add(wi)
            w = words[wi]
            k = "fill" if kind == "ins" and t_tok[ti] in FILLERS else kind
            item = {"k": k, "w": w["w"], "s": w["s"], "e": w["e"]}
            if kind == "sub":
                item["x"] = s_tok[sidx]
            items.append(item)
        for missing in range(cursor, base + n_line):
            items.append({"k": "miss", "w": s_tok[missing]})

        # One entry per script token (None = not said), for lining takes up word by word. `pre` holds extra
        # or filler words said just before that token.
        cols = [None] * n_line
        pre = []
        for ti in span:
            kind, sidx = assign[ti]
            w = words[t_word[ti]]
            if kind == "ins":
                if not pre or pre[-1] != w["w"]:
                    pre.append(w["w"])
            elif kind in ("ok", "near", "sub") and cols[sidx - base] is None:
                cols[sidx - base] = {"k": kind, "w": w["w"], "s": w["s"], "e": w["e"], **({"pre": pre} if pre else {})}
                pre = []

        segs.append({
            "id": f"{clip_id}:{t_word[first]}",
            "clip": clip_id,
            "line": li,
            "take": tk,
            "start": words[t_word[first]]["s"],
            "end": words[t_word[last]]["e"],
            "coverage": round(len(matched) / max(1, n_line), 3),
            "accuracy": round(accuracy, 3),
            "subs": subs,
            "ins": ins,
            "fillers": fillers,
            "items": items,
            "cols": cols,
        })
    return segs
