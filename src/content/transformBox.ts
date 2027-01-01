// Where to put the overlay canvas when the <img> is transformed.
//
// `getBoundingClientRect()` returns the *axis-aligned* box: for an image that a
// page has rotated, skewed or scaled with CSS — `transform`, or the separate
// `rotate` and `scale` — its own, or that of a gallery container above it — that
// rect is the shadow the image casts, not the image. Sizing the canvas from it
// draws playback upright and too big inside a rotated frame.
//
// So we reproduce the transform on the canvas instead. Two pieces are needed:
// the accumulated matrix (this element's transform and every ancestor's,
// multiplied), and where the *untransformed* box sits. We take only the linear
// (2x2) part of each matrix and recover the translation from the measured rect —
// see `originUnderTransform`. That keeps the walk cheap and, more importantly,
// leaves layout out of it: element offsets, scroll positions, `transform-origin`
// and positioned ancestors all move a box without rotating it, and the browser
// has already accounted for every one of them in the rect it handed us.
//
// This is pure geometry over DOM measurements, kept out of ./overlay so it can
// be exercised with stubbed rects and styles (jsdom has no layout).

/**
 * The linear part of a 2D affine transform, named as in CSS `matrix(a, b, c, d,
 * e, f)`: (a, b) is where the x unit vector lands and (c, d) the y one. The
 * translation (e, f) is dropped on purpose.
 */
export interface Linear2D {
  readonly a: number;
  readonly b: number;
  readonly c: number;
  readonly d: number;
}

export const IDENTITY: Linear2D = { a: 1, b: 0, c: 0, d: 1 };

// Sub-pixel slack for the identity test: a transform chain that cancels out
// (scale(2) inside scale(0.5)) can leave rounding dust, and treating that as a
// transform would cost us the exact fractional rect of the untransformed path.
const EPSILON = 1e-6;

/** Computed `transform` values are always resolved to one of these two forms. */
const MATRIX_RE = /^matrix\(([^)]*)\)$/;

/**
 * The linear part of a computed `transform` value, or `null` if it isn't a 2D
 * matrix — `matrix3d(...)` from a 3D rotation or a `perspective()`, which no
 * 2x2 matrix can stand in for. Callers fall back to the bounding box there.
 */
export function parseLinear(value: string): Linear2D | null {
  const trimmed = value.trim();
  if (trimmed === "" || trimmed === "none") return IDENTITY;
  const [, body] = MATRIX_RE.exec(trimmed) ?? [];
  if (body === undefined) return null;
  const parts = body.split(",").map((part) => Number.parseFloat(part));
  if (parts.length !== 6 || parts.some((n) => !Number.isFinite(n))) return null;
  const [a = 0, b = 0, c = 0, d = 0] = parts;
  return { a, b, c, d };
}

/** Degrees in each CSS angle unit. Browsers needn't compute them all to `deg`. */
const DEGREES: Readonly<Record<string, number>> = {
  deg: 1,
  grad: 0.9,
  rad: 180 / Math.PI,
  turn: 360,
};
const ANGLE_RE = /^([-+.\de]+?)(deg|grad|rad|turn)$/;

const AXES: Readonly<Record<string, readonly number[]>> = {
  x: [1, 0, 0],
  y: [0, 1, 0],
  z: [0, 0, 1],
};

/**
 * The linear part of a computed `rotate` value: an angle, after an axis (a letter
 * or a vector) unless it turns in the plane of the page. `null` if it tips the
 * element out of that plane. Half a turn about an axis in the plane, as in
 * `y 180deg`, doesn't: that is a mirror image, as flat as it was.
 */
