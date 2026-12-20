// Files from real encoders, through the real decoders.
//
// The other decoder tests build their input by hand, and a file built by hand
// follows the same reading of the spec as the parser it tests, so a misreading
// shared by both goes unnoticed. These come from gifsicle, ffmpeg, img2webp and
// apngasm (src/test/fixtures/make.sh says how), and each encoder makes its own
// choices about the same four frames: patches smaller than the canvas, unchanged
// pixels left transparent, dispose and blend modes, palettes, alpha.
//
// GIF and APNG are checked down to the pixel: GIF is decoded here, and each APNG
// frame the decoder rebuilds is read back by ../test/pngDecode, which checks it
// the way a browser would. Node can't decode VP8, so for WebP the timing is
// checked and so is each frame file the decoder rebuilds for the browser.

import assert from "node:assert/strict";
import { test } from "node:test";

import { copyFrame, FakeImageBitmap, installFakeCanvas, pixelAt } from "../test/fakeCanvas.ts";
import apngasmApng from "../test/fixtures/apngasm-8x8.png";
import ffmpegGif from "../test/fixtures/ffmpeg-8x8.gif";
import ffmpegApng from "../test/fixtures/ffmpeg-8x8.png";
import gifsicleGif from "../test/fixtures/gifsicle-8x8.gif";
import img2webp from "../test/fixtures/img2webp-8x8.webp";
import img2webpAlpha from "../test/fixtures/img2webp-alpha-8x8.webp";
import { decodePng } from "../test/pngDecode.ts";
import type { ImageFormat } from "./types.ts";

installFakeCanvas();

// PNG frame files decode to their real pixels; WebP ones are kept to inspect.
const softwareBitmap = globalThis.createImageBitmap;
let webpFrameFiles: Uint8Array[] = [];
globalThis.createImageBitmap = async (source: unknown) => {
  if (source instanceof Blob) {
    const bytes = new Uint8Array(await source.arrayBuffer());
    if (source.type === "image/png") return new FakeImageBitmap(decodePng(bytes));
    if (source.type === "image/webp") webpFrameFiles.push(bytes);
  }
  return softwareBitmap(source as ImageBitmapSource);
};

const { decode } = await import("./decode.ts");

const ab = (bytes: Uint8Array): ArrayBuffer =>
  bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;

type Rgba = [number, number, number, number];
const RED: Rgba = [255, 0, 0, 255];
const WHITE: Rgba = [255, 255, 255, 255];
const BLACK: Rgba = [0, 0, 0, 255];
const CLEAR: Rgba = [0, 0, 0, 0];

/**
 * Frame `i` of the fixtures' animation, as make.sh draws it: a red pixel at
 * (7, 0) and a 2×2 white square at (2i, 2i), on a black background.
 */
function expectedPixel(i: number, x: number, y: number): Rgba {
  if (x === 7 && y === 0) return RED;
  if (x >> 1 === i && y >> 1 === i) return WHITE;
  return BLACK;
}

interface Expected {
  /** What the decoder names the container, for the readout's tooltip. */
  format: ImageFormat;
  delays: number[];
  repeat: number;
  /** Whether the pixels can be checked (not for WebP; see the header). */
  pixels: boolean;
  /** Pixels of frame `i` that a browser shows as transparent, against the drawing. */
  cleared?: (i: number, x: number, y: number) => boolean;
}

async function check(name: string, bytes: Uint8Array, expected: Expected): Promise<void> {
  const { format, frames, source, duration, repeat } = await decode(ab(bytes));
  try {
    assert.equal(format, expected.format, `${name}: format`);
    assert.deepEqual(
      frames.map((f) => f.delay),
      expected.delays,
      `${name}: delays`,
    );
    assert.equal(
      duration,
      expected.delays.reduce((a, b) => a + b, 0),
      `${name}: duration`,
    );
    assert.equal(repeat, expected.repeat, `${name}: repeat count`);
    assert.equal(source.width, 8, `${name}: width`);
    assert.equal(source.height, 8, `${name}: height`);
    if (!expected.pixels) return;
    for (let i = 0; i < frames.length; i++) {
      const frame = await copyFrame(source, i);
      const wrong: string[] = [];
      for (let y = 0; y < 8; y++) {
        for (let x = 0; x < 8; x++) {
          const seen = pixelAt(frame, x, y);
          const want = expected.cleared?.(i, x, y) ? CLEAR : expectedPixel(i, x, y);
          if (seen.join() !== want.join())
            wrong.push(`(${x},${y}) ${seen.join()} not ${want.join()}`);
        }
      }
      assert.deepEqual(wrong, [], `${name}: frame ${i} pixels`);
    }
  } finally {
    source.close();
  }
}

// ---- GIF ------------------------------------------------------------------
// gifsicle -O3 writes frames 1-3 as 4×4 patches whose unchanged pixels are
// transparent; ffmpeg does much the same, with a 256-colour global palette.
await test("gifsicle's GIF decodes to the drawn frames", async () => {
  await check("gifsicle", gifsicleGif, {
    format: "GIF",
    delays: [50, 100, 150, 200],
    repeat: 2,
    pixels: true,
  });
});

await test("ffmpeg's GIF decodes to the drawn frames", async () => {
  await check("ffmpeg GIF", ffmpegGif, {
    format: "GIF",
    delays: [100, 100, 100, 100],
    repeat: Infinity,
    pixels: true,
  });
});

