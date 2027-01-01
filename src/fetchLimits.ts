// Fetch hardening shared by both tiers of the image fetch.
//
// The URL is attacker-influenced (the page supplies the <img> src the user
// clicks), so every fetch of it is bounded: the scheme is restricted, and the
// body is capped so an unbounded image can't OOM the tab or the worker.
//
// Two callers use this: the content script's direct fetch (`content/fetchGif`)
// and the background's privileged fetch (`messages`). The background's runs on
// the extension's host access rather than the page's origin, so it gets two
// extra checks that don't apply to the direct tier — a private-network guard
// and a Content-Type sniff. Like `messages`, this module is
// environment-agnostic (no `browser.*`) and unit-testable headless.

/** Body size cap. Both tiers stream, so this bounds the decoded image, not a message. */
export const MAX_BYTES = 256 * 1024 * 1024; // 256 MB

/**
 * Schemes the background may fetch. `data:` is allowed so pages that inline an
 * animated image as a data URI still work; everything else (`file:`, `ftp:`, …)
 * is refused. `blob:` is pointless here — a blob URL only resolves in the origin
 * that created it, never in the extension's context.
 */
export const BACKGROUND_SCHEMES: ReadonlySet<string> = new Set(["http:", "https:", "data:"]);

/**
 * Schemes the content script may fetch directly. Same list plus `blob:`, which
 * *does* resolve there: the content script shares the page's origin for URL
 * resolution, so images from lazy-loading libraries that hand out blob URLs work.
 */
export const DIRECT_SCHEMES: ReadonlySet<string> = new Set([...BACKGROUND_SCHEMES, "blob:"]);

/** Is `url` a parseable absolute URL with one of `schemes`? */
export function isAllowedUrl(url: string, schemes: ReadonlySet<string>): boolean {
  try {
    return schemes.has(new URL(url).protocol);
  } catch {
    return false; // not a parseable absolute URL
  }
}

/** Thrown when a body is (or declares itself) larger than the cap. */
export class ImageTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`Image exceeds ${maxBytes} byte limit`);
    this.name = "ImageTooLargeError";
  }
}

/** Thrown when a response's Content-Type rules it out as an image. */
export class NotAnImageError extends Error {
  constructor(contentType: string) {
    super(`Refusing to fetch ${contentType}: not an image`);
    this.name = "NotAnImageError";
  }
}

/** Thrown when a public page asks the background to reach into a private network. */
export class PrivateAddressError extends Error {
  constructor(hostname: string) {
    super(`Refusing to fetch ${hostname} for a page that can't reach it`);
    this.name = "PrivateAddressError";
  }
}

/**
 * Reject a response that *declares* an oversized body, before reading a byte of
 * it. A missing or unparseable Content-Length is fine — `readCapped` still
 * enforces the cap while streaming.
 */
export function assertDeclaredSize(response: Response, maxBytes: number): void {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) throw new ImageTooLargeError(maxBytes);
}

/**
 * Generic binary types. Plenty of CDNs and object stores label a GIF
 * `application/octet-stream`, so those are let through and left to the byte
 * sniff in the decoder; a missing header is treated the same way.
 */
const OPAQUE_TYPES: ReadonlySet<string> = new Set([
  "application/octet-stream",
  "binary/octet-stream",
  "application/binary",
  "application/x-binary",
]);

/**
 * Refuse anything the response itself says is not an image, before buffering it.
 * Without this the background downloads an HTML error page, or the 200 MB video
 * behind a `.gif` URL, in full and only then fails the sniff. Deliberately not
 * a strict `image/*` requirement — see `OPAQUE_TYPES`.
 */
export function assertImageContentType(response: Response): void {
  const header = response.headers.get("content-type");
  if (header == null) return;
  const type = header.split(";")[0]?.trim().toLowerCase() ?? "";
  if (type === "" || type.startsWith("image/") || OPAQUE_TYPES.has(type)) return;
  throw new NotAnImageError(type);
}

/**
 * Split an IPv6 address (no brackets) into its eight 16-bit groups, or null if
 * it isn't one. Accepts `::` compression and a dotted-quad tail, though
 * `URL.hostname` always gives the compressed hex form (`::ffff:a00:1`).
 */
