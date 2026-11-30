// Image fixtures are loaded as raw bytes (esbuild `binary` loader, test bundles
// only — see scripts/test.mjs).
declare module "*.gif" {
  const bytes: Uint8Array;
  export default bytes;
}
declare module "*.png" {
  const bytes: Uint8Array;
  export default bytes;
}
declare module "*.webp" {
  const bytes: Uint8Array;
  export default bytes;
}
