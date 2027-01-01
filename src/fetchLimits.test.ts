// Headless unit tests for the shared fetch hardening. `messages.test.ts` drives
// these through a whole background transfer; this file pins the boundaries of
// the two predicates a wrong answer would either break real images (too strict)
// or open a hole (too loose).

import assert from "node:assert/strict";

import { describe, test } from "vitest";

import {
  assertImageContentType,
  assertReachableFromPage,
  concatBytes,
  ImageTooLargeError,
  isPrivateHost,
  readCappedChunks,
} from "./fetchLimits.ts";
import type { RequestingPage } from "./fetchLimits.ts";

test("isPrivateHost counts what only this network can reach as private", () => {
  for (const host of [
    "localhost",
    "app.localhost",
    "nas.local",
    "intranet", // single label — can't be a public DNS name
    "0.0.0.0",
    "10.0.0.1",
    "127.0.0.1",
    "100.64.0.1", // CGNAT
    "100.127.255.254",
    "169.254.169.254", // link-local, incl. the cloud metadata endpoint
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.1",
    "[::]",
    "[::1]",
    "[fc00::1]",
    "[fd12:3456::1]",
    "[fe80::1]",
    "[::ffff:10.0.0.1]", // IPv4-mapped, dotted
    "[::ffff:a00:1]", // …and the hex form URL.hostname actually gives
    "[::ffff:c0a8:101]", // ::ffff:192.168.1.1
    "[::ffff:7f00:1]", // ::ffff:127.0.0.1
    "[0:0:0:0:0:ffff:a00:1]", // uncompressed
    "[::a00:1]", // IPv4-compatible ::10.0.0.1
    "[64:ff9b::a00:1]", // NAT64 of 10.0.0.1
    "[64:ff9b::c0a8:101]", // NAT64 of 192.168.1.1
    "[ff02::1]", // multicast
    "[2002:c0a8:101::1]", // 6to4 of 192.168.1.1
    "[2002:7f00:1::]", // 6to4 of 127.0.0.1
    "[64:ff9b:1::1]", // local-use NAT64
    "[64:ff9b:1:ffff::808:808]", // …private to the network whatever it embeds
    "[fec0::1]", // site-local
    "[feff::1]",
    "printer.internal",
    "nas.home.arpa",
    "home.arpa",
    "router.lan",
    "Router.LAN.",
    "[not-an-address]", // unparseable — refused rather than guessed at
    "localhost.", // a trailing dot names the same host
    "LOCALHOST.",
    "intranet.",
    "app.localhost.",
    "nas.local.",
    "localhost..",
    "198.18.0.1", // benchmarking
    "198.19.255.255",
    "224.0.0.1", // multicast
    "239.255.255.250",
    "240.0.0.1", // reserved
    "255.255.255.255", // broadcast
    "", // names no host at all
    ".", // just the trailing dot of nothing
  ]) {
    assert.equal(isPrivateHost(host), true, `${host || "<empty>"} is private`);
  }
});

// The near misses either side of each range must stay public, or ordinary
// images stop loading.
test("the near misses either side of each private range stay public", () => {
  for (const host of [
    "example.com",
    "cdn.example.co.uk",
    "localhost.example.com", // not a suffix match
    "notlocal", // has no dot, but see above — deliberately private
    "1.1.1.1",
    "9.255.255.255",
    "11.0.0.1",
    "100.63.255.255",
    "100.128.0.1",
    "126.255.255.255",
    "128.0.0.1",
    "169.253.0.1",
    "172.15.255.255",
    "172.32.0.1",
    "192.167.0.1",
    "192.169.0.1",
    "[2001:db8::1]",
    "[fe00::1]",
    "[fe7f::1]", // just below link-local
    "[2002:808:808::1]", // 6to4 of 8.8.8.8
    "[2002:808:808::c0a8:101]", // …judged by its prefix, not its tail
    "[2003:c0a8:101::1]", // not the 6to4 prefix
    "[64:ff9b:2::1]", // not the local-use NAT64 prefix
    "[65:ff9b:1::1]",
    "internal.example.com", // the suffixes only count at the end…
    "lan.example.com",
    "home.arpa.example.com",
    "example.notinternal", // …and as whole labels
    "example.wlan",
    "myhome.arpa",
    "168.192.in-addr.arpa",
    "[::ffff:808:808]", // ::ffff:8.8.8.8 — mapped, but public
    "[64:ff9b::808:808]", // NAT64 of 8.8.8.8
    "[64:ff9c::a00:1]", // not the NAT64 prefix
    "[2001:db8::a00:1]", // a v4-looking tail outside any embedding prefix
    "example.com.", // trailing dot on a public name
    "198.17.255.255",
    "198.20.0.1",
    "223.255.255.255",
  ]) {
    assert.equal(isPrivateHost(host), host === "notlocal", `${host} is public`);
  }
});

const reach = (url: string, page?: RequestingPage) => () =>
  assertReachableFromPage(new URL(url), page);

test("assertReachableFromPage refuses a private target unless the page is local too", () => {
  const target = "http://10.0.0.1/a.gif";
  assert.throws(reach(target, { url: "https://example.com/" }), /Refusing to fetch/);
  assert.throws(reach(target), /Refusing to fetch/, "no sender = treat as public");
  assert.throws(reach(target, {}), /Refusing to fetch/, "nothing known = treat as public");
  assert.throws(reach(target, { url: "not a url" }), /Refusing to fetch/);
  assert.doesNotThrow(reach(target, { url: "http://10.0.0.2/" }), "private page, private target");
  assert.doesNotThrow(reach(target, { url: "file:///home/me/x.html" }), "local file page");
  assert.doesNotThrow(reach("https://cdn.example.com/a.gif", { url: "https://example.com/" }));
});

