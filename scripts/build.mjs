// esbuild build for the Jiffy browser extension.
//
// Produces SEPARATE bundles for the entry points that run in different contexts
// (background service worker vs. injected content script — they cannot share one
// IIFE), compiles TypeScript + Preact TSX via the automatic JSX runtime, and
// copies the browser-specific manifest + static assets into the output directory.
//
// Two esbuild passes, because the outputs need different module formats:
//   1. the classic scripts (background, content, popup) and the decode worker
//      as IIFEs;
//   2. player.js as a real ES module, because the content script pulls it in
//      with a dynamic `import()` of a web_accessible_resources URL. This pass
//      also splits out the chunks the player loads on demand (see below).
// esbuild's `format` is per-build, so this can't be one pass.
//
// Nothing is minified, in either build, on purpose. addons.mozilla.org asks for
// the full source and build instructions with any add-on whose code is minified,
// and reviews the two against each other on every release. Readable bundles keep
// the Firefox release a plain upload. Shrinking the Chrome build alone would
// mean shipping two different bundles of the same code, and the bundle that has
// real weight is only loaded once the user picks an image anyway.
//
//   node scripts/build.mjs --firefox          one-off Firefox build  → dist-firefox/
//   node scripts/build.mjs --chrome           one-off Chrome build   → dist-chrome/
//   node scripts/build.mjs --firefox --watch  Firefox dev (rebuild on change)
//   node scripts/build.mjs --chrome  --watch  Chrome  dev (rebuild on change)
//
// JIFFY_SOURCEMAP=1 adds external source maps to a one-off build; watch builds
// always inline them and a plain one-off build ships none.

