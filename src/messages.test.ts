// Headless unit test for the GIF fetch messaging contract.
// Run: `npm test`. `fetch` is stubbed so no network is touched.

import assert from "node:assert/strict";

import { afterAll, test, vi } from "vitest";

import {
  base64ToBytes,
  bytesToBase64,
  isExitPickRequest,
  isFetchGifEvent,
  isFetchGifRequest,
  isPickEndedRequest,
  isPickGifRequest,
  streamFetchGif,
} from "./messages.ts";
import type { FetchGifEvent, StreamFetchGifOptions } from "./messages.ts";

test("isFetchGifRequest accepts only a FETCH_GIF with a url", () => {
  assert.equal(isFetchGifRequest({ type: "FETCH_GIF", url: "http://x/a.gif" }), true);
  assert.equal(isFetchGifRequest({ type: "FETCH_GIF" }), false, "missing url");
  assert.equal(isFetchGifRequest({ type: "OTHER", url: "x" }), false, "wrong type");
  assert.equal(isFetchGifRequest(null), false);
  assert.equal(isFetchGifRequest("FETCH_GIF"), false);
});

test("isPickGifRequest accepts only PICK_GIF", () => {
  assert.equal(isPickGifRequest({ type: "PICK_GIF" }), true);
  assert.equal(isPickGifRequest({ type: "FETCH_GIF", url: "x" }), false, "wrong type");
  assert.equal(isPickGifRequest(null), false);
  assert.equal(isPickGifRequest(undefined), false);
});

test("the cross-frame pick guards accept only their own type", () => {
  assert.equal(isPickEndedRequest({ type: "PICK_ENDED" }), true);
  assert.equal(isPickEndedRequest({ type: "EXIT_PICK" }), false, "wrong type");
  assert.equal(isPickEndedRequest(null), false);

  assert.equal(isExitPickRequest({ type: "EXIT_PICK" }), true);
  assert.equal(isExitPickRequest({ type: "PICK_ENDED" }), false, "wrong type");
  assert.equal(isExitPickRequest(null), false);
});

test("the pick messages don't cross-match each other or the fetch request", () => {
  assert.equal(isPickGifRequest({ type: "PICK_ENDED" }), false);
  assert.equal(isFetchGifRequest({ type: "EXIT_PICK" }), false);
});

test("isFetchGifEvent accepts only well-formed events", () => {
  assert.equal(isFetchGifEvent({ type: "FETCH_CHUNK", data: "AAAA" }), true);
  assert.equal(isFetchGifEvent({ type: "FETCH_CHUNK" }), false, "chunk without data");
  assert.equal(isFetchGifEvent({ type: "FETCH_DONE" }), true);
  assert.equal(isFetchGifEvent({ type: "FETCH_ERROR", error: "nope" }), true);
  assert.equal(isFetchGifEvent({ type: "FETCH_ERROR", error: 1 }), false, "error must be a string");
  assert.equal(isFetchGifEvent({ type: "FETCH_GIF", url: "x" }), false, "wrong type");
  assert.equal(isFetchGifEvent(null), false);
});

const realFetch = globalThis.fetch;
let fetchCalls = 0;
const stub = (impl: (url: string, init?: { signal?: AbortSignal }) => Promise<unknown>) => {
  (globalThis as { fetch: unknown }).fetch = (url: string, init?: { signal?: AbortSignal }) => {
    fetchCalls++;
    return impl(url, init);
  };
};

