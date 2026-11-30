// Animated-AVIF sniff, kept apart from ./decodeAvif.
//
// The player checks for an animated AVIF before it picks a decoder (see
// ../content/decodeInWorker). That check is a few bytes of the ftyp box and needs
// none of the ImageDecoder strategy, so it lives here, where importing it
// doesn't bring the decoder along.

/** The four-character box type at `offset`. Callers bounds-check first. */
export function readCC(v: DataView, offset: number): string {
  return String.fromCharCode(
    v.getUint8(offset),
    v.getUint8(offset + 1),
    v.getUint8(offset + 2),
    v.getUint8(offset + 3),
  );
}

/**
 * Return true if bytes is an animated AVIF. Reads the ftyp box and treats the
 * file as animated when the major brand is 'avis' or 'avis' appears among the
 * compatible brands. (Major brand 'avif' alone is a still image.) This is a cheap
 * byte sniff — actual decode happens via ImageDecoder in decodeAvif.
 */
export function isAnimatedAvif(bytes: ArrayBuffer): boolean {
  if (bytes.byteLength < 16) return false;
  const v = new DataView(bytes);
  if (readCC(v, 4) !== "ftyp") return false;
  const ftypSize = Math.min(v.getUint32(0, false), bytes.byteLength);
  if (readCC(v, 8) === "avis") return true; // major brand
  // Compatible brands: 4-byte tags from offset 16 to the end of the ftyp box.
  for (let o = 16; o + 4 <= ftypSize; o += 4) {
    if (readCC(v, o) === "avis") return true;
  }
  return false;
}
