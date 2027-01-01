// Tests for the shapes the overlay is cut along. Pure geometry, so no DOM.
import assert from "node:assert/strict";

import { describe, test } from "vitest";

import {
  ellipse,
  FAR,
  intersect,
  rectangle,
  roundedRectangle,
  toClipPath,
  type Polygon,
  type Radii,
} from "./polygon.ts";

const box = (left: number, top: number, right: number, bottom: number): Polygon =>
  rectangle({ left, top, right, bottom });

/** The area inside, by the shoelace formula. */
function area(polygon: Polygon): number {
  let sum = 0;
  polygon.forEach((p, i) => {
    const q = polygon[(i + 1) % polygon.length]!;
    sum += p.x * q.y - p.y * q.x;
  });
  return Math.abs(sum) / 2;
}
const assertArea = (polygon: Polygon, expected: number, slack = 1e-6): void => {
  const got = area(polygon);
  assert.ok(Math.abs(got - expected) <= slack, `an area of ${got}, not ${expected}`);
};

const everywhere = box(-FAR, -FAR, FAR, FAR);
const diamond: Polygon = [
  { x: 50, y: 0 },
  { x: 100, y: 50 },
  { x: 50, y: 100 },
  { x: 0, y: 50 },
];

describe("intersect", () => {
  test("of two boxes is a box", () => {
    const both = intersect(box(0, 0, 100, 100), box(50, -20, 150, 40));
    assert.equal(toClipPath(both, 100, 100), "inset(0px 0px 60px 50px)");
  });

  test("is the same whichever way round the corners are listed", () => {
    for (const other of [diamond, diamond.toReversed()]) {
      assertArea(intersect(box(0, 0, 50, 100), other), 2500);
      assertArea(intersect(other, box(0, 0, 50, 100)), 2500);
    }
  });

  test("of boxes that don't meet, or have no area, is empty", () => {
    const square = box(0, 0, 10, 10);
    for (const other of [box(20, 0, 30, 10), box(10, 0, 30, 10), box(5, 5, 5, 9), []]) {
      assertArea(intersect(square, other), 0);
      assertArea(intersect(other, square), 0);
    }
  });

  test("keeps the hollows of a shape, if the other has none", () => {
    // An arrowhead: a square with a triangle taken out of its right side.
    const arrow = [...box(0, 0, 100, 100)];
    arrow.splice(2, 0, { x: 50, y: 50 });
    assertArea(arrow, 7500);
    const top = box(0, 0, 100, 50);
    assertArea(intersect(arrow, top), 3750);
    assertArea(intersect(top, arrow), 3750);
    assert.equal(intersect(arrow, arrow), arrow, "of two with hollows, the first");
  });

  test("doesn't take a pentagram for a shape without hollows", () => {
    const star = [0, 2, 4, 1, 3].map((i) => ({
      x: 50 * Math.sin((i * 2 * Math.PI) / 5),
      y: 50 * Math.cos((i * 2 * Math.PI) / 5),
    }));
    assert.equal(intersect(star, star), star);
    assert.notEqual(intersect(diamond, diamond), diamond);
  });
});

describe("rounded shapes", () => {
  const all = (x: number, y = x): Radii => [
    [x, y],
    [x, y],
    [x, y],
    [x, y],
  ];
  const edges = { left: 10, top: 20, right: 210, bottom: 120 };

  test("have as much cut off their corners as an arc does", () => {
    assertArea(roundedRectangle(edges, all(30)), 200 * 100 - (4 - Math.PI) * 30 ** 2, 10);
    assertArea(ellipse({ x: 5, y: 5 }, [100, 40]), Math.PI * 100 * 40, 25);
  });

  test("have sharp corners where either radius is zero", () => {
    assert.deepEqual(roundedRectangle(edges, all(0)), rectangle(edges));
    assert.deepEqual(roundedRectangle(edges, all(30, 0)), rectangle(edges));
  });

  test("have their radii shrunk alike when they don't fit", () => {
    assertArea(roundedRectangle(edges, all(500)), 200 * 100 - (4 - Math.PI) * 50 ** 2, 20);
  });

  test("are empty without a size", () => {
    assert.deepEqual(roundedRectangle({ ...edges, right: 0 }, all(5)), []);
    assert.deepEqual(ellipse({ x: 0, y: 0 }, [0, 10]), []);
  });
});

describe("toClipPath", () => {
  test("cuts nothing when nothing is cut off", () => {
    assert.equal(toClipPath(everywhere, 300, 200), "none");
  });

  test("leaves what is drawn around the box where only one side is cut", () => {
    const visible = intersect(everywhere, box(-1e7, -1e7, 250, 1e7));
    assert.equal(toClipPath(visible, 300, 200), "inset(-9999px 50px -9799px -9999px)");
  });

  test("hides everything when nothing is left", () => {
    assert.equal(toClipPath([], 300, 200), "inset(50%)");
  });

  test("is a polygon for anything but an upright box", () => {
    assert.equal(
      toClipPath(diamond, 300, 200),
      "polygon(50px 0px, 100px 50px, 50px 100px, 0px 50px)",
    );
  });
});
