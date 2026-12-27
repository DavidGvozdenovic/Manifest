import {
  IR_VERSION,
  type BuildOptions,
  type IRArtboard,
  type IRDocument,
  type IRGeometry,
  type IRGradientPaint,
  type IRGroupNode,
  type IRImagePaint,
  type IRNode,
  type IROpacityMask,
  type IRPaint,
  type IRPathNode,
  type IRPoint,
  type IRRect,
  type IRSolidPaint,
  type IRStroke,
  type IRSubpath,
  type IRTextNode,
  type IRTextRun,
} from '@f2a/schema';

export interface Asset {
  ref: string;
  bytes: Uint8Array;
}

interface Ctx {
  ox: number;
  oy: number;
  warnings: string[];
  assets: Map<string, Asset>;
  /** Solid behind the current artboard, used for fade overlays. */
  reveal?: IRSolidPaint;
  ppi: number;
  /** Draw every text as Figma's own glyph shapes instead of live type. */
  outlineText: boolean;
  /** Send glyph shapes along with live type, for fonts Illustrator does not have. */
}

type Vec = [number, number];
const EPS = 1e-6;

function transformOf(node: SceneNode): Transform {
  return node.absoluteTransform;
}

/** Axis-aligned box of a transformed rectangle. A 90° frame stays the size you see, not 0×0. */
function boundsOf(m: Transform, w: number, h: number): IRRect {
  const pts: Vec[] = [
    [m[0][2], m[1][2]],
    [m[0][0] * w + m[0][2], m[1][0] * w + m[1][2]],
    [m[0][0] * w + m[0][1] * h + m[0][2], m[1][0] * w + m[1][1] * h + m[1][2]],
    [m[0][1] * h + m[0][2], m[1][1] * h + m[1][2]],
  ];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of pts) {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

function apply(m: Transform, x: number, y: number, ctx: Ctx): Vec {
  return [
    m[0][0] * x + m[0][1] * y + m[0][2] - ctx.ox,
    m[1][0] * x + m[1][1] * y + m[1][2] - ctx.oy,
  ];
}

function isAxisAligned(m: Transform): boolean {
  return Math.abs(m[0][1]) < EPS && Math.abs(m[1][0]) < EPS && m[0][0] > 0 && m[1][1] > 0;
}

function mappedRect(m: Transform, w: number, h: number, ctx: Ctx): IRRect {
  const [x, y] = apply(m, 0, 0, ctx);
  return { x, y, w: w * m[0][0], h: h * m[1][1] };
}

function label(node: BaseNode): string {
  return `${node.type} "${node.name}"`;
}

// ---------- geometry ----------

const TOKEN = /[MLQCZ]|-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi;

/** Parses Figma's normalized SVG path data (absolute M/L/Q/C/Z) into cubic subpaths. */
export function parsePath(d: string, map: (x: number, y: number) => Vec): IRSubpath[] {
  const tokens = d.match(TOKEN) ?? [];
  const subpaths: { closed: boolean; pts: { a: Vec; i: Vec; o: Vec }[] }[] = [];
  let cur: (typeof subpaths)[number] | null = null;
  let last: Vec = [0, 0];
  let k = 0;
  const num = () => parseFloat(tokens[k++]);

  while (k < tokens.length) {
    const cmd = tokens[k++].toUpperCase();
    if (cmd === 'M') {
      last = [num(), num()];
      cur = { closed: false, pts: [{ a: last, i: last, o: last }] };
      subpaths.push(cur);
    } else if (cmd === 'L' && cur) {
      last = [num(), num()];
      cur.pts.push({ a: last, i: last, o: last });
    } else if (cmd === 'C' && cur) {
      const c1: Vec = [num(), num()];
      const c2: Vec = [num(), num()];
      last = [num(), num()];
      cur.pts[cur.pts.length - 1].o = c1;
      cur.pts.push({ a: last, i: c2, o: last });
    } else if (cmd === 'Q' && cur) {
      const q: Vec = [num(), num()];
      const p: Vec = [num(), num()];
      const p0 = last;
      cur.pts[cur.pts.length - 1].o = [p0[0] + (2 / 3) * (q[0] - p0[0]), p0[1] + (2 / 3) * (q[1] - p0[1])];
      cur.pts.push({ a: p, i: [p[0] + (2 / 3) * (q[0] - p[0]), p[1] + (2 / 3) * (q[1] - p[1])], o: p });
      last = p;
    } else if (cmd === 'Z' && cur) {
      cur.closed = true;
      const first = cur.pts[0];
      const end = cur.pts[cur.pts.length - 1];
      if (cur.pts.length > 1 && Math.abs(end.a[0] - first.a[0]) < EPS && Math.abs(end.a[1] - first.a[1]) < EPS) {
        first.i = end.i;
        cur.pts.pop();
      }
      last = first.a;
    }
  }

  return subpaths.map((sp) => ({
    closed: sp.closed,
    points: sp.pts.map(({ a, i, o }) => {
      const A = map(a[0], a[1]);
      const I = map(i[0], i[1]);
      const O = map(o[0], o[1]);
      return [A[0], A[1], I[0], I[1], O[0], O[1]] as IRPoint;
    }),
  }));
}

function geometryFrom(paths: readonly (VectorPath | { data: string; windingRule: string })[], m: Transform, ctx: Ctx): IRGeometry[] {
  const map = (x: number, y: number) => apply(m, x, y, ctx);
  return paths.map((p) => ({ evenodd: p.windingRule === 'EVENODD', subpaths: parsePath(p.data, map) }));
}

// ---------- paints ----------

async function swatchName(paint: SolidPaint, styleId: string | typeof figma.mixed | undefined): Promise<string | undefined> {
  const varId = paint.boundVariables?.color?.id;
  if (varId) {
    const v = await figma.variables.getVariableByIdAsync(varId);
    if (v) return v.name;
  }
  if (typeof styleId === 'string' && styleId) {
    const s = await figma.getStyleByIdAsync(styleId);
    if (s) return s.name;
  }
  return undefined;
}

async function solid(paint: SolidPaint, styleId?: string | typeof figma.mixed): Promise<IRSolidPaint> {
  const { r, g, b } = paint.color;
  return { type: 'solid', color: { r, g, b }, opacity: paint.opacity ?? 1, swatch: await swatchName(paint, styleId) };
}

function sniffExt(bytes: Uint8Array): string {
  if (bytes.length < 2) return 'bin';
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return 'png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'jpg';
  if (bytes[0] === 0x47 && bytes[1] === 0x49) return 'gif';
  return 'bin';
}

async function imagePaint(paint: ImagePaint, node: SceneNode & LayoutMixin, ctx: Ctx): Promise<IRImagePaint | null> {
  if (!paint.imageHash) return null;
  const image = figma.getImageByHash(paint.imageHash);
  if (!image) return null;

  let asset = ctx.assets.get(paint.imageHash);
  if (!asset) {
    const bytes = await image.getBytesAsync();
    asset = { ref: `${paint.imageHash}.${sniffExt(bytes)}`, bytes };
    ctx.assets.set(paint.imageHash, asset);
  }
  const { width: iw, height: ih } = await image.getSizeAsync();
  const w = node.width;
  const h = node.height;

  let local: IRRect;
  let crop: Transform | undefined;
  if (paint.scaleMode === 'CROP' && paint.imageTransform) {
    crop = invert2x3(paint.imageTransform);
    local = { x: 0, y: 0, w, h };
  } else {
    if (paint.scaleMode === 'TILE') ctx.warnings.push(`${label(node)}: tiled image placed as FILL`);
    const s = paint.scaleMode === 'FIT' ? Math.min(w / iw, h / ih) : Math.max(w / iw, h / ih);
    local = { x: (w - iw * s) / 2, y: (h - ih * s) / 2, w: iw * s, h: ih * s };
  }
  if (paint.rotation) ctx.warnings.push(`${label(node)}: image rotation ${paint.rotation}° is not supported yet`);
  if (paint.filters && Object.values(paint.filters).some((v) => v)) ctx.warnings.push(`${label(node)}: image adjustments (exposure, contrast…) are not transferred`);

  const m = transformOf(node);
  const corner = (u: number, v: number): Vec => {
    if (crop) return apply(m, (crop[0][0]*u+crop[0][1]*v+crop[0][2])*w, (crop[1][0]*u+crop[1][1]*v+crop[1][2])*h, ctx);
    return apply(m, local.x+u*local.w, local.y+v*local.h, ctx);
  };
  const corners: [Vec, Vec, Vec] = [corner(0,0), corner(1,0), corner(0,1)];
  const [x,y] = corners[0];
  const placedW = Math.hypot(corners[1][0]-x,corners[1][1]-y);
  const placedH = Math.hypot(corners[2][0]-x,corners[2][1]-y);
  return { type: 'image', ref: asset.ref, opacity: paint.opacity ?? 1, rect: { x, y, w: placedW, h: placedH }, corners };
}

async function fillsOf(node: SceneNode, ctx: Ctx): Promise<IRPaint[]> {
  if (!('fills' in node) || node.fills === figma.mixed) return [];
  return paintsOf(node.fills, node, 'fillStyleId' in node ? node.fillStyleId : undefined, ctx);
}

async function paintsOf(paints: readonly Paint[], node: SceneNode, styleId: string | typeof figma.mixed | undefined, ctx: Ctx): Promise<IRPaint[]> {
  const out: IRPaint[] = [];
  for (const p of paints) {
    if (p.visible === false) continue;
    if (p.type === 'SOLID') out.push(await solid(p, paints.length === 1 ? styleId : undefined));
    else if (p.type === 'IMAGE') {
      const img = await imagePaint(p, node as SceneNode & LayoutMixin, ctx);
      if (img) out.push(img);
    } else if ('gradientStops' in p) {
      out.push(gradientPaint(p, node as SceneNode & LayoutMixin, ctx));
    } else {
      ctx.warnings.push(`${label(node)}: ${p.type} fill is not supported`);
    }
  }
  return out;
}

async function strokesOf(node: SceneNode, ctx: Ctx): Promise<IRStroke[]> {
  if (!('strokes' in node) || !node.strokes.length) return [];
  const g = node as SceneNode & GeometryMixin & MinimalStrokesMixin;
  let weight = g.strokeWeight;
  if (weight === figma.mixed) {
    const ind = node as SceneNode & IndividualStrokesMixin;
    weight = Math.max(ind.strokeTopWeight, ind.strokeRightWeight, ind.strokeBottomWeight, ind.strokeLeftWeight);
    ctx.warnings.push(`${label(node)}: per-side stroke weights merged into ${weight}pt`);
  }
  if (!weight) return [];
  const cap = g.strokeCap === figma.mixed ? 'NONE' : g.strokeCap;
  const join = g.strokeJoin === figma.mixed ? 'MITER' : g.strokeJoin;
  const styleId = 'strokeStyleId' in node ? node.strokeStyleId : undefined;
  const out: IRStroke[] = [];
  for (const p of node.strokes) {
    if (p.visible === false) continue;
    if (p.type !== 'SOLID') {
      ctx.warnings.push(`${label(node)}: ${p.type} stroke is not supported yet`);
      continue;
    }
    out.push({
      paint: await solid(p, node.strokes.length === 1 ? styleId : undefined),
      weight,
      align: g.strokeAlign,
      cap: cap === 'ROUND' || cap === 'SQUARE' ? cap : 'NONE',
      join,
      miterLimit: g.strokeMiterLimit,
      dashes: [...g.dashPattern],
    });
  }
  return out;
}

// ---------- nodes ----------

function base(node: SceneNode) {
  return {
    id: node.id,
    name: node.name,
    visible: node.visible,
    locked: node.locked,
    opacity: 'opacity' in node ? node.opacity : 1,
    blendMode: 'blendMode' in node ? node.blendMode : 'NORMAL',
  };
}

function radiiOf(node: SceneNode): [number, number, number, number] {
  if ('topLeftRadius' in node) {
    return [node.topLeftRadius, node.topRightRadius, node.bottomRightRadius, node.bottomLeftRadius];
  }
  return [0, 0, 0, 0];
}

function warnEffects(node: SceneNode, ctx: Ctx) {
  if ('effects' in node && node.effects.some((e) => e.visible)) {
    ctx.warnings.push(`${label(node)}: effects (shadow/blur) are not transferred yet`);
  }
}

const round3 = (v: number) => Math.round(v * 1000) / 1000;

/** Box around a subpath, handles included. */
function subpathBox(sp: IRSubpath) {
  let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
  for (const p of sp.points) {
    l = Math.min(l, p[0], p[2], p[4]);
    r = Math.max(r, p[0], p[2], p[4]);
    t = Math.min(t, p[1], p[3], p[5]);
    b = Math.max(b, p[1], p[3], p[5]);
  }
  return { l, t, r, b };
}

/** Exact box around curves (control points can lie outside the curve). */
export function inkBox(shapes: readonly IRGeometry[]): IRRect | undefined {
  const lo = [Infinity, Infinity], hi = [-Infinity, -Infinity];
  const add = (axis: number, v: number) => {
    lo[axis] = Math.min(lo[axis], v);
    hi[axis] = Math.max(hi[axis], v);
  };
  for (const { points, closed } of shapes.flatMap((g) => g.subpaths)) {
    points.forEach((p, i) => {
      const next = points[i + 1] ?? (closed ? points[0] : undefined);
      for (const axis of [0, 1]) {
        const p0 = p[axis];
        add(axis, p0);
        if (!next) continue;
        const p1 = p[4 + axis], p2 = next[2 + axis], p3 = next[axis];
        // Zeros of the cubic's derivative.
        const a = p3 - 3 * p2 + 3 * p1 - p0, b = 2 * (p2 - 2 * p1 + p0), c = p1 - p0;
        const d = Math.sqrt(b * b - 4 * a * c);
        for (const t of Math.abs(a) < 1e-9 ? [-c / b] : [(-b + d) / (2 * a), (-b - d) / (2 * a)]) {
          if (t > 0 && t < 1) add(axis, (1 - t) ** 3 * p0 + 3 * (1 - t) ** 2 * t * p1 + 3 * (1 - t) * t * t * p2 + t ** 3 * p3);
        }
      }
    });
  }
  return hi[0] >= lo[0] ? { x: lo[0], y: lo[1], w: hi[0] - lo[0], h: hi[1] - lo[1] } : undefined;
}

/**
 * Splits text outlines into separate shapes, usually one per letter. Only shapes whose boxes
 * do not touch are separated, so counters and overlapping contours always stay together.
 */
export function splitGlyphs(geometry: IRGeometry): IRGeometry[] {
  const boxes = geometry.subpaths.map(subpathBox);
  const parent = boxes.map((_, i) => i);
  const root = (i: number): number => {
    while (parent[i] !== i) i = parent[i] = parent[parent[i]];
    return i;
  };
  const order = boxes.map((_, i) => i).sort((i, j) => boxes[i].l - boxes[j].l);
  let open: number[] = [];
  for (const i of order) {
    const box = boxes[i];
    open = open.filter((j) => boxes[j].r >= box.l);
    for (const j of open) {
      if (boxes[j].t > box.b || boxes[j].b < box.t) continue;
      const a = root(i), c = root(j);
      parent[Math.max(a, c)] = Math.min(a, c);
    }
    open.push(i);
  }
  const shapes = new Map<number, IRSubpath[]>();
  geometry.subpaths.forEach((sp, i) => {
    const key = root(i);
    const list = shapes.get(key);
    if (list) list.push(sp);
    else shapes.set(key, [sp]);
  });
  return [...shapes.values()].map((subpaths) => ({ evenodd: geometry.evenodd, subpaths }));
}

type TextSegment = Pick<StyledTextSegment, 'characters' | 'start' | 'end' | 'fills' | 'fillStyleId' | 'textDecoration'>;

/**
 * Letter shapes exactly as Figma draws them. They do not depend on any installed font.
 * Figma returns one entry per distinct fill in order of first use, then one per decoration color.
 */
function textOutlines(node: TextNode | TextPathNode, segments: readonly TextSegment[], m: Transform, ctx: Ctx): { segment: number; decoration: boolean; geometry: IRGeometry }[] {
  const paths = 'fillGeometry' in node && node.fillGeometry ? node.fillGeometry.filter((p) => p.data) : [];
  if (!paths.length) return [];
  const owners = (wanted: (s: TextSegment) => boolean) => {
    const seen = new Map<string, number>();
    segments.forEach((s, i) => {
      if (!s.characters.trim() || !wanted(s)) return;
      const key = JSON.stringify(s.fills);
      if (!seen.has(key)) seen.set(key, i);
    });
    return [...seen.values()];
  };
  const painted = (s: TextSegment) => s.fills.some((p) => p.visible !== false);
  const decorated = (s: TextSegment) => s.textDecoration !== 'NONE';
  let letters = owners(() => true);
  let order = [...letters, ...owners(decorated)];
  if (order.length !== paths.length) {
    letters = owners(painted);
    order = [...letters, ...owners((s) => painted(s) && decorated(s))];
  }
  if (order.length !== paths.length) {
    if (order.length > 1) ctx.warnings.push(`${label(node)}: outlined text uses one color; check it in Illustrator`);
    order = paths.map(() => order[0] ?? 0);
  }
  const map = (x: number, y: number): Vec => {
    const p = apply(m, x, y, ctx);
    return [round3(p[0]), round3(p[1])];
  };
  return paths.map((p, i) => ({
    segment: order[i],
    decoration: i >= letters.length,
    geometry: { evenodd: p.windingRule === 'EVENODD', subpaths: parsePath(p.data, map) },
  }));
}

/**
 * Line height that Figma chose for "Auto", read from the letters: most of them stand on the baseline.
 * Undefined for a single line or when the result is not the whole number Figma always uses.
 */
export function autoLineHeight(letters: readonly IRGeometry[], fontSize: number): number | undefined {
  const counts = new Map<number, number>();
  for (const letter of letters) {
    const box = inkBox([letter]);
    if (!box) continue;
    const bottom = Math.round((box.y + box.h) * 50) / 50;
    counts.set(bottom, (counts.get(bottom) ?? 0) + 1);
  }
  const baselines: number[] = [];
  for (const [y] of [...counts].sort((a, b) => b[1] - a[1])) {
    if (baselines.every((b) => Math.abs(b - y) >= fontSize * 0.7)) baselines.push(y);
  }
  baselines.sort((a, b) => a - b);
  const steps = new Map<number, number>();
  baselines.slice(1).forEach((y, i) => {
    const step = y - baselines[i];
    if (Math.abs(step - Math.round(step)) <= 0.05) steps.set(Math.round(step), (steps.get(Math.round(step)) ?? 0) + 1);
  });
  const best = [...steps].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0];
  return best && best[0] <= fontSize * 2.5 ? best[0] : undefined;
}