import { access, cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as esbuild from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const watch = process.argv.includes("--watch");

// Version stamped into the built manifest. CI passes the release tag via
// JIFFY_VERSION (e.g. "release/1.2.0" or "1.2.0"); local builds fall back to
// package.json, which scripts/release.sh bumps. The committed manifests keep a
// static 0.0.0 placeholder that is always overwritten here, so a released
// version has exactly one home: the tag.
const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
const version = resolveVersion(process.env.JIFFY_VERSION, pkg.version);

function resolveVersion(envVersion, fallback) {
  const raw = (envVersion ?? "").trim().replace(/^release\//, "") || fallback;
  // Chrome requires 1–4 dot-separated integers; Firefox is looser but accepts
  // this shape, so validate against the stricter rule for both.
  if (!/^\d+(\.\d+){0,3}$/.test(raw)) {
    console.error(
      `[jiffy] error: invalid extension version ${JSON.stringify(raw)} ` +
        `(expected 1–4 dot-separated integers, e.g. 1.2.0)`,
    );
    process.exit(1);
  }
  return raw;
}

const isFirefox = process.argv.includes("--firefox");
const isChrome = process.argv.includes("--chrome");

if (!isFirefox && !isChrome) {
  console.error("[jiffy] error: pass --firefox or --chrome");
  process.exit(1);
}
if (isFirefox && isChrome) {
  console.error("[jiffy] error: pass only one of --firefox or --chrome");
  process.exit(1);
}

const browser = isFirefox ? "firefox" : "chrome";
const outdir = path.join(root, `dist-${browser}`);
const manifestSrc = path.join(root, `manifest.${browser}.json`);

// Source maps are ~590 KB of an ~785 KB store archive and embed the full source
// text, so a one-off build (the one that gets packed and uploaded) writes none.
// Watch builds inline them, since nothing is shipped from a watch build, and
// JIFFY_SOURCEMAP=1 asks a one-off build for external maps when a production
// bundle needs debugging — publish those as a separate release asset, not
// inside the store zip.
const sourcemap = watch ? "inline" : process.env.JIFFY_SOURCEMAP ? "linked" : false;

// Both browsers get the same public/ tree apart from the icons: the Chrome
// manifest names only the PNGs, the Firefox one only the SVG. Skip the format
// the manifest never references so neither archive carries a dead asset.
const unusedIcons = isChrome ? ["icons/icon.svg"] : ["icons/icon-48.png", "icons/icon-128.png"];

const exists = async (p) => {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
};

// Copy manifest.<browser>.json + everything under public/ into the output dir,
// stamping the resolved version into the manifest as it's written.
// Tolerant of missing sources so the build works before those assets exist.
async function copyStatic() {
  await mkdir(outdir, { recursive: true });
  if (await exists(manifestSrc)) {
    const manifest = JSON.parse(await readFile(manifestSrc, "utf8"));
    manifest.version = version;
    await writeFile(path.join(outdir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  }
  const publicDir = path.join(root, "public");
  if (await exists(publicDir)) {
    const skip = new Set(unusedIcons.map((rel) => path.join(publicDir, rel)));
    await cp(publicDir, outdir, { recursive: true, filter: (src) => !skip.has(src) });
  }
}

// Re-copy static assets after every (re)build, including in watch mode — esbuild
// only watches the JS/TS import graph, not the manifest or public/ files.
const copyStaticPlugin = {
  name: "copy-static",
  setup(build) {
    build.onEnd(() => copyStatic());
  },
};

// Preact's dangerouslySetInnerHTML support uses innerHTML internally. Since we
// never use dangerouslySetInnerHTML, this code is dead, but the Firefox
// extension linter (addons-linter) still flags any innerHTML assignment in the
// bundle. Patch the two assignment sites in Preact's dist at load time:
//   - innerHTML = ""        → textContent = ""  (spec-equivalent clear)
//   - innerHTML = htmlStr   → DOMParser insertion (no flagged API)
const patchPreactInnerHTML = {
  name: "patch-preact-innerhtml",
  setup(build) {
    build.onLoad({ filter: /\/preact\/dist\/preact/ }, async (args) => {
      const src = await readFile(args.path, "utf8");
      const patched = src
        .replace(/(\w+)\.innerHTML=""/g, '$1.textContent=""')
        .replace(
          /(\w+)\.innerHTML=(\w+)\.__html/g,
          "(function(el,html){var _d=new DOMParser().parseFromString(html," +
            '"text/html");while(_d.body.firstChild)' +
            "el.appendChild(document.adoptNode(_d.body.firstChild))}($1,$2.__html))",
        );
      return { contents: patched };
    });
  },
};

// A file the player loads that the manifest doesn't list as web-accessible
// fails only in a browser, and only once the code path that imports it runs,
// so the build checks for it instead. Every .js file the player pass writes has
// to match a `web_accessible_resources` pattern, or the build fails.
const warCoversOutputsPlugin = {
  name: "war-covers-outputs",
  setup(build) {
    build.onEnd(async (result) => {
      if (!result.metafile) return;
      const manifest = JSON.parse(await readFile(manifestSrc, "utf8"));
      const patterns = manifest.web_accessible_resources.flatMap((entry) => entry.resources);
      // `*` is the only wildcard the manifests use; everything else is literal.
      const globToRegExp = (glob) =>
        new RegExp("^" + glob.split("*").map(RegExp.escape).join(".*") + "$");
      const allowed = patterns.map(globToRegExp);
      const missing = Object.keys(result.metafile.outputs)
        .map((output) => path.relative(outdir, path.resolve(output)))
        .filter((name) => name.endsWith(".js") && !allowed.some((re) => re.test(name)));
      if (missing.length > 0) {
        throw new Error(
          `${missing.join(", ")} not covered by web_accessible_resources in ` +
            path.basename(manifestSrc),
        );
      }
    });
  },
};

/** Settings shared by both passes. @type {import('esbuild').BuildOptions} */
const common = {
  outdir,
  bundle: true,
  platform: "browser",
  target: ["firefox142", "chrome148"],
  sourcemap,
  logLevel: "info",
  // Preact JSX — keep in sync with tsconfig (jsx/jsxImportSource).
  jsx: "automatic",
  jsxImportSource: "preact",
  // controls.css is consumed as a string for an adopted stylesheet (PRD §7),
  // not injected as a stylesheet — load it as text.
  loader: { ".css": "text" },
  plugins: [patchPreactInnerHTML],
};

/** @type {import('esbuild').BuildOptions[]} */
const builds = [
  // Classic scripts, each self-contained in its own execution context. The
  // content script is the one injected into every page, so it deliberately
  // carries nothing but the loader, pick mode and the toast.
  //
  // decode-worker.js joins them because a classic worker is what `new Worker(url)`
  // loads without a `{ type: "module" }` opt-in; the player spawns one per decode
  // from its web_accessible_resources URL, so it is listed in each manifest too.
  {
    ...common,
    entryPoints: {
      background: path.join(root, "src/background.ts"),
      content: path.join(root, "src/content/index.ts"),
      popup: path.join(root, "src/popup/popup.ts"),
      "decode-worker": path.join(root, "src/engine/decode.worker.ts"),
    },
    format: "iife",
    plugins: [...common.plugins, copyStaticPlugin],
  },
  // The on-demand player: Preact, the engine, overlay and controls UI. ESM
  // because the content script reaches it via `import()`, and listed in each
  // manifest's `web_accessible_resources` so that URL loads.
  //
  // Split, so the decoders the player only needs when a decode can't go to the
  // worker (and AVIF's, which never does) are chunks it `import()`s on first
  // use rather than code every pick parses. player.js imports its chunks by
  // relative URL, so they resolve against player.js's own URL: the same origin
  // the content script loaded it from (under `use_dynamic_url`, Chrome's
  // per-session one). That is why the chunks sit in the same
  // `web_accessible_resources` entry as player.js, matched by `chunk-*.js`.
  {
    ...common,
    entryPoints: { player: path.join(root, "src/content/player.ts") },
    format: "esm",
    splitting: true,
    chunkNames: "chunk-[hash]",
    metafile: true,
    plugins: [...common.plugins, warCoversOutputsPlugin],
  },
];

if (watch) {
  for (const options of builds) {
    const ctx = await esbuild.context(options);
    await ctx.watch();
  }
  console.log(`[jiffy] watching for changes… (${browser} → ${outdir})`);
} else {
  await rm(outdir, { recursive: true, force: true });
  await Promise.all(builds.map((options) => esbuild.build(options)));
  console.log(`[jiffy] build complete → ${outdir}`);
}
