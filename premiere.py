"""FCP7 XML (xmeml v4), which Premiere Pro imports via File > Import."""

from pathlib import Path
from urllib.parse import quote
from xml.sax.saxutils import escape


def rate_of(fps: float) -> tuple[int, bool]:
    for nominal in (24, 30, 60, 120):
        if abs(fps - nominal * 1000 / 1001) < 0.01:
            return nominal, True
    return int(round(fps)), False


def _rate(fps: float) -> str:
    tb, ntsc = rate_of(fps)
    return f"<rate><timebase>{tb}</timebase><ntsc>{'TRUE' if ntsc else 'FALSE'}</ntsc></rate>"


def _timecode(fps: float, tc: str | None) -> str:
    tb, ntsc = rate_of(fps)
    drop = bool(tc and ";" in tc)
    string = tc or "00:00:00:00"
    frame = 0
    try:
        h, m, s, f = (int(x) for x in string.replace(";", ":").split(":"))
        frame = ((h * 60 + m) * 60 + s) * tb + f
        if drop:
            total_minutes = h * 60 + m
            frame -= 2 * (total_minutes - total_minutes // 10) * (tb // 30)
    except ValueError:
        string = "00:00:00:00"
    return (f"<timecode>{_rate(fps)}<string>{escape(string)}</string><frame>{frame}</frame>"
            f"<displayformat>{'DF' if drop else 'NDF'}</displayformat></timecode>")


def _pathurl(path: Path) -> str:
    return "file://localhost" + quote(str(path.resolve()))


def build(name: str, ranges: list[dict], clips: dict, default_fps: float = 29.97) -> str:
    """ranges: [{clip, start, end, markers: [{start, end?, name, comment?}]}], all in source seconds,
    in sequence order. clips: clip_id -> {"path": Path, "name": str, "info": probe dict}.
    Audio-only sources (voiceover) go on audio tracks only and are timed at the sequence rate."""
    markers = []
    first_video = next((clips[r["clip"]]["info"] for r in ranges if clips[r["clip"]]["info"].get("has_video", True)), None)
    seq_fps = first_video["fps"] if first_video else default_fps
    width, height = (first_video["width"], first_video["height"]) if first_video else (1920, 1080)
    n_audio = max(1, max(min(2, clips[r["clip"]]["info"]["audio_channels"]) for r in ranges))

    file_ids: dict[str, str] = {}
    video_items, audio_items = [], [[] for _ in range(n_audio)]
    seq_pos = 0
    item_no = 0

    for r in ranges:
        c = clips[r["clip"]]
        info = c["info"]
        has_video = info.get("has_video", True)
        fps = info["fps"] if has_video else seq_fps
        src_total = int(round(info["duration"] * fps))
        src_in = max(0, int(round(r["start"] * fps)))
        src_out = min(src_total, int(round(r["end"] * fps)))
        length_seq = int(round((src_out - src_in) / fps * seq_fps))
        if length_seq <= 0:
            continue
        start, end = seq_pos, seq_pos + length_seq
        seq_pos = end
        for m in r.get("markers", []):
            m_in = start + int(round((m["start"] - src_in / fps) * seq_fps))
            m_out = start + int(round((m["end"] - src_in / fps) * seq_fps)) if m.get("end") is not None else -1
            if start <= m_in < end:
                markers.append((m["name"], m.get("comment", ""), m_in, min(m_out, end) if m_out >= 0 else -1))

        if r["clip"] in file_ids:
            file_xml = f'<file id="{file_ids[r["clip"]]}"/>'
        else:
            fid = f"file-{len(file_ids) + 1}"
            file_ids[r["clip"]] = fid
            audio_xml = ""
            if info["has_audio"]:
                audio_xml = (f"<audio><samplecharacteristics><depth>16</depth><samplerate>{info['audio_rate']}</samplerate>"
                             f"</samplecharacteristics><channelcount>{info['audio_channels']}</channelcount></audio>")
            video_xml = ""
            if has_video:
                video_xml = (f"<video><samplecharacteristics>{_rate(fps)}<width>{info['width']}</width>"
                             f"<height>{info['height']}</height><pixelaspectratio>square</pixelaspectratio>"
                             f"<fielddominance>none</fielddominance></samplecharacteristics></video>")
            file_xml = (
                f'<file id="{fid}"><name>{escape(c["name"])}</name><pathurl>{escape(_pathurl(c["path"]))}</pathurl>'
                f"{_rate(fps)}<duration>{src_total}</duration>{_timecode(fps, info.get('timecode'))}"
                f"<media>{video_xml}{audio_xml}</media></file>"
            )

        n_ch = min(2, info["audio_channels"]) if info["has_audio"] else 0
        n_v = 1 if has_video else 0
        ids = [f"clipitem-{item_no + k + 1}" for k in range(n_v + n_ch)]
        item_no += n_v + n_ch
        links = []
        if has_video:
            links.append(f"<link><linkclipref>{ids[0]}</linkclipref><mediatype>video</mediatype>"
                         f"<trackindex>1</trackindex><clipindex>{len(video_items) + 1}</clipindex></link>")
        for ch in range(n_ch):
            links.append(f"<link><linkclipref>{ids[n_v + ch]}</linkclipref><mediatype>audio</mediatype>"
                         f"<trackindex>{ch + 1}</trackindex><clipindex>{len(audio_items[ch]) + 1}</clipindex>"
                         f"<groupindex>1</groupindex></link>")
        links_xml = "".join(links) if len(links) > 1 else ""
        common = (f"<name>{escape(c['name'])}</name><enabled>TRUE</enabled><duration>{src_total}</duration>"
                  f"{_rate(fps)}<start>{start}</start><end>{end}</end><in>{src_in}</in><out>{src_out}</out>")

        if has_video:
            video_items.append(f'<clipitem id="{ids[0]}">{common}{file_xml}{links_xml}</clipitem>')
        for ch in range(n_ch):
            file_ref = file_xml if (not has_video and ch == 0) else f'<file id="{file_ids[r["clip"]]}"/>'
            audio_items[ch].append(
                f'<clipitem id="{ids[n_v + ch]}">{common}{file_ref}'
                f"<sourcetrack><mediatype>audio</mediatype><trackindex>{ch + 1}</trackindex></sourcetrack>"
                f"{links_xml}</clipitem>"
            )

    marker_xml = "".join(
        f"<marker><name>{escape(n)}</name><comment>{escape(cm)}</comment><in>{i}</in><out>{o}</out></marker>"
        for n, cm, i, o in markers
    )

    audio_tracks = "".join(f"<track>{''.join(items)}</track>" for items in audio_items)
    return (
        '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE xmeml>\n<xmeml version="4">'
        f'<sequence id="sequence-1"><name>{escape(name)}</name><duration>{seq_pos}</duration>{_rate(seq_fps)}'
        f"{_timecode(seq_fps, None)}"
        f"<media><video><format><samplecharacteristics>{_rate(seq_fps)}<width>{width}</width><height>{height}</height>"
        f"<pixelaspectratio>square</pixelaspectratio><fielddominance>none</fielddominance></samplecharacteristics></format>"
        f"<track>{''.join(video_items)}</track></video>"
        f"<audio><numOutputChannels>2</numOutputChannels><format><samplecharacteristics><depth>16</depth>"
        f"<samplerate>48000</samplerate></samplecharacteristics></format>{audio_tracks}</audio></media>"
        f"{marker_xml}</sequence></xmeml>\n"
    )