// Minimal Response-like value with independent control over the body stream and
// the headers (a real Response would recompute Content-Length).
const fakeResponse = (opts: {
  ok?: boolean;
  status?: number;
  statusText?: string;
  bytes?: Uint8Array;
  contentLength?: number;
  contentType?: string;
  /** Where the response came from after redirects; a real one is never empty. */
  url?: string;
  /** Called if the consumer cancels the body. */
  onCancel?: () => void;
  /** Called if the consumer starts reading the body. */
  onPull?: () => void;
}) => {
  const {
    ok = true,
    status = 200,
    statusText = "OK",
    bytes = new Uint8Array(),
    contentLength,
    contentType,
    url = "",
    onCancel,
    onPull,
  } = opts;
  let sent = false;
  return {
    url,
    ok,
    status,
    statusText,
    headers: {
      get: (name: string) => {
        const key = name.toLowerCase();
        if (key === "content-length") return contentLength == null ? null : String(contentLength);
        if (key === "content-type") return contentType ?? null;
        return null;
      },
    },
    // Pull-based, so `onPull` fires only once someone actually reads.
    body: new ReadableStream<Uint8Array>(
      {
        pull(c) {
          onPull?.();
          if (sent) {
            c.close();
            return;
          }
          sent = true;
          c.enqueue(bytes);
        },
        cancel() {
          onCancel?.();
        },
      },
      { highWaterMark: 0 },
    ),
    arrayBuffer: async () =>
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  };
};

/** Drive one transfer to completion and hand back everything it posted. */
const run = async (url: string, opts: StreamFetchGifOptions = {}): Promise<FetchGifEvent[]> => {
  const events: FetchGifEvent[] = [];
  await streamFetchGif(url, (event) => events.push(event), {
    // The private-network guard needs a page; tests that care pass their own.
    page: { url: "https://page.example/" },
    ...opts,
  });
  return events;
};

/** The transferred bytes, reassembled the way the content client does. */
const payload = (events: FetchGifEvent[]): number[] => {
  const out: number[] = [];
  for (const event of events) {
    if (event.type === "FETCH_CHUNK") out.push(...base64ToBytes(event.data));
  }
  return out;
};

const errorOf = (events: FetchGifEvent[]): string => {
  const last = events.at(-1);
  return last?.type === "FETCH_ERROR" ? last.error : "";
};

const terminals = (events: FetchGifEvent[]) =>
  events.filter((e) => e.type !== "FETCH_CHUNK").map((e) => e.type);

// Larger than the fallback encoder's 0x8000 spread chunk, so multi-chunk
// encoding is hit on runtimes without the native methods.
test("the base64 codec round-trips arbitrary bytes, across a chunk boundary", () => {
  const B64_CHUNK_SPAN = 0x8000 + 5;
  for (const len of [0, 1, 3, 255, B64_CHUNK_SPAN]) {
    const original = new Uint8Array(len);
    for (let i = 0; i < len; i++) original[i] = i % 256;
    const restored = base64ToBytes(bytesToBase64(original));
    assert.deepEqual([...restored], [...original], `base64 round-trip len=${len}`);
  }
});

// Base64 so they survive Chrome's JSON message serialisation (a raw
// ArrayBuffer would collapse to `{}`).
test("a success posts base64 chunks, then FETCH_DONE", async () => {
  stub(async () => fakeResponse({ bytes: new Uint8Array([1, 2, 3]) }));
  const ok = await run("http://example.com/a.gif");
  assert.deepEqual(terminals(ok), ["FETCH_DONE"], "one terminal message");
  assert.deepEqual(payload(ok), [1, 2, 3], "decoded bytes");
});

test("an empty body is a clean, chunk-less transfer rather than an error", async () => {
  stub(async () => fakeResponse({ bytes: new Uint8Array() }));
  assert.deepEqual(terminals(await run("http://example.com/empty.gif")), ["FETCH_DONE"]);
});

test("a body over chunkBytes is split and rejoins intact", async () => {
  const big = new Uint8Array(4096);
  for (let i = 0; i < big.length; i++) big[i] = i % 256;
  stub(async () => fakeResponse({ bytes: big }));
  const chunked = await run("http://example.com/big.gif", { chunkBytes: 512 });
  // One `enqueue` of 4096 bytes flushes once — the coalescer never splits a read,
  // it only stops accumulating — so the useful assertion is that nothing is lost.
  assert.deepEqual(payload(chunked), [...big], "chunked transfer rejoins byte-for-byte");
  assert.deepEqual(terminals(chunked), ["FETCH_DONE"]);
});