export function parseRotate(value: string | undefined): Linear2D | null {
  const words = (value ?? "").split(/\s+/).filter(Boolean);
  const last = words.pop() ?? "none";
  if (last === "none") return IDENTITY;
  const [, amount = "", unit = ""] = ANGLE_RE.exec(last) ?? [];
  const angle = (Number.parseFloat(amount) * (DEGREES[unit] ?? NaN) * Math.PI) / 180;
  const axis = words.length > 1 ? words.map(Number) : AXES[words[0] ?? "z"];
  if (axis?.length !== 3 || ![angle, ...axis].every(Number.isFinite)) return null;
  const length = Math.hypot(...axis);
  if (length === 0) return IDENTITY; // no axis to turn about
  const [x = 0, y = 0, z = 0] = axis.map((n) => n / length);
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  // How far the page's normal still points along itself, either way round.
  if (Math.abs(cos + z * z * (1 - cos)) < 1 - EPSILON) return null;
  return {
    a: cos + x * x * (1 - cos),
    b: x * y * (1 - cos) + z * sin,
    c: x * y * (1 - cos) - z * sin,
    d: cos + y * y * (1 - cos),
  };
}

/**
 * The linear part of a computed `scale` value: one number for both directions, or
 * one each. A third, for depth, changes nothing about a flat picture: whatever
 * could tip that depth into view is 3D itself, and found where it is set.
 */
export function parseScale(value: string | undefined): Linear2D | null {
  const words = (value ?? "").split(/\s+/).filter(Boolean);
  if (words.length === 0 || words[0] === "none") return IDENTITY;
  const factors = words.map((word) =>
    word.endsWith("%") ? Number(word.slice(0, -1)) / 100 : Number(word),
  );
  if (factors.length > 3 || !factors.every(Number.isFinite)) return null;
  const [x = 1, y = x] = factors;
  return { a: x, b: 0, c: 0, d: y };
}

/** `outer` applied after `inner`, i.e. the matrix product outer x inner. */
export function multiply(outer: Linear2D, inner: Linear2D): Linear2D {
  return {
    a: outer.a * inner.a + outer.c * inner.b,
    b: outer.b * inner.a + outer.d * inner.b,
    c: outer.a * inner.c + outer.c * inner.d,
    d: outer.b * inner.c + outer.d * inner.d,
  };
}

export function isIdentity(m: Linear2D): boolean {
  return (
    Math.abs(m.a - 1) < EPSILON &&
    Math.abs(m.b) < EPSILON &&
    Math.abs(m.c) < EPSILON &&
    Math.abs(m.d - 1) < EPSILON
  );
}

/** As a CSS `transform` value, for a box whose `transform-origin` is `0 0`. */
export function toCssMatrix(m: Linear2D): string {
  return `matrix(${m.a}, ${m.b}, ${m.c}, ${m.d}, 0, 0)`;
}

/** A viewport-relative box — the part of a DOMRect this module reads. */
export interface MeasuredRect {
  readonly top: number;
  readonly left: number;
  readonly width: number;
  readonly height: number;
}

/**
 * Where the top-left of an untransformed `width` x `height` box has to sit, in
 * viewport coordinates, for `m` to map it onto `rect`.
 *
 * `rect` is the bounding box of the four transformed corners, so its top-left is
 * the *minimum* corner under `m` — not the image of (0, 0). Subtracting that
 * minimum recovers the translation the walk threw away, exactly, whatever mix of
 * layout offsets and transform origins produced it.
 */
export function originUnderTransform(
  m: Linear2D,
  width: number,
  height: number,
  rect: MeasuredRect,
): { x: number; y: number } {
  const corners = [
    { x: 0, y: 0 },
    { x: width, y: 0 },
    { x: 0, y: height },
    { x: width, y: height },
  ];
  let minX = Infinity;
  let minY = Infinity;
  for (const { x, y } of corners) {
    minX = Math.min(minX, m.a * x + m.c * y);
    minY = Math.min(minY, m.b * x + m.d * y);
  }
  return { x: rect.left - minX, y: rect.top - minY };
}

/**
 * Next element up as the page is laid out: out of a shadow tree to its host, and
 * from an element in a slot to that slot. An image inside a web component still
 * inherits transforms from the elements around the host, and one slotted into a
 * component from the elements around the slot.
 *
 * Exported because ./trackBox walks the same chain for the same reason — what
 * the image is laid out inside, wherever the page put it.
 */
