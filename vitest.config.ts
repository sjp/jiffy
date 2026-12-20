// Unit-test config. The app itself is built by esbuild (scripts/build.mjs);
// Vite is only the test runner's transform pipeline here.
import { globSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";

import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";

/**
 * Loads the non-JS imports the way the esbuild app build does, so the sources
 * need no Vite-specific `?raw`/`?inline` suffixes: a stylesheet as its text (the
 * controls mount injects controls.css into a shadow root) and an image as its
 * bytes (the encoder-made fixtures in src/test/fixtures). Left to itself, Vite
 * would treat the first as a stylesheet to apply and the second as an asset URL.
 */
function rawImports(): Plugin {
  // Resolved ids get this suffix so they no longer end in `.css`: Vite's and
  // Vitest's own CSS handling key on the extension, and would replace the module.
  const suffix = ".jiffy-raw.js";
  return {
    name: "jiffy:raw-imports",
    enforce: "pre",
    async resolveId(source, importer) {
      if (!/\.(?:css|gif|png|webp)$/.test(source)) return null;
      const resolved = await this.resolve(source, importer, { skipSelf: true });
      return resolved ? resolved.id + suffix : null;
    },
    async load(id) {
      if (!id.endsWith(suffix)) return null;
      const file = id.slice(0, -suffix.length);
      if (file.endsWith(".css")) {
        return `export default ${JSON.stringify(await readFile(file, "utf8"))};`;
      }
      const base64 = (await readFile(file)).toString("base64");
      return `export default Uint8Array.from(atob(${JSON.stringify(base64)}), (c) => c.charCodeAt(0));`;
    },
  };
}

// While the suite moves over, files still on `node:test` belong to
// scripts/test.mjs and are left out here.
const notYetMoved = globSync("src/**/*.test.{ts,tsx}").filter(
  (file) => !/from "vitest"/.test(readFileSync(file, "utf8")),
);

export default defineConfig({
  plugins: [rawImports()],
  // The Preact automatic runtime, set here to match scripts/build.mjs rather
  // than left for Vite to infer from tsconfig.json.
  oxc: { jsx: { runtime: "automatic", importSource: "preact" } },
  test: {
    include: ["src/**/*.test.{ts,tsx}"],
    exclude: notYetMoved,
    environment: "node",
    setupFiles: ["src/test/quiet.ts"],
    // A passing test's console output is noise; a failing one's is evidence.
    silent: process.env["JIFFY_TEST_VERBOSE"] ? false : "passed-only",
  },
});
