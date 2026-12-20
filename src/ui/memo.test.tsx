// Unit test for memo: a wrapped component re-renders only when a prop changes.
import "../test/setup-dom.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

import { render } from "preact";
import { act } from "preact/test-utils";

import { memo } from "./memo.ts";

let renders = 0;
const Label = memo(function Label({ text, onPick }: { text: string; onPick?: () => void }) {
  renders++;
  return <button onClick={onPick}>{text}</button>;
});

const box = document.createElement("div");
document.body.appendChild(box);
const pick = () => {};
const draw = (text: string, onPick?: () => void) =>
  act(() => render(<Label text={text} onPick={onPick} />, box));

// Each case builds on the render count the one before it left behind.
await test("memo re-renders only when a prop changes", async (t) => {
  await t.test("the first render draws", async () => {
    await draw("a", pick);
    assert.equal(renders, 1);
    assert.equal(box.textContent, "a");
  });

  await t.test("the same props do not re-render", async () => {
    await draw("a", pick);
    assert.equal(renders, 1, "same props → no re-render");
  });

  await t.test("a changed prop re-renders", async () => {
    await draw("b", pick);
    assert.equal(renders, 2, "a changed prop re-renders");
    assert.equal(box.textContent, "b");
  });

  await t.test("a new callback is a changed prop", async () => {
    await draw("b", () => {});
    assert.equal(renders, 3, "a new callback is a changed prop");
  });

  await t.test("a prop going away is a change", async () => {
    await draw("b");
    assert.equal(renders, 4, "a prop going away is a change");
  });
});

render(null, box);