export function parentElementOrHost(node: Element): Element | null {
  if (node.assignedSlot) return node.assignedSlot;
  if (node.parentElement) return node.parentElement;
  const parent = node.parentNode as (ShadowRoot & { host?: Element }) | null;
  return parent?.host ?? null;
}

/**
 * What an element's own style does to it: the `rotate`, `scale` and `transform`
 * properties, which CSS multiplies in that order. The computed `transform` leaves
 * the other two out. `null` if any of them is 3D.
 *
 * `translate` is left out like every other translation, and its depth too: only a
 * perspective or a 3D transform would make that show.
 */
function ownTransform(style: CSSStyleDeclaration): Linear2D | null {
  const rotate = parseRotate(style.rotate);
  const scale = parseScale(style.scale);
  const transform = parseLinear(style.transform);
  if (!rotate || !scale || !transform) return null;
  return multiply(multiply(rotate, scale), transform);
}

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

// The `display` values of boxes that CSS transforms and perspective pass over:
// those that flow as part of a line of text, and no box at all. Their computed
// style still has the values, as if they applied.
const UNTRANSFORMABLE = new Set([
  "inline",
  "inline list-item",
  "contents",
  "ruby",
  "ruby-base",
  "ruby-text",
]);

/**
 * Whether transforms on an ancestor of the image have any effect. Not for the
 * image itself: that is a replaced element, which can be transformed inline too.
 *
 * Exported for ./imageStyle, as what has no effect makes no stacking context.
 */
export function isTransformable(node: Element, style: CSSStyleDeclaration): boolean {
  // SVG elements aren't laid out as CSS boxes, and `inline` is only what their
  // `display` says by default.
  if (style.display !== "contents" && node.namespaceURI === SVG_NAMESPACE) return true;
  return !UNTRANSFORMABLE.has(style.display);
}

/**
 * Every CSS transform between `el`'s own box and the viewport, multiplied into
 * one matrix (outermost applied last). `null` means the chain contains something
 * a 2D matrix can't express: a 3D transform, or an ancestor `perspective`, which
 * warps a descendant's rendering without appearing in its own `transform`.
 *
 * `top` is the top-layer element `el` is in, if any. The walk ends there, because
 * the browser draws the top layer straight onto the viewport: whatever transforms
 * the elements around a modal dialog leaves the dialog itself alone.
 */
export function accumulatedTransform(el: Element, top: Element | null = null): Linear2D | null {
  let matrix = IDENTITY;
  let node: Element | null = el;
  while (node) {
    const style = getComputedStyle(node);
    if (node === el || isTransformable(node, style)) {
      // Only an ancestor's perspective distorts `el`; its own applies to children.
      if (node !== el && style.perspective !== "" && style.perspective !== "none") return null;
      const local = ownTransform(style);
      if (!local) return null;
      if (!isIdentity(local)) matrix = multiply(local, matrix);
    }
    if (node === top) break;
    node = parentElementOrHost(node);
  }
  return matrix;
}

/** A `getComputedStyle` length, or 0 for the ones jsdom/UA leave blank. */
export function px(value: string | undefined): number {
  const n = Number.parseFloat(value ?? "");
  return Number.isFinite(n) ? n : 0;
}

/**
 * The element's border-box size *before* any transform, at sub-pixel precision.
 *
 * The resolved `width`/`height` are used values, and both Gecko and Blink report
 * them in the element's own `box-sizing` terms: the content box by default, the
 * border box under `box-sizing: border-box`. So the padding and borders only go
 * back on in the first case — adding them to a border-box value would oversize
 * the canvas and, through `originUnderTransform`, offset it too.
 *
 * `offsetWidth`/`offsetHeight` are the same border-box measurement rounded to
 * whole pixels — good enough as a fallback for an element whose computed size
 * doesn't resolve to a length.
 */