function ipv6Groups(addr: string): number[] | null {
  let text = addr;
  const quad = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (quad) {
    const [a, b, c, d] = quad.slice(1).map(Number) as [number, number, number, number];
    if ([a, b, c, d].some((n) => n > 255)) return null;
    text = `${text.slice(0, quad.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const parse = (part: string) =>
    part === ""
      ? []
      : part.split(":").map((h) => (/^[0-9a-f]{1,4}$/.test(h) ? parseInt(h, 16) : NaN));
  const head = parse(halves[0] ?? "");
  const tail = halves.length === 2 ? parse(halves[1] ?? "") : [];
  if ([...head, ...tail].some(Number.isNaN)) return null;
  const fill = 8 - head.length - tail.length;
  if (halves.length === 2 ? fill < 1 : fill !== 0) return null;
  return [...head, ...Array.from({ length: fill }, () => 0), ...tail];
}

/**
 * Endings that only ever name something on the local network: `localhost`, mDNS
 * `.local`, the two reserved for private networks (`.internal`, and `.home.arpa`
 * for home ones), and `.lan`, which isn't reserved but is what many routers use
 * and has never been a public domain. Names a router makes up under a public
 * domain (`fritz.box`) can't all be listed.
 */
const PRIVATE_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa", ".lan"];

/**
 * Is `hostname` (as `URL.hostname` gives it) somewhere only this machine or this
 * network can reach, or not a single public host at all? Covers loopback, the
 * RFC 1918 / CGNAT / link-local / benchmarking (198.18/15) IPv4 ranges,
 * multicast and reserved IPv4 (224/4 and up), IPv6 loopback, unique-local,
 * link-local, the site-local range unique-local replaced, local-use NAT64
 * (`64:ff9b:1::/48`) and multicast, IPv6 forms that embed an IPv4 address (mapped
 * `::ffff:a.b.c.d`, compatible `::a.b.c.d`, NAT64 `64:ff9b::a.b.c.d`, 6to4
 * `2002:aabb:ccdd::`), and the names that can't resolve publicly:
 * `PRIVATE_SUFFIXES` and any single-label host (`http://intranet/…`). A trailing
 * dot (`localhost.`) names the same host as without it, so it is ignored.
 *
 * Approximate by design — it is a policy check, not a resolver, and DNS can
 * still point a public name at a private address. It stops the obvious case.
 */
export function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.+$/, "");
  if (host === "") return true; // names no public host
  if (host.startsWith("[")) {
    const g = ipv6Groups(host.slice(1, -1));
    if (g == null) return true; // not an address we can judge — refuse it
    const [g0 = 0, g1 = 0, g2 = 0, , , g5 = 0, g6 = 0, g7 = 0] = g;
    if (g.slice(0, 7).every((n) => n === 0) && g7 <= 1) return true; // :: and ::1
    if ((g0 & 0xfe00) === 0xfc00) return true; // fc00::/7, unique-local
    if ((g0 & 0xffc0) === 0xfe80) return true; // fe80::/10, link-local
    if ((g0 & 0xffc0) === 0xfec0) return true; // fec0::/10, site-local
    if (g0 === 0x64 && g1 === 0xff9b && g2 === 1) return true; // 64:ff9b:1::/48, local NAT64
    if ((g0 & 0xff00) === 0xff00) return true; // ff00::/8, multicast
    // An IPv4 address inside an IPv6 one reaches that IPv4 host, so judge it.
    const isPrivateV4 = (hi: number, lo: number) =>
      isPrivateHost(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    if (g0 === 0x2002) return isPrivateV4(g1, g2); // 2002::/16, 6to4
    const embedsV4 =
      (g.slice(0, 5).every((n) => n === 0) && (g5 === 0xffff || g5 === 0)) || // ::ffff:0:0/96, ::/96
      (g0 === 0x64 && g1 === 0xff9b && g.slice(2, 6).every((n) => n === 0)); // 64:ff9b::/96
    return embedsV4 && isPrivateV4(g6, g7);
  }
  const v4 = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(host);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 || // multicast, reserved and broadcast
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) // benchmarking
    );
  }
  // `home.arpa` is the one suffix with a dot of its own, so it also needs
  // matching bare; the rest are single labels then.
  return (
    !host.includes(".") ||
    host === "home.arpa" ||
    PRIVATE_SUFFIXES.some((suffix) => host.endsWith(suffix))
  );
}

