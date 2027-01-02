// What keeps pixels from the page in a Firefox content script. Node has one realm,
// so objects are marked as the page's here by what gives them away to the code: a
// `wrappedJSObject`.
import "../test/setup-dom.ts";
import assert from "node:assert/strict";

import { afterEach, test, vi } from "vitest";

import { asFakeBitmap, FakeOffscreenCanvas, installFakeCanvas } from "../test/fakeCanvas.ts";
import { copyCanvas, hideFromPromises, openPrivateWindow } from "./pageRealm.ts";

installFakeCanvas();

const asThePages = <T extends object>(object: T): T =>
  Object.defineProperty(object, "wrappedJSObject", { value: object, configurable: true });

afterEach(() => {
  vi.restoreAllMocks();
  delete (window as { wrappedJSObject?: unknown }).wrappedJSObject;
});

test("a canvas of the page's is copied without a promise of the page's", async () => {
  const canvas = new FakeOffscreenCanvas(2, 1);
  canvas.data.set([1, 2, 3, 255, 0, 0, 0, 0]);
  const plain = vi.spyOn(globalThis, "createImageBitmap");

  const own = await copyCanvas(canvas as unknown as OffscreenCanvas);
  assert.equal(plain.mock.calls.length, 1, "the plain call where there is nothing to hide from");
  const copy = await copyCanvas(asThePages(canvas) as unknown as OffscreenCanvas);
  assert.equal(plain.mock.calls.length, 1);
  assert.deepEqual(asFakeBitmap(copy).data, asFakeBitmap(own).data);
  assert.deepEqual([...canvas.data], [1, 2, 3, 255, 0, 0, 0, 0], "the canvas keeps its picture");
});

test("a page with a `then` for every object isn't asked about a hidden one", async () => {
  const asked: unknown[] = [];
  class Page {
    // eslint-disable-next-line unicorn/no-thenable -- what such a page does
    get then(): undefined {
      asked.push(this);
      return undefined;
    }
  }
  await Promise.resolve(asThePages(new Page()));
  assert.equal(asked.length, 1);
  await Promise.resolve(hideFromPromises(asThePages(new Page())));
  assert.equal(asked.length, 1);
});

test("outside a Firefox content script the private window is this one", async () => {
  const opened = await openPrivateWindow();
  assert.equal(opened.view, globalThis);
  opened.close();
  assert.equal(opened.gone, false);
});

test("the private window is out of the page's reach, and goes when closed", async () => {
  asThePages(window);
  const before = document.documentElement.children.length;
  const opened = await openPrivateWindow();
  assert.notEqual(opened.view, window);
  assert.equal(opened.gone, false);
  assert.equal(document.querySelectorAll("iframe").length, 0);
  const host = document.documentElement.lastElementChild!;
  assert.equal(document.documentElement.children.length, before + 1);
  assert.equal(host.shadowRoot, null);

  host.remove();
  assert.equal(opened.gone, true, "it says so when the page removes it");
  opened.close();
  assert.equal(document.documentElement.children.length, before);
});
