#!/bin/bash
# Makes small upload proxies for the amilooking team server.
#
#   tools/make-proxies.sh ~/Footage/shoot            # proxies go to ~/Footage/shoot/amilooking proxies/
#   tools/make-proxies.sh clip1.mov clip2.mxf        # or name the files
#
# Each proxy is 720p H.264 (about 1 GB an hour), keeps the original's frame rate, timecode and audio channels,
# and is tagged with the original's name and size, so amilooking exports and the Premiere panel link your cut
# back to the originals. Needs ffmpeg: brew install ffmpeg
set -uo pipefail

if ! command -v ffmpeg >/dev/null || ! command -v ffprobe >/dev/null; then
  echo "ffmpeg isn't installed. Install it with:  brew install ffmpeg" >&2
  exit 1
fi
if [ $# -eq 0 ]; then
  if command -v osascript >/dev/null; then
    dir=$(osascript -e 'POSIX path of (choose folder with prompt "Choose the folder with your clips")' 2>/dev/null) || exit 1
    set -- "$dir"
  else
    echo "usage: $0 FOLDER | FILE..." >&2
    exit 1
  fi
fi

files=()
if [ $# -eq 1 ] && [ -d "$1" ]; then
  src_dir=${1%/}
  out_dir="$src_dir/amilooking proxies"
  shopt -s nullglob nocaseglob
  for f in "$src_dir"/*.{mp4,mov,m4v,mkv,webm,avi,mts,m2ts,mxf}; do
    case "$f" in *.proxy.mp4) ;; *) files+=("$f") ;; esac
  done
  shopt -u nullglob nocaseglob
else
  out_dir="$(cd "$(dirname "$1")" && pwd)/amilooking proxies"
  files=("$@")
fi
[ ${#files[@]} -gt 0 ] || { echo "No video files found." >&2; exit 1; }
mkdir -p "$out_dir"

# Hardware H.264 on a Mac; libx264 elsewhere.
if ffmpeg -hide_banner -encoders 2>/dev/null | grep -q h264_videotoolbox; then
  venc=(-c:v h264_videotoolbox -b:v 3M -maxrate 4M -allow_sw 1)
else
  venc=(-c:v libx264 -preset veryfast -crf 24)
fi

n=0 failed=0
for f in "${files[@]}"; do
  n=$((n + 1))
  name=$(basename "$f")
  out="$out_dir/$name.proxy.mp4"
  if [ -s "$out" ]; then echo "[$n/${#files[@]}] $name: proxy already exists, skipping"; continue; fi
  probe=$(ffprobe -v error -select_streams v:0 -show_entries stream=width,height:stream_tags=timecode:format_tags=timecode -of default=nw=1 "$f")
  w=$(sed -n 's/^width=//p' <<<"$probe" | head -1)
  h=$(sed -n 's/^height=//p' <<<"$probe" | head -1)
  tc=$(sed -n 's/^TAG:timecode=//p' <<<"$probe" | head -1)
  [ -n "$tc" ] || tc=$(ffprobe -v error -show_entries stream_tags=timecode -of default=nw=1:nk=1 "$f" | head -1)
  tcargs=()
  [ -n "$tc" ] && tcargs=(-timecode "$tc")
  echo "[$n/${#files[@]}] $name (${w}x${h}${tc:+, TC $tc})"
  # Same frame rate and start as the original so cut points land on the same frames; audio keeps its channels.
  if ffmpeg -v error -stats -nostdin -y -i "$f" -map 0:v:0 -map '0:a?' -sn -dn \
      -vf "scale=-2:'min(720,ih)'" "${venc[@]}" -pix_fmt yuv420p -fps_mode passthrough \
      -c:a aac -b:a 160k "${tcargs[@]}" -map_metadata 0 \
      -movflags +faststart+use_metadata_tags -metadata "amilooking_source=name=$name;width=$w;height=$h" \
      "$out.part.mp4"; then
    mv "$out.part.mp4" "$out"
  else
    rm -f "$out.part.mp4"
    echo "  failed: $name" >&2
    failed=$((failed + 1))
  fi
done

echo
echo "Proxies are in: $out_dir"
[ "$failed" -eq 0 ] || echo "$failed file(s) failed; see the messages above." >&2
command -v open >/dev/null && open "$out_dir"
exit $((failed > 0))
