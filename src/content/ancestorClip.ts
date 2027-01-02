// What the elements around an image cut off it.
//
// The overlay is attached to <html>, or to a dialog, and not where the image is. So
// the scrolling pane, carousel or round card that the page shows the image through
// does nothing to it, and the same cut has to be worked out and made on the overlay.
//
// Two things in CSS cut off what is inside an element:
//
// - `overflow`, and paint containment, which cuts at the same edge. These only
//   apply to what is laid out inside the element. An absolutely or fixed positioned
//   one is laid out in its *containing block*, which may be further out, and then
//   shows outside everything in between.
// - `clip-path`, which cuts all that is drawn with the element, positioned or not.
import { keywords, movesFixed } from "./host";
import type { HostPlace } from "./host";
import { ellipse, rectangle, roundedRectangle } from "./polygon";
import type { Point, Polygon, Radii, Radius, Sides } from "./polygon";
import {
  accumulatedTransform,
  apply,
  IDENTITY,
  isIdentity,
  isTransformable,
  originUnderTransform,
  paddingEdge,
  parentElementOrHost,
  px,
  untransformedSize,
} from "./transformBox";
import type { Linear2D } from "./transformBox";

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

/** Whether `value` is anything but `none`; jsdom leaves some of them blank. */
const isSet = (value: string | undefined): boolean =>
  value !== undefined && value !== "" && value !== "none";

/** Whether `contain: paint`, or something that implies it, is set. */
function containsPaint(style: CSSStyleDeclaration): boolean {
  return (
    /\b(paint|strict|content)\b/.test(style.contain) ||
    // Not reflected in the computed `contain`.
    style.contentVisibility === "auto" ||
    style.contentVisibility === "hidden"
  );
}

type OutOfFlow = "absolute" | "fixed" | null;

/** How an element is positioned, if that takes it out of the boxes around it. */
function outOfFlow(style: CSSStyleDeclaration): OutOfFlow {
  return style.position === "absolute" || style.position === "fixed" ? style.position : null;
}

/** Whether `node` is the containing block for something in it that is `positioned` so. */
function holds(node: Element, style: CSSStyleDeclaration, positioned: OutOfFlow): boolean {
  if (positioned === null) return true;
  if (positioned === "absolute" && style.position !== "" && style.position !== "static")
    return true;
  // Of the rest, only filters apply to an element that flows as part of a line.
  if (!isTransformable(node, style)) {
    return (
      isSet(style.filter) ||
      isSet(style.backdropFilter) ||
      keywords(style.willChange).some((word) => word === "filter" || word === "backdrop-filter")
    );
  }
  return (
    movesFixed(style) ||
    containsPaint(style) ||
    isSet(style.offsetPath) ||
    style.transformStyle === "preserve-3d" ||
    node.localName === "foreignObject"
  );
}

/**
 * Whether the browser applies `node`'s `overflow` to the page as a whole instead: to
 * the edges of the window, which the overlay can't show outside of anyway. That is
 * what becomes of <body>'s, unless <html> has one of its own.
 */
function isViewportOverflow(node: Element): boolean {
  if (node !== document.body) return false;
  const root = getComputedStyle(document.documentElement);
  return (
    (root.overflowX === "visible" || root.overflowX === "") &&
    !isSet(root.contain) &&
    !isSet(getComputedStyle(node).contain)
  );
}

// Boxes in a table that only hold its cells, which can't clip.
const TABLE_PARTS = /^table-(row|row-group|header-group|footer-group|column|column-group)$/;

/** Whether `overflow` and containment apply to the kind of box that `node` is. */
function canClip(node: Element, style: CSSStyleDeclaration): boolean {
  if (node.namespaceURI === SVG_NAMESPACE) return /^(svg|foreignObject)$/.test(node.localName);
  return isTransformable(node, style) && !TABLE_PARTS.test(style.display);
}

/** Where an element's border box is, before its transform and after. */
interface Box {
  readonly width: number;
  readonly height: number;
  readonly matrix: Linear2D;
  /** Where in the viewport its top left corner ends up. */
  readonly origin: Point;
}

