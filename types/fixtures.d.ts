// Image fixtures are loaded as raw bytes (tests only — see the plugin in
// vitest.config.ts).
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