/** Text drawn as shapes: a group named after the layer, one path per letter. */
async function outlinedText(node: TextNode | TextPathNode, segments: readonly TextSegment[], ctx: Ctx): Promise<IRNode | null> {
  const outlines = textOutlines(node, segments, transformOf(node), ctx);
  if (!outlines.length) return null;
  let strokes = await strokesOf(node, ctx);
  const plain = { id: node.id, visible: true, locked: false, opacity: 1, blendMode: 'NORMAL' };
  const children: IRPathNode[] = [];
  // An outside stroke is a halo behind the letters: draw it first at double width and keep the letters clean.
  if (strokes.length && strokes.every((s) => s.align === 'OUTSIDE')) {
    const halo = strokes.map((s) => ({ ...s, align: 'CENTER' as const, weight: s.weight * 2 }));
    for (const { geometry } of outlines) {
      children.push({ ...plain, name: `${node.name} · stroke`, type: 'path', geometry: [geometry], fills: [], strokes: halo });
    }
    strokes = [];
  }
  for (const { segment, geometry } of outlines) {
    const s = segments[segment];
    const fills = s ? await paintsOf(s.fills, node, s.fillStyleId, ctx) : [];
    if (!fills.length && !strokes.length) continue;
    // A gradient, an image or a stroke belongs to the whole text, not to each letter.
    const whole = strokes.length > 0 || fills.length !== 1 || fills[0].type !== 'solid';
    for (const shape of whole ? [geometry] : splitGlyphs(geometry)) {
      children.push({ ...plain, name: '', type: 'path', geometry: [shape], fills, strokes });
    }
  }
  if (!children.length) return null;
  if (children.length === 1) return { ...children[0], ...base(node) };
  return { ...base(node), type: 'group', fills: [], strokes: [], children };
}

