#!/usr/bin/env bash
# Rebuild the encoder-made fixtures in this directory. They are committed, so
# nothing runs this in CI; it is the record of how each file was made, with
# which tool, so a change to one can be made the same way.
#
#   bash src/test/fixtures/make.sh
#
# Needs ffmpeg (to write the source frames), img2webp, apngasm and gifsicle.
set -euo pipefail
cd "$(dirname "$0")"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# Raw RGB to a PNG frame: frame <name> <width>x<height> <hex bytes>.
frame() {
  printf "$(echo "$3" | sed 's/../\\x&/g')" >"$tmp/$1.rgb"
  ffmpeg -loglevel error -y -f rawvideo -pix_fmt rgb24 -s "$2" -i "$tmp/$1.rgb" \
    -frames:v 1 "$tmp/$1.png"
}

# 2×1, frame 0 = black|white and frame 1 = white|black, 100ms each: the same
# picture as gifFixture.ts, which is what lets the smoke test read the frame
# on screen off two pixels.
frame two0 2x1 000000ffffff
frame two1 2x1 ffffff000000
img2webp -lossless -d 100 "$tmp/two0.png" "$tmp/two1.png" -o img2webp-2x1.webp >/dev/null
apngasm apngasm-2x1.png "$tmp/two0.png" "$tmp/two1.png" 1 10 >/dev/null
