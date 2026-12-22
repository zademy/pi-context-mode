#!/usr/bin/env bash
# Regenerates the architecture GIF and its static PNG from the D2 source.
#
# Needs d2 v0.12 or newer (brew install d2) and ffmpeg 5.1 or newer.
#
# D2's own GIF exporter refuses this diagram: at 60 frames per second the
# animation exceeds its encoder's cumulative-pixel limit. So D2 renders the
# boards to video, with the icon streams and transitions intact, and ffmpeg
# turns that into a looping GIF. Twelve frames per second is enough for the
# slow fades and moving icons here; the design is flat, so a 48-colour palette
# costs nothing visually and keeps the file small.
#
# Exit status: 0 when both files were written, 2 when a tool is missing.
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SOURCE="$REPO_DIR/docs/images/pi-context-mode-flow.d2"
GIF="$REPO_DIR/docs/images/pi-context-mode-flow.gif"
PNG="$REPO_DIR/docs/images/pi-context-mode-flow.png"
FPS="${FLOW_FPS:-12}"
WIDTH="${FLOW_WIDTH:-960}"
COLORS="${FLOW_COLORS:-48}"
# 1 is the pace D2 renders at (about 5 s per board); 1.5 plays faster, 0.8 slower.
SPEED="${FLOW_SPEED:-1}"

for tool in d2 ffmpeg; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "BLOCKED: $tool is not on PATH" >&2
    exit 2
  fi
done

cd "$REPO_DIR" || exit 2
d2 fmt "$SOURCE"
d2 validate --warn unmatched-glob --warn overwritten-style "$SOURCE"
# Shapes must stay anchored from board to board; the lint catches re-layouts
# and mass changes that would read as a jump or a flash.
d2 lint --motion "$SOURCE"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# A still export refuses a source that carries animation timing: strip it.
# The PNG is the root board for readers and printers that skip motion.
sed -e '/animate-interval/d' -e '/animate-duration/d' "$SOURCE" > "$WORK/static.d2"
d2 --layout=tala --target "" --scale 0.37 "$WORK/static.d2" "$PNG"

d2 "$SOURCE" "$WORK/flow.mp4"
ffmpeg -v error -y -i "$WORK/flow.mp4" \
  -vf "setpts=PTS/$SPEED,fps=$FPS,scale=$WIDTH:-1:flags=lanczos,split[s0][s1];[s0]palettegen=max_colors=$COLORS:stats_mode=diff[p];[s1][p]paletteuse=dither=none:diff_mode=rectangle" \
  -gifflags +offsetting+transdiff -loop 0 "$GIF"
chmod 644 "$GIF" "$PNG"

ls -la "$GIF" "$PNG"