// ---- APNG -----------------------------------------------------------------
// apngasm: a palette with a transparent entry, and patches blended over the
// frame before. ffmpeg: RGB, patches that replace rather than blend, and frames
// 1 and 2 disposed to the background once shown. ffmpeg writes those as if
// that left the area black, which for an image with no alpha it may think it
// does, but the spec clears it to transparent and so do browsers: Chromium
// shows these holes in frames 2 and 3, checked when the fixture was made.
await test("apngasm's APNG decodes to the drawn frames", async () => {
  await check("apngasm", apngasmApng, {
    format: "APNG",
    delays: [50, 100, 150, 200],
    repeat: 2,
    pixels: true,
  });
});

const inBox = (x: number, y: number, left: number, size: number) =>
  x >= left && x < left + size && y >= left && y < left + size;
await test("ffmpeg's APNG decodes to the drawn frames, with the disposed holes cleared", async () => {
  await check("ffmpeg APNG", ffmpegApng, {
    format: "APNG",
    delays: [100, 100, 100, 100],
    repeat: Infinity,
    pixels: true,
    cleared: (i, x, y) =>
      (i >= 2 && inBox(x, y, 0, 4) && !(x === 7 && y === 0)) || (i === 3 && inBox(x, y, 4, 2)),
  });
});

// ---- WebP -----------------------------------------------------------------

/** The chunks of a RIFF body from `at` to `end`, checking that their sizes add up. */
function riffChunks(bytes: Uint8Array, at: number, end: number): Array<[string, Uint8Array]> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const chunks: Array<[string, Uint8Array]> = [];
  while (at < end) {
    assert.ok(at + 8 <= end, "a chunk header fits");
    const size = view.getUint32(at + 4, true);
    assert.ok(at + 8 + size <= end, "a chunk fits");
    chunks.push([
      String.fromCharCode(...bytes.subarray(at, at + 4)),
      bytes.subarray(at + 8, at + 8 + size),
    ]);
    at += 8 + size + (size & 1);
  }
  assert.equal(at, end, "the chunks fill the container exactly");
  return chunks;
}

/** A file's RIFF/WEBP header checked and its top-level chunks returned. */
function webpChunks(bytes: Uint8Array): Array<[string, Uint8Array]> {
  assert.equal(String.fromCharCode(...bytes.subarray(0, 4)), "RIFF");
  assert.equal(String.fromCharCode(...bytes.subarray(8, 12)), "WEBP");
  const size = new DataView(bytes.buffer, bytes.byteOffset).getUint32(4, true);
  assert.equal(size, bytes.length - 8, "the RIFF size is the rest of the file");
  return riffChunks(bytes, 12, bytes.length);
}

const u24 = (b: Uint8Array, at: number) => b[at]! | (b[at + 1]! << 8) | (b[at + 2]! << 16);

/**
 * Each frame file the decoder handed to `createImageBitmap` has to be a WebP a
 * browser accepts on its own: the ANMF's image chunks verbatim, behind a VP8X
 * that declares the frame's own size and its alpha when there is an ALPH.
 */
async function checkWebP(name: string, bytes: Uint8Array, expected: Expected): Promise<void> {
  webpFrameFiles = [];
  await check(name, bytes, expected);
  const anmfs = webpChunks(bytes).filter(([cc]) => cc === "ANMF");
  assert.equal(webpFrameFiles.length, anmfs.length, `${name}: one frame file per ANMF`);
  for (const [i, [, anmf]] of anmfs.entries()) {
    const width = u24(anmf, 6) + 1;
    const height = u24(anmf, 9) + 1;
    const inner = riffChunks(anmf, 16, anmf.length);
    const file = webpChunks(webpFrameFiles[i]!);
    const hasAlpha = inner.some(([cc]) => cc === "ALPH");
    if (hasAlpha) {
      const [cc, vp8x] = file[0]!;
      assert.equal(cc, "VP8X", `${name}: frame ${i} starts with a VP8X for its alpha`);
      assert.equal(vp8x[0]! & 0x10, 0x10, `${name}: frame ${i}'s VP8X declares alpha`);
      assert.equal(u24(vp8x, 4) + 1, width, `${name}: frame ${i}'s VP8X width`);
      assert.equal(u24(vp8x, 7) + 1, height, `${name}: frame ${i}'s VP8X height`);
    }
    const body = hasAlpha ? file.slice(1) : file;
    assert.deepEqual(
      body.map(([cc, data]) => [cc, [...data]]),
      inner.map(([cc, data]) => [cc, [...data]]),
      `${name}: frame ${i} carries the ANMF's image chunks unchanged`,
    );
  }
}

// img2webp: lossless, then lossy with an alpha channel; both write frames 1-3
// as patches, and in the lossy one some frames carry ALPH and some don't.
await test("img2webp's lossless WebP keeps its timing and frame files", async () => {
  await checkWebP("img2webp", img2webp, {
    format: "WebP",
    delays: [50, 100, 150, 200],
    repeat: 2,
    pixels: false,
  });
});

await test("img2webp's lossy WebP with alpha keeps its timing and frame files", async () => {
  await checkWebP("img2webp with alpha", img2webpAlpha, {
    format: "WebP",
    delays: [50, 100, 150, 200],
    repeat: 2,
    pixels: false,
  });
});
