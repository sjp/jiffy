// Shapes to cut the overlay along, and the CSS `clip-path` that does it.
//
// Every shape is a polygon, in a plain list of corners. A rectangle alone won't do:
// an image may be turned in a box that isn't, or the box may have round corners. And
// as polygons, the shapes of several boxes intersect with one short algorithm, and
// still are polygons under any 2D transform.

export interface Point {
  readonly x: number;
  readonly y: number;
}

/** Corners in order, either way round. Fewer than three enclose nothing. */
export type Polygon = readonly Point[];

/** A distance for each side of a box. */
export interface Sides {
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly left: number;
}

/** Horizontal and vertical radius of a corner. */
export type Radius = readonly [x: number, y: number];

/** From the top left, clockwise, as CSS lists them. */
export type Radii = readonly [Radius, Radius, Radius, Radius];

/**
 * Stands for "as far as anything is drawn", on a side where nothing is cut off. Far
 * enough out that no shadow or outline reaches it.
 */
export const FAR = 9999;

// In pixels, and well below what can be seen.
const EPSILON = 1e-3;

/** The edges of a box, each at its own coordinate rather than a distance. */
export function rectangle({ top, right, bottom, left }: Sides): Polygon {
  // A box with more cut off one side than there is of it is empty, not inside out.
  if (right <= left || bottom <= top) return [];
  return [
    { x: left, y: top },
    { x: right, y: top },
    { x: right, y: bottom },
    { x: left, y: bottom },
  ];
}

/** An arc, as corners close enough together to be within a tenth of a pixel of it. */
function arc(centre: Point, [rx, ry]: Radius, from: number, turn: number): Point[] {
  const steps = Math.ceil(Math.min(64, Math.sqrt(Math.max(rx, ry)) * 8 * Math.abs(turn)));
  return Array.from({ length: steps + 1 }, (_, i) => {
    const angle = (from + (turn * i) / steps) * 2 * Math.PI;
    return { x: centre.x + rx * Math.cos(angle), y: centre.y + ry * Math.sin(angle) };
  });
}

export function ellipse(centre: Point, radius: Radius): Polygon {
  if (!(radius[0] > 0 && radius[1] > 0)) return [];
  return arc(centre, radius, 0, 1).slice(1); // it ends where it starts
}

/** `rectangle`, with rounded corners. */
export function roundedRectangle(edges: Sides, radii: Radii): Polygon {
  const { top, right, bottom, left } = edges;
  const sharp = rectangle(edges);
  if (sharp.length === 0) return sharp;
  // CSS shrinks all the corners alike when two of them don't fit along a side.
  const [topLeft, topRight, bottomRight, bottomLeft] = radii;
  const fit = Math.min(
    1,
    (right - left) / Math.max(topLeft[0] + topRight[0], bottomLeft[0] + bottomRight[0]),
    (bottom - top) / Math.max(topLeft[1] + bottomLeft[1], topRight[1] + bottomRight[1]),
  );
  return sharp.flatMap((corner, i) => {
    const rx = radii[i]![0] * fit;
    const ry = radii[i]![1] * fit;
    if (!(rx > 0 && ry > 0)) return [corner];
    const centre = {
      x: corner.x + (corner.x === left ? rx : -rx),
      y: corner.y + (corner.y === top ? ry : -ry),
    };
    return arc(centre, [rx, ry], 0.5 + i / 4, 0.25);
  });
}

/** Which side of the line from `a` to `b` the point `p` is on, and how far, times its length. */
function side(a: Point, b: Point, p: Point): number {
  return (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
}

/** Twice the area, negative for corners listed the other way round. */
function signedArea(polygon: Polygon): number {
  return polygon.reduce(
    (sum, p, i) => sum + side({ x: 0, y: 0 }, p, polygon[(i + 1) % polygon.length]!),
    0,
  );
}

function isConvex(polygon: Polygon): boolean {
  const way = Math.sign(signedArea(polygon));
  const { length } = polygon;
  // A pentagram also turns the same way at every corner, but goes round twice.
  let turned = 0;
  for (let i = 0; i < length; i++) {
    const a = polygon[i]!;
    const b = polygon[(i + 1) % length]!;
    const c = polygon[(i + 2) % length]!;
    if (side(a, b, c) * way < -EPSILON) return false;
    const cross = side(a, b, c);
    const dot = (b.x - a.x) * (c.x - b.x) + (b.y - a.y) * (c.y - b.y);
    turned += Math.abs(Math.atan2(cross, dot));
  }
  return turned < 2 * Math.PI + 0.1;
}

/** The part of `subject` inside `convex`: what is left after cutting along each side. */
function cut(subject: Polygon, convex: Polygon): Polygon {
  const way = Math.sign(signedArea(convex));
  let left = subject;
  convex.forEach((a, i) => {
    const b = convex[(i + 1) % convex.length]!;
    if (Math.hypot(b.x - a.x, b.y - a.y) < EPSILON) return; // no side at all
    const kept: Point[] = [];
    left.forEach((p, j) => {
      const q = left[(j + 1) % left.length]!;
      const atP = side(a, b, p) * way;
      const atQ = side(a, b, q) * way;
      if (atP >= 0) kept.push(p);
      if ((atP > 0 && atQ < 0) || (atP < 0 && atQ > 0)) {
        const t = atP / (atP - atQ);
        kept.push({ x: p.x + (q.x - p.x) * t, y: p.y + (q.y - p.y) * t });
      }
    });
    left = kept;
  });
  return left;
}

/** Too small for anything to show through. */
function isEmpty(polygon: Polygon): boolean {
  return polygon.length < 3 || Math.abs(signedArea(polygon)) < EPSILON;
}

/**
 * The area two polygons have in common. At least one has to be convex, as every box
 * is; of two that aren't, such as a star in a star, only `a` counts.
 */
export function intersect(a: Polygon, b: Polygon): Polygon {
  if (isEmpty(a) || isEmpty(b)) return [];
  if (isConvex(b)) return cut(a, b);
  return isConvex(a) ? cut(b, a) : a;
}

// Browsers lay out in 64ths of a pixel, which six decimals give exactly. An edge that
// is meant for a whole pixel and misses it by any less can take in the next one.
const px = (n: number): string => `${Number(n.toFixed(6))}px`;

/**
 * As a `clip-path` for an element `width` by `height` in size, whose top left corner
 * the polygon is measured from.
 */
export function toClipPath(polygon: Polygon, width: number, height: number): string {
  if (isEmpty(polygon)) return "inset(50%)"; // from every side, so to nothing
  const xs = polygon.map((p) => p.x);
  const ys = polygon.map((p) => p.y);
  const left = Math.min(...xs);
  const right = Math.max(...xs);
  const top = Math.min(...ys);
  const bottom = Math.max(...ys);
  const near = (n: number, m: number): boolean => Math.abs(n - m) < EPSILON;
  const isUpright = polygon.every(
    ({ x, y }) => (near(x, left) || near(x, right)) && (near(y, top) || near(y, bottom)),
  );
  if (!isUpright) return `polygon(${polygon.map(({ x, y }) => `${px(x)} ${px(y)}`).join(", ")})`;
  // Browsers clip to a rectangle more cheaply than to a path.
  if (left <= -FAR && top <= -FAR && right >= FAR && bottom >= FAR) return "none";
  return `inset(${[top, width - right, height - bottom, left].map(px).join(" ")})`;
}