/** 1. a. i. by level, as Figma numbers nested lists. */
function listNumber(value: number, level: number): string {
  if (level % 3 === 2) {
    let out = '', n = value;
    for (; n > 0; n = Math.floor((n - 1) / 26)) out = String.fromCharCode(97 + ((n - 1) % 26)) + out;
    return out;
  }
  if (level % 3 === 0) {
    const roman: [number, string][] = [[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']];
    let out = '', n = value;
    for (const [v, r] of roman) for (; n >= v; n -= v) out += r;
    return out;
  }
  return String(value);
}

/** Figma keeps list markers out of the characters; write them into the text so they are not lost. */
export function addListMarkers(node: Pick<TextNode, 'getStyledTextSegments'>, characters: string, runs: IRTextRun[]): { characters: string; runs: IRTextRun[]; lists?: { indent: number; marker: number }[] } {
  const items = node.getStyledTextSegments(['listOptions', 'indentation']).filter((s) => s.listOptions.type !== 'NONE');
  if (!items.length) return { characters, runs };
  const moved = runs.map((r) => ({ ...r }));
  const lists: { indent: number; marker: number }[] = [];
  const counters: number[] = [];
  let at = 0;
  const lines = characters.split('\n').map((line) => {
    const start = at;
    at += line.length + 1;
    const item = line ? items.find((s) => s.start <= start && s.end > start) : undefined;
    if (!item) {
      if (line) counters.length = 0;
      lists.push({ indent: 0, marker: 0 });
      return line;
    }
    const level = Math.max(1, item.indentation);
    counters.length = Math.min(counters.length, level);
    counters[level - 1] = (counters[level - 1] ?? 0) + 1;
    const marker = (item.listOptions.type === 'ORDERED' ? listNumber(counters[level - 1], level) + '.' : '\u2022') + '\t';
    const step = 1.5 * (runs.find((r) => r.start <= start && r.end > start)?.fontSize ?? 12);
    lists.push({ indent: level * step, marker: step });
    runs.forEach((r, i) => {
      if (r.start > start) moved[i].start += marker.length;
      if (r.end > start) moved[i].end += marker.length;
    });
    return marker + line;
  });
  return { characters: lines.join('\n'), runs: moved, lists };
}

async function serializeText(node: TextNode | TextPathNode, ctx: Ctx): Promise<IRNode> {
  const segments = node.getStyledTextSegments([
    'fontName',
    'fontSize',
    'fills',
    'fillStyleId',
    'letterSpacing',
    'lineHeight',
    'textCase',
    'textDecoration',
  ]);
  if (ctx.outlineText && node.characters.trim()) {
    const shapes = await outlinedText(node, segments, ctx);
    if (shapes) return shapes;
    ctx.warnings.push(`${label(node)}: Figma returned no outlines, sent as editable text`);
  }
  const runs: IRTextRun[] = [];
  for (const s of segments) {
    const visibleFills = s.fills.filter((p) => p.visible !== false);
    const top = visibleFills[visibleFills.length - 1];
    let fill: IRSolidPaint | null = null;
    if (top?.type === 'SOLID') fill = await solid(top, s.fills.length === 1 ? s.fillStyleId : undefined);
    else if (top) {
      // Live type cannot carry a gradient or a photo: use a solid under it, or the middle of the gradient.
      const under = visibleFills.filter((p): p is SolidPaint => p.type === 'SOLID').pop();
      if (under) fill = await solid(under);
      else if ('gradientStops' in top && top.gradientStops.length) {
        const { color } = top.gradientStops[Math.floor(top.gradientStops.length / 2)];
        fill = { type: 'solid', color: { r: color.r, g: color.g, b: color.b }, opacity: (top.opacity ?? 1) * color.a };
      }
      ctx.warnings.push(`${label(node)}: ${top.type} text fill became a solid color. Outline the text to keep it.`);
    }

    const letterSpacing = s.letterSpacing.unit === 'PERCENT' ? (s.letterSpacing.value / 100) * s.fontSize : s.letterSpacing.value;
    const lineHeight =
      s.lineHeight.unit === 'AUTO' ? null : s.lineHeight.unit === 'PERCENT' ? (s.lineHeight.value / 100) * s.fontSize : s.lineHeight.value;

    runs.push({
      start: s.start,
      end: s.end,
      fontFamily: s.fontName.family,
      fontStyle: s.fontName.style,
      fontSize: s.fontSize,
      fill,
      letterSpacing,
      lineHeight,
      textCase: s.textCase,
      decoration: s.textDecoration,
    });
  }

  const m = transformOf(node);
  const [x, y] = apply(m, 0, 0, ctx);
  let textPath: IRTextNode['textPath'];
  if (node.type === 'TEXT_PATH') {
    const curve = geometryFrom(node.vectorPaths, m, ctx).flatMap(g => g.subpaths).find(p => p.points.length >= 2);
    if (curve) textPath = { curve, start: node.textPathStartData.segment + node.textPathStartData.position };
    else ctx.warnings.push(`${label(node)}: missing text path, exported as straight text`);
  }
  const outlines = node.characters.trim() ? textOutlines(node, segments, m, ctx) : [];
  const letters = outlines.map((o) => splitGlyphs(o.geometry));
  const upright = Math.abs(m[0][1]) < 1e-6 && Math.abs(m[1][0]) < 1e-6 && m[1][1] > 0;
  if (upright && runs.length && runs.every((r) => r.lineHeight === null && r.fontSize === runs[0].fontSize)) {
    const lineHeight = autoLineHeight(outlines.flatMap((o, i) => (o.decoration ? [] : letters[i])), runs[0].fontSize);
    if (lineHeight) for (const r of runs) r.lineHeight = lineHeight;
  }
  const text: ReturnType<typeof addListMarkers> = node.type === 'TEXT' ? addListMarkers(node, node.characters, runs) : { characters: node.characters, runs };
  return {
    ...base(node),
    type: 'text',
    characters: text.characters,
    lists: text.lists,
    rect: { x, y, w: node.width, h: node.height },
    matrix: [m[0][0], m[1][0], m[0][1], m[1][1]],
    textPath,
    autoResize: node.type === 'TEXT' ? node.textAutoResize : 'WIDTH_AND_HEIGHT',
    alignH: node.textAlignHorizontal,
    alignV: node.textAlignVertical,
    paragraphSpacing: node.type === 'TEXT' && node.paragraphSpacing !== figma.mixed ? node.paragraphSpacing : 0,
    runs: text.runs,
    strokes: await strokesOf(node, ctx),
    ink: inkBox(outlines.filter((o) => !o.decoration).map((o) => o.geometry)),
    outlines: outlines.length ? outlines.map((o, i) => ({ run: o.segment, geometry: JSON.stringify(letters[i]) })) : undefined,
  };
}

function rectGeometry(m: Transform, w: number, h: number, ctx: Ctx): IRGeometry[] {
  const points = [apply(m, 0, 0, ctx), apply(m, w, 0, ctx), apply(m, w, h, ctx), apply(m, 0, h, ctx)].map(
    (p) => [p[0], p[1], p[0], p[1], p[0], p[1]] as IRPoint,
  );
  return [{ evenodd: false, subpaths: [{ closed: true, points }] }];
}

/** Geometry of a node, used both for drawing and for mask shapes. */
function shapeGeometry(node: SceneNode, ctx: Ctx): IRGeometry[] | null {
  const m = transformOf(node);
  if (node.type === 'GROUP') {
    const parts = node.children.flatMap((c) => shapeGeometry(c, ctx) ?? []);
    return parts.length ? parts : null;
  }
  if (node.type === 'FRAME' || node.type === 'COMPONENT' || node.type === 'INSTANCE') {
    return node.fills !== figma.mixed && node.fills.length ? rectGeometry(m, node.width, node.height, ctx) : null;
  }
  if (node.type === 'VECTOR') return geometryFrom(node.fillGeometry?.length && node.fills !== figma.mixed && node.fills.length ? node.fillGeometry : node.vectorPaths, m, ctx);
  if (node.type === 'LINE') {
    const a = apply(m, 0, 0, ctx);
    const b = apply(m, node.width, 0, ctx);
    return [{ evenodd: false, subpaths: [{ closed: false, points: [[...a, ...a, ...a], [...b, ...b, ...b]] as IRPoint[] }] }];
  }
  if ('fillGeometry' in node && node.fillGeometry.length) return geometryFrom(node.fillGeometry, m, ctx);
  if ('strokeGeometry' in node && node.strokeGeometry.length) return geometryFrom(node.strokeGeometry, m, ctx);
  return null;
}

/** Round straight segments in local coordinates so Illustrator can stroke the centerline. */
function routeGeometry(node: VectorNode, ctx: Ctx): IRGeometry[] {
  const radii = new Map<string, number>();
  const key = (x: number, y: number) => x.toFixed(4) + ',' + y.toFixed(4);
  for (const v of node.vectorNetwork?.vertices ?? []) {
    if (v.cornerRadius !== undefined) radii.set(key(v.x, v.y), v.cornerRadius);
  }
  const m = transformOf(node);
  return node.vectorPaths.map(path => ({
    evenodd: path.windingRule === 'EVENODD',
    subpaths: parsePath(path.data, (x, y) => [x, y]).map(sp => {
      const points: IRPoint[] = [];
      const n = sp.points.length;
      const cuts = sp.points.map((p, i) => {
        const prev = sp.points[(i + n - 1) % n], next = sp.points[(i + 1) % n];
        const radius = radii.get(key(p[0], p[1])) ?? (typeof node.cornerRadius === 'number' ? node.cornerRadius : 0);
        if (!radius || (!sp.closed && (i === 0 || i === n - 1)) ||
            prev[4] !== prev[0] || prev[5] !== prev[1] || next[2] !== next[0] || next[3] !== next[1] ||
            p[2] !== p[0] || p[3] !== p[1] || p[4] !== p[0] || p[5] !== p[1]) return null;
        const a = Math.hypot(prev[0]-p[0], prev[1]-p[1]), b = Math.hypot(next[0]-p[0], next[1]-p[1]);
        if (a < EPS || b < EPS) return null;
        const ux = (p[0]-prev[0])/a, uy = (p[1]-prev[1])/a, vx = (next[0]-p[0])/b, vy = (next[1]-p[1])/b;
        const turn = Math.acos(Math.max(-1, Math.min(1, ux*vx + uy*vy)));
        if (turn < EPS || Math.PI-turn < EPS) return null;
        const tan = Math.tan(turn/2);
        return { ux, uy, vx, vy, a, b, cut: Math.min(a,b,radius*tan), handleRatio: 4/3*Math.tan(turn/4)/tan };
      });
      sp.points.forEach((p, i) => {
        const c = cuts[i];
        if (!c) { points.push(p); return; }
        const before = cuts[(i+n-1)%n]?.cut ?? 0, after = cuts[(i+1)%n]?.cut ?? 0;
        const cut = c.cut * Math.min(1, c.a/(before+c.cut), c.b/(after+c.cut));
        const h = cut*c.handleRatio;
        const x = p[0]-c.ux*cut, y = p[1]-c.uy*cut, ex = p[0]+c.vx*cut, ey = p[1]+c.vy*cut;
        points.push([x,y,x,y,x+c.ux*h,y+c.uy*h], [ex,ey,ex-c.vx*h,ey-c.vy*h,ex,ey]);
      });
      return { closed: sp.closed, points: points.map(p => [
        ...apply(m,p[0],p[1],ctx), ...apply(m,p[2],p[3],ctx), ...apply(m,p[4],p[5],ctx),
      ] as IRPoint) };
    }),
  }));
}

async function serializeNode(node: SceneNode, ctx: Ctx): Promise<IRNode | null> {
  warnEffects(node, ctx);
  const m = transformOf(node);

  switch (node.type) {
    case 'SLICE':
      return null;

    case 'TEXT':
    case 'TEXT_PATH':
      return serializeText(node, ctx);

    case 'FRAME':
    case 'COMPONENT':
    case 'COMPONENT_SET':
    case 'INSTANCE':
    case 'SECTION':
    case 'GROUP': {
      const group: IRGroupNode = {
        ...base(node),
        type: 'group',
        fills: node.type === 'GROUP' ? [] : await fillsOf(node, ctx),
        strokes: node.type === 'GROUP' ? [] : await strokesOf(node, ctx),
        children: await serializeChildren(node.children, ctx),
      };
      if (node.type !== 'GROUP') {
        const clip = 'clipsContent' in node ? node.clipsContent : false;
        group.frame = isAxisAligned(m)
          ? { rect: mappedRect(m, node.width, node.height, ctx), radii: radiiOf(node), clip }
          : { radii: [0, 0, 0, 0], geometry: rectGeometry(m, node.width, node.height, ctx), clip };
        if ('strokeGeometry' in node && node.strokeGeometry.length && group.strokes.length) {
          let border: IRNode = {
            ...base(node), type: 'path', name: node.name + ' · stroke', opacity: 1,
            blendMode: 'NORMAL', locked: false, geometry: geometryFrom(node.strokeGeometry, m, ctx),
            fills: group.strokes.map(s => s.paint), strokes: [],
          };
          const stroke = group.strokes[0], rect = group.frame.rect;
          if (rect && group.strokes.length === 1) {
            const d = stroke.align === 'OUTSIDE' ? stroke.weight / 2 : stroke.align === 'INSIDE' ? -stroke.weight / 2 : 0;
            if (rect.w + 2*d > 0 && rect.h + 2*d > 0) {
              border = { ...base(node), type: 'rect', name: border.name, opacity: 1, locked: false, blendMode: 'NORMAL',
                rect: { x: rect.x-d, y: rect.y-d, w: rect.w+2*d, h: rect.h+2*d },
                radii: group.frame.radii.map(r => r ? Math.max(0, r+d) : 0) as [number,number,number,number],
                fills: [], strokes: [{ ...stroke, align: 'CENTER' }] };
            }
          }
          return { ...base(node), type: 'group', fills: [], strokes: [], children: [
            { ...group, strokes: [], opacity: 1, blendMode: 'NORMAL', locked: false }, border,
          ] };
        }
      }
      return group;
    }

    case 'RECTANGLE':
      if (isAxisAligned(m) && !(node.strokes.some(p => p.visible !== false && 'gradientStops' in p) && node.strokeGeometry?.length)) {
        return {
          ...base(node),
          type: 'rect',
          rect: mappedRect(m, node.width, node.height, ctx),
          radii: radiiOf(node),
          fills: await fillsOf(node, ctx),
          strokes: await strokesOf(node, ctx),
        };
      }
    // falls through for rotated rectangles
    case 'VECTOR':
    case 'LINE':
    case 'ELLIPSE':
    case 'POLYGON':
    case 'STAR':
    case 'BOOLEAN_OPERATION': {
      const visibleStrokes = node.strokes.filter(p => p.visible !== false);
      if (node.type === 'ELLIPSE' && !node.arcData.innerRadius &&
          Math.abs(node.arcData.endingAngle - node.arcData.startingAngle) >= 2*Math.PI - EPS &&
          visibleStrokes.length === 1 && visibleStrokes[0].type === 'SOLID' &&
          node.fills !== figma.mixed && node.fills.every(p => p.type === 'SOLID' && (p.opacity ?? 1) === 1) &&
          Math.abs(node.width-node.height) < EPS && node.fillGeometry.length) {
        const strokes = await strokesOf(node, ctx);
        const stroke = strokes[0];
        if (stroke && node.width > stroke.weight) {
          const d = stroke.align === 'OUTSIDE' ? stroke.weight/2 : stroke.align === 'INSIDE' ? -stroke.weight/2 : 0;
          const scale = 1 + 2*d/node.width;
          const circle: Transform = [
            [m[0][0]*scale, m[0][1]*scale, m[0][2]-d*(m[0][0]+m[0][1])],
            [m[1][0]*scale, m[1][1]*scale, m[1][2]-d*(m[1][0]+m[1][1])],
          ];
          return { ...base(node), type: 'path', geometry: geometryFrom(node.fillGeometry, circle, ctx),
            fills: await fillsOf(node, ctx), strokes: [{ ...stroke, align: 'CENTER' }] };
        }
      }
      if (node.type === 'VECTOR' && visibleStrokes.length === 1 && visibleStrokes[0].type === 'SOLID' &&
          node.fills !== figma.mixed && !node.fills.some(p => p.visible !== false)) {
        return { ...base(node), type: 'path', geometry: routeGeometry(node, ctx), fills: [], strokes: await strokesOf(node, ctx) };
      }
      if (visibleStrokes.some(p => 'gradientStops' in p) && node.strokeGeometry?.length &&
          visibleStrokes.every(p => p.type === 'SOLID' || 'gradientStops' in p)) {
        const paints: IRPaint[] = [];
        for (const p of visibleStrokes) {
          if (p.type === 'SOLID') paints.push(await solid(p, visibleStrokes.length === 1 ? node.strokeStyleId : undefined));
          else if ('gradientStops' in p) paints.push(gradientPaint(p, node, ctx));
        }
        const stroke: IRNode = { ...base(node), type: 'path', geometry: geometryFrom(node.strokeGeometry, m, ctx),
          fills: paints, strokes: [] };
        const fills = await fillsOf(node, ctx);
        if (!fills.length || !node.fillGeometry.length) return stroke;
        const child = { opacity: 1, locked: false, blendMode: 'NORMAL' };
        return { ...base(node), type: 'group', fills: [], strokes: [], children: [
          { ...base(node), ...child, type: 'path', geometry: geometryFrom(node.fillGeometry, m, ctx), fills, strokes: [] },
          { ...stroke, ...child },
        ] };
      }
      const geometry = shapeGeometry(node, ctx);
      if (!geometry) {
        ctx.warnings.push(`${label(node)}: no geometry, skipped`);
        return null;
      }
      return {
        ...base(node),
        type: 'path',
        geometry,
        fills: await fillsOf(node, ctx),
        strokes: await strokesOf(node, ctx),
      };
    }

    default:
      ctx.warnings.push(`${label(node)}: node type not supported, skipped`);
      return null;
  }
}

function invert2x3(t: Transform): Transform {
  const [a, b, tx] = t[0];
  const [c, d, ty] = t[1];
  const det = a * d - b * c;
  if (Math.abs(det) < 1e-12) return t;
  return [
    [d / det, -b / det, (b * ty - d * tx) / det],
    [-c / det, a / det, (c * tx - a * ty) / det],
  ];
}

function gradientPaint(p: GradientPaint, node: SceneNode & LayoutMixin, ctx: Ctx): IRGradientPaint | IRSolidPaint {
  const mid = p.gradientStops[Math.floor(p.gradientStops.length / 2)];
  const solid = (): IRSolidPaint => ({
    type: 'solid',
    color: mid ? { r: mid.color.r, g: mid.color.g, b: mid.color.b } : { r: 0, g: 0, b: 0 },
    opacity: (p.opacity ?? 1) * (mid?.color.a ?? 1),
  });
  if (!p.gradientStops.length) return solid();
  if (p.type === 'GRADIENT_ANGULAR' || p.type === 'GRADIENT_DIAMOND') {
    ctx.warnings.push(`${label(node)}: ${p.type} approximated as solid color`);
    return solid();
  }
  const inv = invert2x3(p.gradientTransform);
  const local = (u: number, v: number): Vec => [
    (inv[0][0] * u + inv[0][1] * v + inv[0][2]) * node.width,
    (inv[1][0] * u + inv[1][1] * v + inv[1][2]) * node.height,
  ];
  const radial = p.type === 'GRADIENT_RADIAL';
  const start = radial ? local(0.5, 0.5) : local(0, 0.5);
  const end = local(1, 0.5);
  const m = transformOf(node);
  return {
    type: radial ? 'radial' : 'linear',
    opacity: p.opacity ?? 1,
    from: apply(m, start[0], start[1], ctx),
    to: apply(m, end[0], end[1], ctx),
    side: radial ? apply(m, ...local(0.5, 1), ctx) : undefined,
    stops: p.gradientStops.map((s) => ({
      position: s.position,
      color: { r: s.color.r, g: s.color.g, b: s.color.b },
      opacity: s.color.a ?? 1,
    })),
  };
}

async function loadFontsFor(nodes: readonly SceneNode[]) {
  const seen = new Map<string, FontName>();
  const walk = (n: SceneNode) => {
    if ((n.type === 'TEXT' || n.type === 'TEXT_PATH') && n.characters.length) {
      try {
        for (const font of n.getRangeAllFontNames(0, n.characters.length)) {
          seen.set(`${font.family}__${font.style}`, font);
        }
      } catch {
        /* unused or unloaded text */
      }
    }
    if ('children' in n) for (const child of n.children) walk(child);
  };
  for (const node of nodes) walk(node);
  await Promise.all([...seen.values()].map((font) => figma.loadFontAsync(font).catch(() => {})));
}

/** Gradient alpha of an ALPHA mask, in artboard space. VECTOR / opaque masks return null. */
function opacityMaskOf(node: SceneNode, ctx: Ctx): IROpacityMask | null {
  if (!('maskType' in node) || node.maskType !== 'ALPHA') return null;
  if (!('fills' in node) || node.fills === figma.mixed) return null;
  const fills = node.fills.filter((p) => p.visible !== false);
  if (fills.length !== 1 || !('gradientStops' in fills[0])) return null;
  const g = fills[0];
  const stops = g.gradientStops.map((s) => ({ position: s.position, opacity: (s.color.a ?? 1) * (g.opacity ?? 1) }));
  if (stops.every((s) => s.opacity > 0.99)) return null;
  const inv = invert2x3(g.gradientTransform);
  const local = (u: number, v: number): Vec => [
    (inv[0][0] * u + inv[0][1] * v + inv[0][2]) * node.width,
    (inv[1][0] * u + inv[1][1] * v + inv[1][2]) * node.height,
  ];
  const s = local(0, 0.5);
  const e = local(1, 0.5);
  const m = transformOf(node);
  if (!ctx.reveal) ctx.warnings.push(`${label(node)}: fade has no solid color behind it — overlay may be missing`);
  return { from: apply(m, s[0], s[1], ctx), to: apply(m, e[0], e[1], ctx), stops, reveal: ctx.reveal };
}

function solidFillOf(node: IRNode): IRSolidPaint | null {
  if (node.type !== 'rect' && node.type !== 'path') return null;
  if (node.strokes.length || node.fills.length !== 1 || node.fills[0].type !== 'solid') return null;
  return node.fills[0];
}

/** Serializes children, wrapping a mask layer and everything above it into a clipped group. */
async function serializeChildren(children: readonly SceneNode[], ctx: Ctx): Promise<IRNode[]> {
  const out: IRNode[] = [];
  for (let i = 0; i < children.length; i++) {
    const child = children[i];
    if (!child.visible) continue;
    if ('isMask' in child && child.isMask) {
      const clip = shapeGeometry(child, ctx);
      const fade = opacityMaskOf(child, ctx);
      if (!clip && !fade) {
        ctx.warnings.push(`${label(child)}: mask without geometry ignored`);
        continue;
      }
      // A sibling mask starts a new mask scope, rather than nesting inside this one.
      let end = i + 1;
      while (end < children.length && !(children[end].visible && 'isMask' in children[end] && (children[end] as SceneNode & { isMask: boolean }).isMask)) end++;
      const rest = await serializeChildren(children.slice(i + 1, end), ctx);
      if (!rest.length) { i = end - 1; continue; }
      // A solid swatch clipped to many dots (QR codes) is just those dots in that color.
      // Illustrator keeps only the first subpath of a compound clipping mask, so the dots would become one rectangle.
      if (!fade && clip && rest.length === 1) {
        const paint = solidFillOf(rest[0]);
        if (paint) {
          out.push({ ...base(child), name: child.name, type: 'path', geometry: clip, fills: [paint], strokes: [] });
          i = end - 1;
          continue;
        }
      }
      out.push({
        ...base(child),
        name: `${child.name} (mask)`,
        type: 'group',
        fills: [],
        strokes: [],
        children: rest,
        clipGeometry: clip ?? undefined,
        opacityMask: fade ?? undefined,
      });
      i = end - 1;
      continue;
    }
    const ir = await serializeNode(child, ctx);
    if (ir) out.push(ir);
  }
  return out;
}

const TRIMBOX = /^trim\s*box$/i;

export type ExportFrame = FrameNode | ComponentNode | InstanceNode;

export async function serializeSelection(frames: readonly ExportFrame[], options: BuildOptions, onFrame?: (completed: number) => void): Promise<{ doc: IRDocument; assets: Asset[] }> {
  await loadFontsFor(frames);
  const ctx: Ctx = { ox: 0, oy: 0, warnings: [], assets: new Map(), ppi: options.ppi ?? 300,
    outlineText: !!options.outlineText };

  const artboards: IRArtboard[] = [];
  let offset = 0;
  for (const frame of frames) {
    // Illustrator artboards cannot rotate. Use the box you see on the canvas,
    // so a 90° frame stays landscape instead of collapsing to 0×0 or turning sideways.
    const seen = boundsOf(frame.absoluteTransform, frame.width, frame.height);
    ctx.ox = seen.x - offset;
    ctx.oy = seen.y;
    const rect = { x: offset, y: 0, w: seen.w, h: seen.h };

    let trim = rect;
    let children: readonly SceneNode[] = frame.children;
    const slice = frame.children.find((c) => c.type === 'SLICE' && TRIMBOX.test(c.name));
    if (options.trimboxFromSlice && slice) {
      const box = boundsOf(slice.absoluteTransform, slice.width, slice.height);
      trim = { x: box.x - ctx.ox, y: box.y - ctx.oy, w: box.w, h: box.h };
      children = frame.children.filter((c) => c !== slice);
    }

    const fills = await fillsOf(frame, ctx);
    ctx.reveal = fills.find((p): p is IRSolidPaint => p.type === 'solid');
    artboards.push({
      id: frame.id,
      name: frame.name,
      rect,
      trim,
      clip: frame.clipsContent,
      fills,
      children: await serializeChildren(children, ctx),
    });
    ctx.reveal = undefined;
    offset += seen.w + 60;
    onFrame?.(artboards.length);
  }

  return {
    doc: {
      irVersion: IR_VERSION,
      source: { fileName: figma.root.name, pageName: figma.currentPage.name },
      options,
      artboards,
      warnings: ctx.warnings,
    },
    assets: [...ctx.assets.values()],
  };
}
