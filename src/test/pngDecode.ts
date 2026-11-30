// A minimal PNG reader for headless tests, so a PNG that a decoder writes can be
// checked the way a browser would read it rather than by its bytes alone.
//
// The APNG decoder rebuilds each frame as a standalone PNG for
// `createImageBitmap`. Node has no image decoding, so without this the fake
// canvas hands back an empty bitmap for every one of them and only the
// bookkeeping gets tested. This reads one back into RGBA: every chunk's CRC
// checked (as a browser's PNG decoder does), the image data inflated and
// unfiltered, and palette, transparency and grey expanded.
//
// 8-bit, non-interlaced images only, which is what the fixtures' encoders write;
// anything else throws rather than being read wrongly.
import { crc32, inflateSync } from "node:zlib";

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
/** Channels per pixel for each colour type: grey, RGB, palette, grey+alpha, RGBA. */
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

export interface DecodedPng {
  width: number;
  height: number;
  /** RGBA, row-major, not premultiplied. */
  data: Uint8ClampedArray;
}

const paeth = (a: number, b: number, c: number): number => {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};

export function decodePng(bytes: Uint8Array): DecodedPng {
  for (const [i, b] of SIGNATURE.entries()) {
    if (bytes[i] !== b) throw new Error("png: bad signature");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width = 0;
  let height = 0;
  let colourType = -1;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let ended = false;

  for (let at = 8; at < bytes.length && !ended;) {
    if (at + 12 > bytes.length) throw new Error("png: truncated chunk header");
    const length = view.getUint32(at);
    const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
    const end = at + 12 + length;
    if (end > bytes.length) throw new Error(`png: ${type} runs past the end`);
    const data = bytes.subarray(at + 8, at + 8 + length);
    if (crc32(bytes.subarray(at + 4, at + 8 + length)) !== view.getUint32(at + 8 + length)) {
      throw new Error(`png: bad CRC on ${type}`);
    }
    switch (type) {
      case "IHDR": {
        const ihdr = new DataView(data.buffer, data.byteOffset, data.byteLength);
        width = ihdr.getUint32(0);
        height = ihdr.getUint32(4);
        const depth = data[8];
        colourType = data[9]!;
        if (depth !== 8) throw new Error(`png: bit depth ${depth} is not supported`);
        if (CHANNELS[colourType] === undefined) throw new Error(`png: colour type ${colourType}`);
        if (data[12] !== 0) throw new Error("png: interlaced images are not supported");
        break;
      }
      case "PLTE":
        palette = data;
        break;
      case "tRNS":
        trns = data;
        break;
      case "IDAT":
        idat.push(data);
        break;
      case "IEND":
        ended = true;
        break;
    }
    at = end;
  }
  if (!ended) throw new Error("png: no IEND");
  if (width === 0 || height === 0) throw new Error("png: no IHDR");
  if (colourType === 3 && !palette) throw new Error("png: palette image without PLTE");

  const channels = CHANNELS[colourType]!;
  const stride = width * channels;
  const raw = inflateSync(Buffer.concat(idat));
  if (raw.length !== height * (stride + 1)) throw new Error("png: wrong amount of image data");

  // Unfilter in place into `samples`, one scanline at a time.
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const row = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? samples[row + x - channels]! : 0;
      const b = y > 0 ? samples[row - stride + x]! : 0;
      const c = x >= channels && y > 0 ? samples[row - stride + x - channels]! : 0;
      const predictor = [0, a, b, (a + b) >> 1, paeth(a, b, c)][filter];
      if (predictor === undefined) throw new Error(`png: filter type ${filter}`);
      samples[row + x] = (line[x]! + predictor) & 0xff;
    }
  }

  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const s = samples.subarray(i * channels, (i + 1) * channels);
    let rgba: number[];
    switch (colourType) {
      case 0:
        rgba = [s[0]!, s[0]!, s[0]!, trns !== null && trns[1] === s[0] ? 0 : 255];
        break;
      case 2: {
        const keyed = trns !== null && trns[1] === s[0] && trns[3] === s[1] && trns[5] === s[2];
        rgba = [s[0]!, s[1]!, s[2]!, keyed ? 0 : 255];
        break;
      }
      case 3: {
        const index = s[0]!;
        if (index * 3 + 2 >= palette!.length) throw new Error(`png: index ${index} past PLTE`);
        const p = palette!.subarray(index * 3, index * 3 + 3);
        rgba = [p[0]!, p[1]!, p[2]!, trns?.[index] ?? 255];
        break;
      }
      case 4:
        rgba = [s[0]!, s[0]!, s[0]!, s[1]!];
        break;
      default:
        rgba = [s[0]!, s[1]!, s[2]!, s[3]!];
    }
    data.set(rgba, i * 4);
  }
  return { width, height, data };
}