test("a body arriving as many small reads is coalesced into few messages", async () => {
  stub(async () => ({
    ok: true,
    status: 200,
    statusText: "OK",
    headers: { get: () => null },
    body: new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < 40; i++) c.enqueue(new Uint8Array(100).fill(i));
        c.close();
      },
    }),
  }));
  const coalesced = await run("http://example.com/drip.gif", { chunkBytes: 1000 });
  const chunkCount = coalesced.filter((e) => e.type === "FETCH_CHUNK").length;
  assert.equal(chunkCount, 4, "40 × 100-byte reads coalesce into 4 × 1000-byte messages");
  assert.equal(payload(coalesced).length, 4000, "and carry every byte");
});

test("a non-OK HTTP status becomes FETCH_ERROR", async () => {
  stub(async () => fakeResponse({ ok: false, status: 404, statusText: "Not Found" }));
  assert.match(
    errorOf(await run("http://example.com/missing.gif")),
    /404/,
    "error names the status",
  );
});

test("a network failure becomes FETCH_ERROR", async () => {
  stub(async () => {
    throw new Error("network down");
  });
  assert.equal(errorOf(await run("http://example.com/a.gif")), "network down", "message preserved");
});

test("a disallowed scheme is refused without fetching", async () => {
  stub(async () => fakeResponse({ bytes: new Uint8Array([1]) }));
  fetchCalls = 0;
  assert.match(errorOf(await run("file:///etc/passwd")), /Refusing/, "file: scheme refused");
  assert.equal(fetchCalls, 0, "no fetch attempted for a disallowed scheme");
  assert.match(errorOf(await run("not a url")), /Refusing/, "unparseable URL refused");

  // data: URLs are allowed (inline animated images) and skip the host guard.
  assert.deepEqual(terminals(await run("data:image/gif;base64,AAAA")), ["FETCH_DONE"]);
});

// A page on the public web must not use the extension's host access as a proxy
// into the user's LAN.
test("a public page can't reach a private network", async () => {
  fetchCalls = 0;
  for (const url of [
    "http://localhost:8080/a.gif",
    "http://127.0.0.1/a.gif",
    "http://10.1.2.3/a.gif",
    "http://192.168.0.9/a.gif",
    "http://172.20.0.1/a.gif",
    "http://169.254.169.254/a.gif",
    "http://intranet/a.gif",
    "http://nas.local/a.gif",
    "http://[::1]/a.gif",
    "http://[fd00::1]/a.gif",
    "http://[::ffff:10.0.0.1]/a.gif",
    "http://localhost./a.gif",
    "http://intranet./a.gif",
  ]) {
    assert.match(errorOf(await run(url)), /Refusing to fetch/, `${url} refused for a public page`);
  }
  assert.equal(fetchCalls, 0, "a private target is refused before any request");
});

// A page already on that network keeps working — it can reach it anyway.
test("a page already on a private network keeps working", async () => {
  stub(async () => fakeResponse({ bytes: new Uint8Array([4]) }));
  const fromIntranet = await run("http://10.1.2.3/a.gif", {
    page: { url: "http://10.1.2.4/index.html" },
  });
  assert.deepEqual(payload(fromIntranet), [4], "private page may fetch its own network");
  // …and a public host is fine from anywhere.
  assert.deepEqual(payload(await run("https://cdn.example.com/a.gif")), [4], "public host allowed");
});