export function untransformedSize(el: HTMLElement): { width: number; height: number } {
  const style = getComputedStyle(el);
  const width = Number.parseFloat(style.width);
  const height = Number.parseFloat(style.height);
  if (!Number.isFinite(width) || !Number.isFinite(height)) {
    return { width: el.offsetWidth, height: el.offsetHeight };
  }
  if (style.boxSizing === "border-box") return { width, height };
  return {
    width:
      width +
      px(style.paddingLeft) +
      px(style.paddingRight) +
      px(style.borderLeftWidth) +
      px(style.borderRightWidth),
    height:
      height +
      px(style.paddingTop) +
      px(style.paddingBottom) +
      px(style.borderTopWidth) +
      px(style.borderBottomWidth),
  };
}

/** Page-coordinate box plus the CSS `transform` that lays it over an element. */
export interface OverlayBox {
  /** Page coordinates (scroll included) of the untransformed box's top-left. */
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
  /** For an element whose `transform-origin` is `0 0`; `"none"` when upright. */
  readonly transform: string;
}

/**
 * The box an absolutely-positioned element needs to cover `el` exactly,
 * transforms and all.
 *
 * Untransformed images take the plain bounding-rect path, which is both cheaper
 * and exact — no size is inferred, and no rounding is introduced.
 *
 * `top` is as for `accumulatedTransform`.
 */
export function overlayBox(el: HTMLElement, top: Element | null = null): OverlayBox {
  const rect = el.getBoundingClientRect();
  const matrix = accumulatedTransform(el, top);
  if (!matrix || isIdentity(matrix)) {
    return {
      left: rect.left + window.scrollX,
      top: rect.top + window.scrollY,
      width: rect.width,
      height: rect.height,
      transform: "none",
    };
  }
  const { width, height } = untransformedSize(el);
  const origin = originUnderTransform(matrix, width, height, rect);
  return {
    left: origin.x + window.scrollX,
    top: origin.y + window.scrollY,
    width,
    height,
    transform: toCssMatrix(matrix),
  };
}

/** `m` undone, or null for one that flattens everything (`scale(0)`). */
export function invert(m: Linear2D): Linear2D | null {
  const det = m.a * m.d - m.b * m.c;
  if (Math.abs(det) < EPSILON) return null;
  return { a: m.d / det, b: -m.b / det, c: -m.c / det, d: m.a / det };
}

/** A matrix's effect on a point, or on the distance between two. */
export function apply(m: Linear2D, x: number, y: number): { x: number; y: number } {
  return { x: m.a * x + m.c * y, y: m.b * x + m.d * y };
}

/**
 * `clientLeft`/`clientTop`: a border's width, plus that of a scrollbar on the same
 * side, which a right-to-left scroller has on its left. Those are whole pixels,
 * so without a scrollbar the exact border width is used instead.
 */
export function paddingEdge(client: number, border: string): number {
  return Math.abs(client - px(border)) < 1 ? px(border) : client;
}

/**
 * `box` in the coordinates of an absolutely positioned child of `container`, the
 * top-layer element it is in, so the child ends up where `box` says.
 *
 * Such a child is measured from the container's padding box, moves as the
 * container scrolls, and is drawn with the container's own transform. So the
 * scroll offset is added, and the transform taken back out, or it would be
 * applied twice. Null if it can't be taken out: it is 3D, or flattens everything.
 */
export function boxWithin(box: OverlayBox, container: HTMLElement): OverlayBox | null {
  const outer = accumulatedTransform(container, container);
  const undo = outer && invert(outer);
  const own = parseLinear(box.transform);
  if (!undo || !own) return null;
  const rect = container.getBoundingClientRect();
  const style = getComputedStyle(container);
  const size = isIdentity(outer) ? rect : untransformedSize(container);
  const corner = originUnderTransform(outer, size.width, size.height, rect);
  const offset = apply(
    undo,
    box.left - window.scrollX - corner.x,
    box.top - window.scrollY - corner.y,
  );
  const transform = multiply(undo, own);
  return {
    left:
      offset.x - paddingEdge(container.clientLeft, style.borderLeftWidth) + container.scrollLeft,
    top: offset.y - paddingEdge(container.clientTop, style.borderTopWidth) + container.scrollTop,
    width: box.width,
    height: box.height,
    transform: isIdentity(transform) ? "none" : toCssMatrix(transform),
  };
}