// The origins here are the ones Chromium reports for each kind of frame.
describe("who counts as a private page", () => {
  const target = "http://192.168.1.1/a.gif";

  test("a frame with no host of its own is judged by the origin it inherited", () => {
    for (const url of ["about:srcdoc", "about:blank", "blob:http://whoever.example/1b2b-21592"]) {
      for (const origin of ["https://example.com", "http://public.test:8080"]) {
        assert.throws(reach(target, { origin, url }), /Refusing/, `${url} made by ${origin}`);
      }
      for (const origin of ["http://10.0.0.2", "http://localhost:8080", "http://wiki", "file://"]) {
        assert.doesNotThrow(reach(target, { origin, url }), `${url} made by ${origin}`);
      }
    }
  });

  test("an opaque origin is public, whatever the URL says", () => {
    for (const url of [
      "about:srcdoc",
      "about:blank",
      "data:text/html,hi",
      "blob:null/5b191737-3049",
      "blob:http://10.0.0.2/5b191737-3049",
      "https://example.com/frame.html",
      "http://10.0.0.2/frame.html",
      undefined,
    ]) {
      assert.throws(reach(target, { origin: "null", url }), /Refusing/, `sandboxed ${url}`);
    }
  });

  // Firefox gives a file: page the origin "null", and Chrome "file://".
  test("a local file is private under either browser's origin for it", () => {
    const url = "file:///home/me/x.html";
    for (const origin of ["null", "file://", undefined]) {
      assert.doesNotThrow(reach(target, { origin, url }), `file: page with origin ${origin}`);
    }
  });

  test("the origin wins over a URL that disagrees", () => {
    assert.throws(
      reach(target, { origin: "https://example.com", url: "http://10.0.0.2/" }),
      /Refusing/,
    );
    assert.throws(reach(target, { origin: "", url: "http://10.0.0.2/" }), /Refusing/);
  });

  test("without an origin, only a URL with a host of its own can be private", () => {
    assert.doesNotThrow(reach(target, { url: "http://10.0.0.2/" }));
    for (const url of [
      "about:srcdoc",
      "about:blank",
      "data:text/html,hi",
      "blob:https://example.com/1b2b-21592",
      "https://example.com/",
    ]) {
      assert.throws(reach(target, { url }), /Refusing/, `${url} with no origin`);
    }
  });

  // An extension's ID looks like a single-label intranet name.
  test("only web origins are judged by host", () => {
    assert.throws(reach(target, { origin: "chrome-extension://abcdefghijklmnop" }), /Refusing/);
  });
});

// The forms the URL parser rewrites must still be caught after parsing.
test("the forms the URL parser rewrites are still refused after parsing", () => {
  for (const url of [
    "http://[::ffff:10.0.0.1]/a.gif",
    "http://localhost./a.gif",
    "http://intranet./a.gif",
    "http://[64:ff9b::192.168.1.1]/a.gif",
    "http://198.18.0.1/a.gif",
    "http://224.0.0.1/a.gif",
  ]) {
    assert.throws(
      reach(url, { url: "https://example.com/" }),
      /Refusing to fetch/,
      `${url} refused`,
    );
  }
});

test("a public name with a trailing dot and a data: URL are reachable", () => {
  assert.doesNotThrow(reach("https://example.com./a.gif", { url: "https://example.com/" }));
  // data: has no host to judge and carries its bytes inline.
  assert.doesNotThrow(reach("data:image/gif;base64,AAAA", { url: "https://example.com/" }));
});

test("assertImageContentType allows images and byte streams and refuses the rest", () => {
  const withType = (value: string | null) =>
    ({ headers: { get: () => value } }) as unknown as Response;

  for (const value of [
    null, // no header at all
    "",
    "image/gif",
    "image/webp; charset=binary",
    "  IMAGE/PNG  ",
    "application/octet-stream",
    "binary/octet-stream",
  ]) {
    assert.doesNotThrow(() => assertImageContentType(withType(value)), `${value} allowed`);
  }
  for (const value of ["text/html; charset=utf-8", "application/json", "video/mp4", "text/plain"]) {
    assert.throws(
      () => assertImageContentType(withType(value)),
      /not an image/,
      `${value} refused`,
    );
  }
});

// readCappedChunks / concatBytes.
const streamed = (parts: number[][]) =>
  ({
    body: new ReadableStream<Uint8Array>({
      start(c) {
        for (const part of parts) c.enqueue(new Uint8Array(part));
        c.close();
      },
    }),
  }) as unknown as Response;

const collect = async (response: Response, maxBytes: number) => {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of readCappedChunks(response, maxBytes)) {
    chunks.push(chunk);
    total += chunk.byteLength;
  }
  return [...concatBytes(chunks, total)];
};

test("readCappedChunks reads a stream through and trips the cap mid-stream", async () => {
  assert.deepEqual(await collect(streamed([[1, 2], [3]]), 10), [1, 2, 3], "reads stream through");
  await assert.rejects(
    () =>
      collect(
        streamed([
          [1, 2],
          [3, 4],
        ]),
        3,
      ),
    ImageTooLargeError,
    "the cap trips mid-stream, not after buffering",
  );
});

// A response with no readable body falls back to arrayBuffer(), cap and all.
test("a response with no readable body falls back to arrayBuffer(), cap and all", async () => {
  const buffered = (bytes: number[]) =>
    ({
      body: null,
      arrayBuffer: async () => new Uint8Array(bytes).buffer,
    }) as unknown as Response;
  assert.deepEqual(await collect(buffered([5, 6]), 10), [5, 6]);
  await assert.rejects(() => collect(buffered([5, 6]), 1), ImageTooLargeError);
});