function measure(node: Element, top: Element | null): Box {
  const rect = node.getBoundingClientRect();
  // Something in 3D is taken for the upright rectangle it fills, as the image is.
  const matrix = accumulatedTransform(node, top) ?? IDENTITY;
  const { width, height } = isIdentity(matrix) ? rect : untransformedSize(node as HTMLElement);
  return { width, height, matrix, origin: originUnderTransform(matrix, width, height, rect) };
}

/** `polygon`, measured from the corner of `box`, in viewport coordinates. */
function toViewport(polygon: Polygon, { matrix, origin }: Box): Polygon {
  return polygon.map((point) => {
    const { x, y } = apply(matrix, point.x, point.y);
    return { x: origin.x + x, y: origin.y + y };
  });
}

/**
 * `edges` of an upright box, moved to whole device pixels. Browsers put the edge that
 * `overflow` cuts along there, and the picture's own as well. A clip path is smoothed
 * instead, which would leave a faint line along an image that just fills its box.
 */
function snap(edges: Sides, { matrix, origin }: Box): Sides {
  if (!isIdentity(matrix)) return edges;
  const ratio = window.devicePixelRatio || 1;
  const to = (edge: number, start: number): number =>
    Math.round((start + edge) * ratio) / ratio - start;
  return {
    top: to(edges.top, origin.y),
    right: to(edges.right, origin.x),
    bottom: to(edges.bottom, origin.y),
    left: to(edges.left, origin.x),
  };
}