test("a redirect's final URL is checked before any of the body is read", async () => {
  for (const target of [
    "http://192.168.1.1/a.gif",
    "http://localhost./a.gif",
    "http://[::ffff:10.0.0.1]/a.gif",
  ]) {
    let cancelled = false;
    let pulled = false;
    stub(async () =>
      fakeResponse({
        url: target,
        bytes: new Uint8Array([9]),
        contentType: "image/gif",
        onCancel: () => (cancelled = true),
        onPull: () => (pulled = true),
      }),
    );
    const events = await run("https://public.example/redirects.gif");
    assert.match(errorOf(events), /Refusing to fetch/, `redirect to ${target} refused`);
    assert.deepEqual(payload(events), [], `nothing from ${target} is forwarded`);
    assert.equal(pulled, false, `the body from ${target} is never read`);
    assert.equal(cancelled, true, `the body from ${target} is cancelled`);
  }

  // Refused even when the private host answers with an error, so its status
  // line doesn't leak either.
  stub(async () => fakeResponse({ url: "http://10.0.0.1/x", ok: false, status: 404 }));
  assert.match(errorOf(await run("https://public.example/a.gif")), /Refusing to fetch/);

  // A redirect between public hosts is fine.
  stub(async () =>
    fakeResponse({ url: "https://cdn2.example.com/a.gif", bytes: new Uint8Array([5]) }),
  );
  assert.deepEqual(payload(await run("https://cdn.example.com/a.gif")), [5], "public redirect ok");

  // A public page's frame has no host in its URL, which must not let it through.
  stub(async () => fakeResponse({ url: "http://10.0.0.9/a.gif", bytes: new Uint8Array([8]) }));
  const framed = await run("https://public.example/a.gif", {
    page: { origin: "https://page.example", url: "about:srcdoc" },
  });
  assert.match(errorOf(framed), /Refusing to fetch/, "public srcdoc frame, private redirect");

  // A private page may be redirected within its own network.
  stub(async () => fakeResponse({ url: "http://10.0.0.9/a.gif", bytes: new Uint8Array([6]) }));
  const local = await run("http://10.0.0.8/a.gif", { page: { url: "http://10.0.0.2/" } });
  assert.deepEqual(payload(local), [6], "private page, private redirect target");

  // An empty response.url carries no redirect, so the requested URL stands.
  stub(async () => fakeResponse({ url: "", bytes: new Uint8Array([7]) }));
  assert.deepEqual(payload(await run("https://cdn.example.com/a.gif")), [7], "empty url ok");
});

test("a Content-Type that isn't an image is refused", async () => {
  stub(async () =>
    fakeResponse({ bytes: new Uint8Array([1]), contentType: "text/html; charset=utf-8" }),
  );
  assert.match(errorOf(await run("http://example.com/login.html")), /not an image/, "HTML refused");
  stub(async () => fakeResponse({ bytes: new Uint8Array([1]), contentType: "video/mp4" }));
  assert.match(errorOf(await run("http://example.com/a.gif")), /not an image/, "video refused");
});

test("image/* and the generic binary labels CDNs use are let through", async () => {
  for (const contentType of ["image/gif", "IMAGE/WebP", "application/octet-stream"]) {
    stub(async () => fakeResponse({ bytes: new Uint8Array([5]), contentType }));
    assert.deepEqual(payload(await run("http://example.com/a.gif")), [5], `${contentType} allowed`);
  }
});

test("a declared Content-Length over the size cap is rejected", async () => {
  stub(async () => fakeResponse({ bytes: new Uint8Array([1, 2, 3]), contentLength: 9_999_999 }));
  const tooBigHeader = await run("http://example.com/huge.gif", { maxBytes: 100 });
  assert.match(errorOf(tooBigHeader), /limit/, "oversized Content-Length rejected");
  assert.equal(payload(tooBigHeader).length, 0, "and nothing was sent");
});

test("the size cap is enforced while streaming when the header lies or is missing", async () => {
  stub(async () => fakeResponse({ bytes: new Uint8Array([1, 2, 3, 4, 5]) })); // no Content-Length
  assert.match(
    errorOf(await run("http://example.com/sneaky.gif", { maxBytes: 2 })),
    /limit/,
    "oversized body rejected while streaming",
  );
});

const hang = () =>
  stub(
    (_url, init) =>
      new Promise((_, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError")),
        );
      }),
  );
