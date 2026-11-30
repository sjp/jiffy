#!/usr/bin/env bash
# Rebuild the encoder-made fixtures in this directory. They are committed, so
# nothing runs this in CI; it is the record of how each file was made, with
# which tool, so a change to one can be made the same way.
#
#   bash src/test/fixtures/make.sh
#
# Needs ffmpeg, img2webp, apngasm and gifsicle (Debian: ffmpeg webp apngasm
# gifsicle).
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
img2webp -lossless -d 100 "$tmp/two0.png" "$tmp/two1.png" -o img2webp-2x1.webp >/dev/null 2>&1
apngasm apngasm-2x1.png "$tmp/two0.png" "$tmp/two1.png" 1 10 >/dev/null

# 8×8, four frames: a black background (transparent in the -alpha file) with a
# red pixel fixed at (7, 0), and a 2×2 white square stepping down the diagonal,
# at (2i, 2i) in frame i. The fixed pixel and the unchanged background are what
# lead each encoder to write later frames as smaller patches over the first.
# encoderFixtures.test.ts draws the same frames to check the decoded pixels.
moving() { # moving <name> <frame> <background hex> <bytes per pixel>
  local out="" alpha="" x y
  [ "$4" = 4 ] && alpha=ff
  for y in 0 1 2 3 4 5 6 7; do
    for x in 0 1 2 3 4 5 6 7; do
      if [ "$x" = 7 ] && [ "$y" = 0 ]; then
        out+="ff0000$alpha"
      elif [ $((x / 2)) = "$2" ] && [ $((y / 2)) = "$2" ]; then
        out+="ffffff$alpha"
      else
        out+="$3"
      fi
    done
  done
  printf "$(echo "$out" | sed 's/../\\x&/g')" >"$tmp/$1.raw"
  local fmt=rgb24
  [ "$4" = 4 ] && fmt=rgba
  ffmpeg -loglevel error -y -f rawvideo -pix_fmt "$fmt" -s 8x8 -i "$tmp/$1.raw" \
    -frames:v 1 "$tmp/$1.png"
}
for i in 0 1 2 3; do
  moving "m$i" "$i" 000000 3
  moving "a$i" "$i" 00000000 4
done

# A palette made from the frames themselves, so their colours survive exactly:
# by default ffmpeg maps to a fixed 256-colour palette, which has no pure white.
exact='split[a][b];[a]palettegen=reserve_transparent=0[p];[b][p]paletteuse=dither=none'

# Delays of 50, 100, 150 and 200ms, and three plays in all (two repeats).
for i in 0 1 2 3; do ffmpeg -loglevel error -y -i "$tmp/m$i.png" -vf "$exact" "$tmp/m$i.gif"; done
gifsicle -O3 --loopcount=2 \
  -d5 "$tmp/m0.gif" -d10 "$tmp/m1.gif" -d15 "$tmp/m2.gif" -d20 "$tmp/m3.gif" \
  >gifsicle-8x8.gif
img2webp -loop 3 -lossless \
  -d 50 "$tmp/m0.png" -d 100 "$tmp/m1.png" -d 150 "$tmp/m2.png" -d 200 "$tmp/m3.png" \
  -o img2webp-8x8.webp >/dev/null 2>&1
# Lossy, from frames with a transparent background: a frame with transparent
# pixels carries an ALPH chunk alongside its VP8.
img2webp -loop 3 -lossy -q 90 \
  -d 50 "$tmp/a0.png" -d 100 "$tmp/a1.png" -d 150 "$tmp/a2.png" -d 200 "$tmp/a3.png" \
  -o img2webp-alpha-8x8.webp >/dev/null 2>&1
for i in 0 1 2 3; do
  cp "$tmp/m$i.png" "$tmp/apng$i.png"
  echo "delay=$(((i + 1) * 5))/100" >"$tmp/apng$i.txt"
done
apngasm apngasm-8x8.png "$tmp/apng0.png" "$tmp/apng1.png" "$tmp/apng2.png" "$tmp/apng3.png" \
  -l3 >/dev/null

# ffmpeg at 10 frames a second, looping forever.
ffmpeg -loglevel error -y -framerate 10 -i "$tmp/m%d.png" -vf "$exact" -loop 0 ffmpeg-8x8.gif
ffmpeg -loglevel error -y -framerate 10 -i "$tmp/m%d.png" -plays 0 -f apng ffmpeg-8x8.png