/** The values in a list separated by spaces, of which `calc()` has some of its own. */
function words(value: string | undefined): string[] {
  return (value ?? "").match(/(?:[^\s(]|\((?:[^()]|\([^()]*\))*\))+/g) ?? [];
}

/** A computed length, percentage, or sum of those in `calc()`, in pixels. */
function length(value: string | undefined, whole: number): number {
  let sum = 0;
  for (const [, sign, amount, unit] of (value ?? "").matchAll(
    /([-+]?)\s*(\d*\.?\d+(?:e[-+]?\d+)?)(px|%)/g,
  )) {
    const size = unit === "%" ? (Number(amount) / 100) * whole : Number(amount);
    sum += sign === "-" ? -size : size;
  }
  return sum;
}

/** How far inside the border box the edge that CSS calls `name` is. */
function insetOf(name: string | undefined, style: CSSStyleDeclaration): Sides {
  const border = {
    top: px(style.borderTopWidth),
    right: px(style.borderRightWidth),
    bottom: px(style.borderBottomWidth),
    left: px(style.borderLeftWidth),
  };
  if (name === "padding-box") return border;
  if (name !== "content-box") return { top: 0, right: 0, bottom: 0, left: 0 };
  return {
    top: border.top + px(style.paddingTop),
    right: border.right + px(style.paddingRight),
    bottom: border.bottom + px(style.paddingBottom),
    left: border.left + px(style.paddingLeft),
  };
}

const VISUAL_BOX = /\b(?:border|padding|content)-box\b/;

/**
 * The radius of a corner whose edges are moved in by `dx` and `dy`, or out if those
 * are negative. A sharp corner stays sharp, and a slightly rounded one nearly so.
 */
function moved([rx, ry]: Radius, dx: number, dy: number): Radius {
  const grow = (r: number, by: number): number =>
    by >= 0 || r >= -by ? Math.max(0, r - by) : r - by * (1 - (1 + r / by) ** 3);
  return [grow(rx, dx), grow(ry, dy)];
}

/**
 * The element's rounded corners, with its edges moved in by `inset`. By way of the
 * padding box, as the browser does it: what it has left of a corner there is what
 * grows with a margin.
 */
function cornerRadii(style: CSSStyleDeclaration, { width, height }: Box, inset: Sides): Radii {
  const border = insetOf("padding-box", style);
  const read = (value: string | undefined, x: "left" | "right", y: "top" | "bottom"): Radius => {
    const [rx, ry = rx] = words(value);
    const inner = moved([length(rx, width), length(ry, height)], border[x], border[y]);
    return moved(inner, inset[x] - border[x], inset[y] - border[y]);
  };
  return [
    read(style.borderTopLeftRadius, "left", "top"),
    read(style.borderTopRightRadius, "right", "top"),
    read(style.borderBottomRightRadius, "right", "bottom"),
    read(style.borderBottomLeftRadius, "left", "bottom"),
  ];
}

// For a side that isn't cut. An image can be very far down the element it is in.
const UNBOUNDED = 1e7;

/** What `overflow` and paint containment leave of what is inside `node`. */
function overflowShapes(node: Element, style: CSSStyleDeclaration, box: Box): Polygon[] {
  const contained = containsPaint(style);
  const cutsX = contained || style.overflowX !== "visible";
  const cutsY = contained || style.overflowY !== "visible";
  const scrolls = /hidden|scroll|auto/.test(style.overflowX);
  // There can be a margin around it, if it can't be scrolled and both directions are
  // cut. The browser cuts an SVG element along its content box.
  const isSvg = node.localName === "svg" && node.namespaceURI === SVG_NAMESPACE;
  const hasMargin = !scrolls && cutsX && cutsY;
  const margin = isSvg ? "content-box" : hasMargin ? (style.overflowClipMargin ?? "") : "";
  const from = insetOf(VISUAL_BOX.exec(margin)?.[0] ?? "padding-box", style);
  const by = length(margin, 0);
  const inset = {
    top: from.top - by,
    right: from.right - by,
    bottom: from.bottom - by,
    left: from.left - by,
  };
  const edges = snap(
    {
      top: inset.top,
      right: box.width - inset.right,
      bottom: box.height - inset.bottom,
      left: inset.left,
    },
    box,
  );
  if (!cutsX) return [rectangle({ ...edges, left: -UNBOUNDED, right: UNBOUNDED })];
  if (!cutsY) return [rectangle({ ...edges, top: -UNBOUNDED, bottom: UNBOUNDED })];
  const shapes = [roundedRectangle(edges, cornerRadii(style, box, inset))];
  if (/scroll|auto/.test(`${style.overflowX} ${style.overflowY}`)) {
    // Scrollbars lie inside the border, and what the client size leaves over is
    // theirs, but for the rounding: it is in whole pixels. The same space can be kept
    // free on the other side, but that isn't cut off.
    const isRtl = style.direction === "rtl";
    const start = paddingEdge(node.clientLeft, style.borderLeftWidth);
    const end = start + node.clientWidth;
    const foot = inset.top + node.clientHeight;
    const isBar = (size: number): boolean => size >= 2;
    shapes.push(
      rectangle({
        top: edges.top,
        right: !isRtl && isBar(box.width - inset.right - end) ? end : edges.right,
        bottom: isBar(box.height - inset.bottom - foot) ? foot : edges.bottom,
        left: isRtl && isBar(start - inset.left) ? start : edges.left,
      }),
    );
  }
  return shapes;
}

/** One value for each side, from a list that leaves out those that repeat. */
function eachSide<T>([top, right = top, bottom = top, left = right]: T[]): (T | undefined)[] {
  return [top, right, bottom, left];
}

/**
 * A computed position in an area of `width` by `height`, from its top left corner.
 * Some browsers, such as Chrome 148, give a position that was measured from other
 * sides as it was written, like `right 80px top 90px`, rather than as just x and y.
 */
function positionIn(position: string, width: number, height: number): Point {
  const parts = words(position);
  const [xSide, x, ySide, y] = parts.length === 4 ? parts : ["left", parts[0], "top", parts[1]];
  const fromLeft = length(x, width);
  const fromTop = length(y, height);
  return {
    x: xSide === "right" ? width - fromLeft : fromLeft,
    y: ySide === "bottom" ? height - fromTop : fromTop,
  };
}

/**
 * The shape a computed `clip-path` cuts out of `box`, measured from its corner. Null
 * for none, and for those not followed here: paths, SVG elements and the boxes that
 * only SVG elements have.
 */
function clipPathShape(style: CSSStyleDeclaration, box: Box): Polygon | null {
  const [, name, body = "", boxName = ""] =
    /^(inset|circle|ellipse|polygon)\((.*)\)\s*([a-z-]*)$/.exec(style.clipPath ?? "") ?? [];
  if (!name || (boxName !== "" && !VISUAL_BOX.test(boxName))) return null;
  const inset = insetOf(boxName, style);
  const width = box.width - inset.left - inset.right;
  const height = box.height - inset.top - inset.bottom;
  const at = (x: string | undefined, y: string | undefined): Point => ({
    x: inset.left + length(x, width),
    y: inset.top + length(y, height),
  });

  if (name === "polygon") {
    return body
      .split(",")
      .map(words)
      .filter((point) => point.length === 2) // the first may be a fill rule
      .map(([x, y]) => at(x, y));
  }

  if (name === "inset") {
    const [sides = "", round = ""] = body.split(/\bround\b/);
    const [top, right, bottom, left] = eachSide(words(sides));
    const start = at(left, top);
    const [rx = "", ry = rx] = round.split("/");
    const ys = eachSide(words(ry));
    const radii = eachSide(words(rx)).map((x, i): Radius => [
      length(x, width),
      length(ys[i], height),
    ]);
    return roundedRectangle(
      {
        top: start.y,
        right: inset.left + width - length(right, width),
        bottom: inset.top + height - length(bottom, height),
        left: start.x,
      },
      radii as unknown as Radii,
    );
  }

  const [size = "", position = "50% 50%"] = body.split(/\bat\b/);
  const { x, y } = positionIn(position, width, height);
  const centre = { x: inset.left + x, y: inset.top + y };
  const across = [centre.x - inset.left, inset.left + width - centre.x].map(Math.abs);
  const down = [centre.y - inset.top, inset.top + height - centre.y].map(Math.abs);
  const radius = (value: string | undefined, whole: number, distances: number[]): number => {
    if (value === "farthest-side") return Math.max(...distances);
    return value === undefined || value === "closest-side"
      ? Math.min(...distances)
      : length(value, whole);
  };
  const [rx, ry] = words(size);
  if (name === "circle") {
    const r = radius(rx, Math.hypot(width, height) / Math.SQRT2, [...across, ...down]);
    return ellipse(centre, [r, r]);
  }
  return ellipse(centre, [radius(rx, width, across), radius(ry, height, down)]);
}

/**
 * What the elements around `img` let it be seen through, in viewport coordinates: all
 * of these at once, so none at all means the image isn't cut off.
 *
 * Only what doesn't cut off the overlay by itself is listed. A host that is a child of
 * an element is cut by that element and everything around it, and one in the top layer
 * by nothing, as is the top-layer element the image is in (see ./topLayer).
 *
 * Runs on every scroll, so a box is only measured once it is known to cut something.
 */
export function ancestorClips(img: Element, place: HostPlace): Polygon[] {
  const shapes: Polygon[] = [];
  if (img === place.top) return shapes;
  const end = place.within ?? document.documentElement;
  let positioned = outOfFlow(getComputedStyle(img));
  for (
    let node = parentElementOrHost(img);
    node && node !== end;
    node = parentElementOrHost(node)
  ) {
    const style = getComputedStyle(node);
    // With no box, there is nothing to cut along and nothing to be positioned in.
    if (style.display !== "contents") {
      let box: Box | undefined;
      if (holds(node, style, positioned)) {
        positioned = outOfFlow(style);
        const cuts =
          containsPaint(style) ||
          [style.overflowX, style.overflowY].some((value) => isSet(value) && value !== "visible");
        if (cuts && canClip(node, style) && !isViewportOverflow(node)) {
          box = measure(node, place.top);
          for (const shape of overflowShapes(node, style, box)) {
            shapes.push(toViewport(shape, box));
          }
        }
      }
      if (isSet(style.clipPath)) {
        box ??= measure(node, place.top);
        const shape = clipPathShape(style, box);
        if (shape) shapes.push(toViewport(shape, box));
      }
    }
    if (node === place.top) break;
  }
  return shapes;
}
