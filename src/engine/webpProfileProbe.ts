// Does this browser apply the colour profile of an animated WebP?
//
// Firefox does. Chromium shows such a file as if it had no profile, though it does
// apply one to a still WebP, which is what a frame is once it is wrapped in a file
// of its own. So a frame may only be given the animation's profile where the page
// shows the animation with it. Asked of the browser rather than assumed by name, as
// Chromium may come to apply it, and Firefox has a setting that turns it off.

/**
 * An animated WebP of two 1×1 frames, both pure red (255, 0, 0), with a 276-byte
 * ICC profile: sRGB's primaries with red and green exchanged, and linear curves.
 * A browser that applies it shows pure green.
 */
const PROBE = `
  UklGRqABAABXRUJQVlA4WAoAAAAiAAAAAAAAAAAASUNDUBQBAAAAAAEUAAAAAAIQAABtbnRyUkdCIFhZWiAAAAAA
  AAAAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA9tYAAQAAAADTLQAAAAAAAAAAAAAAAAAA
  AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAZyWFlaAAAAzAAAABRnWFlaAAAA4AAAABRiWFla
  AAAA9AAAABRyVFJDAAABCAAAAAxnVFJDAAABCAAAAAxiVFJDAAABCAAAAAxYWVogAAAAAAAAYpYAALeHAAAY3FhZ
  WiAAAAAAAABvpAAAOPYAAAOPWFlaIAAAAAAAACSiAAAPgwAAts9jdXJ2AAAAAAAAAABBTklNBgAAAP////8AAEFO
  TUYoAAAAAAAAAAAAAAAAAAAAZAAAAFZQOEwPAAAALwAAAAAHEP2P/gciov8BAEFOTUYoAAAAAAAAAAAAAAAAAAAA
  ZAAAAFZQOEwPAAAALwAAAAAHEP2P/gciov8BAA==
`;

/** How large the probe is drawn, to have more than one pixel to go by. */
const SIZE = 4;

/**
 * Whether the browser applies the profile of an animated WebP.
 *
 * `createImageBitmap` decodes an animation's first frame as an `<img>` does, and
 * is there in a worker too. Red that stays red is the one clear no. With
 * `privacy.resistFingerprinting` on, Firefox answers a script that reads a canvas
 * with noise; it applies profiles then as well, so anything but red counts as a yes.
 */
export async function appliesAnimatedWebPProfile(): Promise<boolean> {
  const bytes = Uint8Array.from(atob(PROBE.replace(/\s/g, "")), (c) => c.charCodeAt(0));
  try {
    const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/webp" }));
    const ctx = new OffscreenCanvas(SIZE, SIZE).getContext("2d");
    if (!ctx) return false;
    ctx.drawImage(bitmap, 0, 0, SIZE, SIZE);
    bitmap.close();
    const { data } = ctx.getImageData(0, 0, SIZE, SIZE);
    for (let i = 0; i < data.length; i += 4) {
      if (data[i]! < 192 || data[i + 1]! > 64 || data[i + 2]! > 64) return true;
    }
  } catch (err) {
    console.debug("[jiffy] couldn't tell whether WebP colour profiles apply", err);
  }
  return false;
}