/**
 * The page or frame that asked for a fetch: the part of the browser's
 * `MessageSender` the private-network guard reads. Declared here because the
 * Firefox typings leave out `origin`, which every supported browser supplies.
 */
export interface RequestingPage {
  readonly origin?: string | undefined;
  readonly url?: string | undefined;
}

/**
 * May `page` send the background to private hosts? Only if it is on one itself,
 * or is a local file.
 *
 * It is judged by its origin, because a frame's URL often doesn't say who wrote
 * it: a `srcdoc` frame is `about:srcdoc` whether a public page or an intranet
 * one made it, and likewise `about:blank` and `blob:`. Those frames carry their
 * creator's origin. An opaque origin (`"null"`: a sandboxed frame, or a `data:`
 * one) could be anybody's, so it counts as public, whatever the URL.
 *
 * The exception is a `file:` URL, whose origin is `"null"` in Firefox and
 * `file://` in Chrome. It is trusted by the URL, which only a local file has: a
 * web page can't embed one, so nothing it sandboxes can pass for one. A hostless
 * frame made by a local file has Chrome's `file://` origin to go by; in Firefox
 * it looks just like a sandboxed frame, so there it counts as public.
 *
 * Without an origin the URL's own host decides, and a page with neither is
 * public. The tab's URL is deliberately not consulted: the top page may be
 * private while the frame asking was made by a public one embedded in it.
 */
function isPrivatePage({ origin, url }: RequestingPage): boolean {
  if (url != null && URL.parse(url)?.protocol === "file:") return true;
  const own = URL.parse(origin ?? url ?? "");
  if (own == null) return false; // "null", missing or unparseable
  if (own.protocol === "file:") return true;
  // Only these have a host to judge; an empty one must not read as private.
  return (own.protocol === "http:" || own.protocol === "https:") && isPrivateHost(own.hostname);
}

/**
 * Guard the background tier against being used as a proxy into the user's
 * private network. The page hands Jiffy the URL; a page on the public web that
 * points an <img> at `http://10.0.0.5/report.gif` could never read those bytes
 * itself, and the background fetch must not read them on its behalf. A page
 * that is *already* on a private host keeps working — it can reach its own
 * network anyway (see `isPrivatePage`).
 *
 * Only http(s) is checked: `data:` carries its bytes inline and has no host.
 */
export function assertReachableFromPage(url: URL, page: RequestingPage | undefined): void {
  if (url.protocol !== "http:" && url.protocol !== "https:") return;
  if (!isPrivateHost(url.hostname)) return;
  if (page != null && isPrivatePage(page)) return;
  throw new PrivateAddressError(url.hostname);
}

/**
 * Stream a response body, aborting if it exceeds `maxBytes`. Yielding as the
 * chunks arrive lets the background forward them without ever holding the whole
 * image, and rejects an oversized body without buffering it (catching servers
 * that omit or understate Content-Length). Falls back to buffering when the
 * response exposes no readable stream.
 */
export async function* readCappedChunks(
  response: Response,
  maxBytes: number,
): AsyncGenerator<Uint8Array> {
  if (!response.body) {
    const buf = await response.arrayBuffer();
    if (buf.byteLength > maxBytes) throw new ImageTooLargeError(maxBytes);
    yield new Uint8Array(buf);
    return;
  }
  const reader = response.body.getReader();
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) throw new ImageTooLargeError(maxBytes);
      yield value;
    }
  } finally {
    // Covers the cap, a thrown consumer and an early `break` alike.
    await reader.cancel().catch(() => {});
  }
}

/** Join `chunks`, whose lengths are already known to sum to `total`. */
export function concatBytes(chunks: readonly Uint8Array[], total: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** Read a whole response body into an ArrayBuffer, capped at `maxBytes`. */
export async function readCapped(response: Response, maxBytes: number): Promise<ArrayBuffer> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of readCappedChunks(response, maxBytes)) {
    chunks.push(chunk);
    total += chunk.byteLength;
  }
  return concatBytes(chunks, total).buffer;
}