test("a hung request times out with a typed error", async () => {
  hang();
  assert.equal(
    errorOf(await run("http://example.com/slow.gif", { stallMs: 10 })),
    "Fetch timed out: no data for 0.01 seconds",
    "hung request times out",
  );
});

/** A response whose body arrives when the test says so, and fails on abort as a real one does. */
const dripped = () => {
  let body!: ReadableStreamDefaultController<Uint8Array>;
  let respond!: () => void;
  stub(
    (_url, init) =>
      new Promise((resolve, reject) => {
        const stream = new ReadableStream<Uint8Array>({ start: (c) => void (body = c) });
        init?.signal?.addEventListener("abort", () => {
          const err = new DOMException("aborted", "AbortError");
          reject(err);
          body.error(err);
        });
        respond = () => resolve(new Response(stream, { headers: { "content-type": "image/gif" } }));
      }),
  );
  return {
    respond: () => respond(),
    send: (...bytes: number[]) => body.enqueue(new Uint8Array(bytes)),
    end: () => body.close(),
  };
};

/** Run `body` on fake timers, and check that the transfer left none behind. */
const onFakeTimers = async (body: () => Promise<void>) => {
  vi.useFakeTimers();
  try {
    await body();
    assert.equal(vi.getTimerCount(), 0, "no timer outlives the transfer");
  } finally {
    vi.useRealTimers();
  }
};

test("a slow download runs for as long as data keeps coming", () =>
  onFakeTimers(async () => {
    const server = dripped();
    const transfer = run("http://example.com/slow.gif");
    await vi.advanceTimersByTimeAsync(50_000); // slow to answer...
    server.respond();
    for (let i = 0; i < 10; i++) {
      await vi.advanceTimersByTimeAsync(50_000); // ...and slow to send
      server.send(i);
    }
    await vi.advanceTimersByTimeAsync(0);
    server.end();
    const events = await transfer;
    assert.deepEqual(payload(events), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    assert.deepEqual(
      events.map((e) => e.type),
      ["FETCH_CHUNK", "FETCH_DONE"],
      "still one message for a small image",
    );
  }));

test("a download that stops partway is given up on a minute after its last byte", () =>
  onFakeTimers(async () => {
    const server = dripped();
    const events: FetchGifEvent[] = [];
    const transfer = streamFetchGif("http://example.com/slow.gif", (e) => events.push(e), {
      page: { url: "https://page.example/" },
    });
    server.respond();
    await vi.advanceTimersByTimeAsync(40_000);
    server.send(1);
    await vi.advanceTimersByTimeAsync(59_999);
    assert.deepEqual(events, [], "not yet");
    await vi.advanceTimersByTimeAsync(1);
    await transfer;
    assert.deepEqual(events, [
      { type: "FETCH_ERROR", error: "Fetch timed out: no data for 60 seconds" },
    ]);
  }));

test("hanging up partway leaves no timer and posts nothing more", () =>
  onFakeTimers(async () => {
    const server = dripped();
    const hangup = new AbortController();
    const transfer = run("http://example.com/slow.gif", { signal: hangup.signal });
    server.respond();
    await vi.advanceTimersByTimeAsync(0);
    server.send(1);
    await vi.advanceTimersByTimeAsync(0);
    hangup.abort();
    assert.deepEqual(await transfer, []);
  }));

// The port is gone, so there is nobody left to send a FETCH_ERROR to.
test("the caller hanging up aborts the fetch, silently", async () => {
  hang();
  const hangup = new AbortController();
  const events: FetchGifEvent[] = [];
  const pending = streamFetchGif("http://example.com/slow.gif", (e) => events.push(e), {
    page: { url: "https://page.example/" },
    signal: hangup.signal,
  });
  hangup.abort();
  await pending;
  assert.deepEqual(events, [], "an aborted transfer posts nothing");
});

afterAll(() => {
  globalThis.fetch = realFetch;
});
