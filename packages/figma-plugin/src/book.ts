/** Page numbers, table of contents and client versions of a multi-page document. */
import { keptEntries, readingOrder, type BookEntry, type BookNotice, type BookProblem, type BookState, type BookVersion } from './book-plan';

// Shared data is copied with a layer, so the links survive duplicated pages and files.
const NS = 'manifest';
type Mark =
  | { kind: 'page'; pad: number; offset: number }
  | { kind: 'toc'; pad: number; target: string; level: number };
type Holder = PageNode | SectionNode;
type Row = { box: FrameNode; number: TextNode; title: string; value: number };

const DIGITS = /^\d{1,4}$/;
const valueOf = (t: TextNode) => (DIGITS.test(t.characters.trim()) ? Number(t.characters.trim()) : null);
const textsIn = (n: ChildrenMixin) => n.findAllWithCriteria({ types: ['TEXT'] });
const keyOf = (n: BaseNode) => n.getSharedPluginData(NS, 'key');
const clean = (s: string) => s.replace(/\s+/g, ' ').trim();
const pause = () => new Promise<void>((done) => setTimeout(done, 0));

function markOf(n: BaseNode): Mark | null {
  const raw = n.getSharedPluginData(NS, 'mark');
  return raw ? (JSON.parse(raw) as Mark) : null;
}

const marked = (n: ChildrenMixin) =>
  n.findAllWithCriteria({ types: ['TEXT'], sharedPluginData: { namespace: NS, keys: ['mark'] } }).filter((t) => markOf(t));

/** Places that can hold a document: the one with the selection first. */
function holders(): Holder[] {
  const page = figma.currentPage;
  const all: Holder[] = [page, ...page.children.filter((c): c is SectionNode => c.type === 'SECTION')];
  const chosen = page.selection[0];
  const has = (h: Holder) => h.children.some((c) => c.id === chosen?.id);
  return chosen ? [...all.filter(has), ...all.filter((h) => !has(h))] : all;
}

/** Frames as large as the table of contents, in reading order. */
function pagesOf(holder: Holder, like?: FrameNode): FrameNode[] {
  const frames = holder.children.filter((c): c is FrameNode => c.type === 'FRAME' && c.visible)
    .filter((f) => !like || (Math.abs(f.width - like.width) <= 1 && Math.abs(f.height - like.height) <= 1));
  return readingOrder(frames, (f) => f);
}

/** A row is a layer that directly holds one number and a title. */
function rowsOf(page: FrameNode, texts: TextNode[]): Row[] {
  const boxes = new Map<BaseNode, TextNode[]>();
  for (const t of texts) if (t.parent && t.parent !== page) boxes.set(t.parent, [...(boxes.get(t.parent) ?? []), t]);
  const rows: Row[] = [];
  for (const [box, inside] of boxes) {
    const numbers = inside.filter((t) => valueOf(t) !== null);
    const title = clean(inside.filter((t) => valueOf(t) === null).map((t) => t.characters).join(' '));
    if (numbers.length === 1 && title) rows.push({ box: box as FrameNode, number: numbers[0], title, value: valueOf(numbers[0])! });
  }
  return rows;
}

const topIn = (page: FrameNode, t: TextNode) => t.absoluteTransform[1][2] - page.absoluteTransform[1][2];

/** Learns which row leads to which page from the numbers that are correct now. */
export function linkBook(): BookNotice {
  for (const holder of holders()) {
    const everything = pagesOf(holder);
    const texts = new Map(everything.map((p) => [p, textsIn(p)]));
    const rows = new Map(everything.map((p) => [p, rowsOf(p, texts.get(p)!)]));
    const main = [...everything].sort((a, b) => rows.get(b)!.length - rows.get(a)!.length)[0];
    if (!main || rows.get(main)!.length < 3) continue;

    const pages = pagesOf(holder, main);
    // A long table of contents continues on the pages next to it.
    const contents = [main];
    for (const step of [-1, 1]) {
      for (let i = pages.indexOf(main) + step; pages[i] && rows.get(pages[i])!.length >= 3; i += step) contents.push(pages[i]);
    }
    const inRow = new Set(contents.flatMap((p) => rows.get(p)!.map((r) => r.number)));
    const numbers = pages.map((p) => texts.get(p)!.filter((t) => valueOf(t) !== null && !inRow.has(t)).map((t) => ({ t, y: topIn(p, t), v: valueOf(t)! })));

    // The page number is the text that matches the position of its page at the same height on most pages.
    let best = { count: 0, offset: 0, y: 0 };
    for (const offset of [0, ...Array.from({ length: 10 }, (_, i) => [-i - 1, i + 1]).flat()]) {
      const heights = new Map<number, number>();
      numbers.forEach((list, i) => new Set(list.filter((n) => n.v === i + 1 + offset).map((n) => Math.round(n.y / 4))).forEach((y) => heights.set(y, (heights.get(y) ?? 0) + 1)));
      for (const [y, count] of heights) if (count > best.count) best = { count, offset, y: y * 4 };
    }
    const spots = new Map<number, number>();
    numbers.forEach((list) => new Set(list.map((n) => Math.round(n.y / 4))).forEach((y) => spots.set(y, (spots.get(y) ?? 0) + 1)));
    const usual = Math.max(0, ...spots.values());
    if (best.count < 3 && usual >= Math.max(3, pages.length / 2)) return { code: 'stale' };
    const offset = best.count < 3 ? 0 : best.offset;
    const printed = numbers.map((list, i) => {
      if (best.count < 3) return undefined;
      const here = list.filter((n) => Math.abs(n.y - best.y) <= 6);
      return here.find((n) => n.v === i + 1 + offset) ?? here[0];
    });
    const wrong = printed.filter((n, i) => n && n.v !== i + 1 + offset).length;
    if (wrong > printed.filter(Boolean).length * 0.2) return { code: 'stale' };

    const all = contents.flatMap((p) => rows.get(p)!).sort((a, b) => a.value - b.value);
    const good = all.filter((r) => pages[r.value - 1 - offset]);
    if (good.length < 3) return { code: 'stale' };

    for (const p of pages) {
      for (const t of marked(p)) t.setSharedPluginData(NS, 'mark', '');
      p.setSharedPluginData(NS, 'key', p.id);
    }
    const write = (t: TextNode, mark: Mark) => t.setSharedPluginData(NS, 'mark', JSON.stringify(mark));
    const padOf = (list: TextNode[]) => Math.max(1, ...list.map((t) => t.characters.trim()).filter((s) => s.startsWith('0')).map((s) => s.length));
    const found = printed.flatMap((n) => (n ? [n.t] : []));
    for (const t of found) write(t, { kind: 'page', pad: padOf(found), offset });
    // A heading comes before the first row of the level below it, so text sizes appear from the top level down.
    const sizes: number[] = [];
    const pad = padOf(good.map((r) => r.number));
    for (const r of good) {
      const title = r.box.children.find((c): c is TextNode => c.type === 'TEXT' && c !== r.number)!;
      const size = typeof title.fontSize === 'number' ? Math.round(title.fontSize * 10) : 0;
      if (!sizes.includes(size)) sizes.push(size);
      write(r.number, { kind: 'toc', pad, target: pages[r.value - 1 - offset].id, level: sizes.indexOf(size) });
    }
    return { code: 'linked', rows: good.length, pages: pages.length };
  }
  return { code: 'no-toc' };
}

interface Book {
  holder: Holder;
  pages: FrameNode[];
  /** Page number text of each page, when it has one. */
  numbers: (TextNode | undefined)[];
  toc: { text: TextNode; mark: Extract<Mark, { kind: 'toc' }>; page: FrameNode; index: number }[];
  offset: number;
}

function openBook(): Book | null {
  for (const holder of holders()) {
    const marks = marked(holder);
    const toc = marks.flatMap((text) => {
      const mark = markOf(text)!;
      let page: BaseNode | null = text;
      while (page && page.parent !== holder) page = page.parent;
      return mark.kind === 'toc' && page?.type === 'FRAME' ? [{ text, mark, page }] : [];
    });
    if (!toc.length) continue;
    const pages = pagesOf(holder, toc[0].page);
    const positions = new Map<string, number>();
    pages.forEach((p, i) => { if (keyOf(p) && !positions.has(keyOf(p))) positions.set(keyOf(p), i); });
    const numbers = pages.map((p) => marked(p).find((t) => markOf(t)!.kind === 'page'));
    const first = numbers.map((t) => t && markOf(t)).find((m) => m?.kind === 'page');
    return { holder, pages, numbers, offset: first?.kind === 'page' ? first.offset : 0,
      toc: toc.map((r) => ({ ...r, index: positions.get(r.mark.target) ?? -1 })) };
  }
  return null;
}

const titleOf = (number: TextNode) =>
  clean((number.parent as FrameNode).children.filter((c): c is TextNode => c.type === 'TEXT' && c !== number).map((c) => c.characters).join(' '));

function savedVersions(): BookVersion[] {
  const raw = figma.currentPage.getSharedPluginData(NS, 'versions');
  return raw ? (JSON.parse(raw) as BookVersion[]) : [];
}

function describe(book: Book): BookState {
  const rows = book.toc.filter((r) => r.index >= 0).sort((a, b) => a.index - b.index || a.mark.level - b.mark.level);
  const last = rows.length ? rows[rows.length - 1].index : 0;
  let back = 0;
  if (book.numbers.some(Boolean)) while (book.pages.length - 1 - back > last && !book.numbers[book.pages.length - 1 - back]) back++;
  const end = book.pages.length - back;
  const entries: BookEntry[] = rows.map((r, i) => ({
    key: r.mark.target, title: titleOf(r.text), level: r.mark.level, pages: (rows[i + 1]?.index ?? end) - r.index,
  }));
  return { entries, front: rows[0]?.index ?? book.pages.length, back, offset: book.offset, versions: savedVersions() };
}

export function readBook(): BookState | null {
  const book = openBook();
  return book && describe(book);
}

const isFlow = (n: BaseNode) => 'layoutMode' in n && n.layoutMode !== 'NONE';

/** The line that separates a row from the next one, or from the previous one for the last row. */
function dividerOf(row: SceneNode): SceneNode | undefined {
  const parent = row.parent as FrameNode;
  if (!isFlow(parent)) return undefined;
  const at = parent.children.indexOf(row);
  return [parent.children[at + 1], parent.children[at - 1]]
    .find((n) => n && n.type !== 'TEXT' && Math.min(n.width, n.height) <= 3 && !('children' in n && textsIn(n).length));
}

/** Removes rows and closes the space they leave, also between freely placed blocks. */
export function dropRows(page: FrameNode, keep: Row['box'][], drop: Row['box'][]) {
  if (!drop.length) return;
  type Item = { node: FrameNode; x: number; y: number; right: number; bottom: number };
  const free = new Map<FrameNode, Map<SceneNode, Item>>();
  for (const row of [...keep, ...drop]) {
    for (let n = row; n !== page; n = n.parent as FrameNode) {
      const parent = n.parent as FrameNode;
      if (isFlow(parent)) continue;
      const items = free.get(parent) ?? new Map<SceneNode, Item>();
      items.set(n, { node: n, x: n.x, y: n.y, right: n.x + n.width, bottom: n.y + n.height });
      free.set(parent, items);
    }
  }
  for (const row of drop) {
    let gone = row;
    while (gone.parent !== page && !textsIn(gone.parent as FrameNode).some((t) => t.parent !== row)) gone = gone.parent as FrameNode;
    // Layers inside a component instance cannot be deleted.
    for (const node of [dividerOf(gone), gone]) {
      if (node) try { node.remove(); } catch { node.visible = false; }
    }
  }
  // Inner blocks first: their height decides where the blocks below them go.
  const depth = (n: BaseNode): number => (n === page ? 0 : 1 + depth(n.parent!));
  const alive = (n: SceneNode) => !n.removed && n.visible;
  for (const [parent, map] of [...free].filter(([p]) => !p.removed).sort((a, b) => depth(b[0]) - depth(a[0]))) {
    const columns: Item[][] = [];
    for (const item of [...map.values()].sort((a, b) => a.x - b.x)) {
      const column = columns.find((c) => c.some((o) => Math.min(o.right, item.right) - Math.max(o.x, item.x) > Math.min(o.right - o.x, item.right - item.x) / 2));
      if (column) column.push(item); else columns.push([item]);
    }
    const lefts = columns.map((c) => Math.min(...c.map((i) => i.x)));
    let slot = 0;
    for (const [c, column] of columns.entries()) {
      column.sort((a, b) => a.y - b.y);
      if (!column.some((i) => alive(i.node))) continue;
      const shift = lefts[parent === page ? slot++ : c] - lefts[c];
      let y = column[0].y;
      column.forEach((item, i) => {
        if (!alive(item.node)) return;
        item.node.x = item.x + shift;
        item.node.y = y;
        y += item.node.height + (column[i + 1] ? column[i + 1].y - item.bottom : 0);
      });
    }
  }
}

/** Writes the page numbers and table of contents of the current order. */
async function writeNumbers(book: Book): Promise<{ changed: number; problems: BookProblem[] }> {
  let changed = 0;
  const locked: string[] = [];
  const set = async (t: TextNode, n: number, pad: number) => {
    const text = String(n).padStart(pad, '0');
    if (t.characters === text) return;
    if (t.hasMissingFont) { locked.push(text); return; }
    for (const font of t.getRangeAllFontNames(0, t.characters.length)) await figma.loadFontAsync(font);
    t.characters = text;
    changed++;
  };
  for (const [i, t] of book.numbers.entries()) {
    const mark = t && markOf(t);
    if (t && mark) await set(t, i + 1 + book.offset, mark.pad);
  }
  for (const r of book.toc) if (r.index >= 0) await set(r.text, r.index + 1 + book.offset, r.mark.pad);

  const problems: BookProblem[] = [];
  if (locked.length) problems.push({ code: 'font', count: locked.length, detail: locked.slice(0, 5).join(', ') });
  return { changed, problems };
}

export async function updateBook(): Promise<BookNotice> {
  const found = openBook();
  if (!found) return { code: 'no-toc' };
  // A duplicated page keeps the key of its original; the row stays with the first of the two.
  const seen = new Set<string>();
  const added: number[] = [];
  found.pages.forEach((p, i) => {
    if (!keyOf(p) || seen.has(keyOf(p))) { p.setSharedPluginData(NS, 'key', p.id); added.push(i + 1 + found.offset); }
    seen.add(keyOf(p));
  });
  // A page drawn by hand gets its number from the text at the usual place.
  const sample = found.numbers.findIndex(Boolean);
  if (sample >= 0) {
    const like = found.numbers[sample]!;
    found.pages.forEach((p, i) => {
      if (found.numbers[i] || !added.includes(i + 1 + found.offset)) return;
      const t = textsIn(p).find((x) => valueOf(x) !== null && Math.abs(topIn(p, x) - topIn(found.pages[sample], like)) <= 6);
      t?.setSharedPluginData(NS, 'mark', JSON.stringify(markOf(like)));
    });
  }
  const lost = found.toc.filter((r) => r.index < 0);
  const boxes = (page: FrameNode, rows: Book['toc']) => rows.filter((r) => r.page === page).map((r) => r.text.parent as FrameNode);
  const kept = found.toc.filter((r) => r.index >= 0);
  for (const page of new Set(lost.map((r) => r.page))) dropRows(page, boxes(page, kept), boxes(page, lost));

  const book = kept.length ? openBook()! : { ...found, toc: [] };
  const { changed, problems } = await writeNumbers(book);
  if (added.length) problems.push({ code: 'no-row', count: added.length, detail: added.slice(0, 8).join(', ') });
  const outOfOrder = [...new Set(book.toc.map((r) => r.text.parent!.parent!))].filter((list) => {
    const order = list.children.flatMap((c) => book.toc.filter((r) => r.text.parent === c).map((r) => r.index));
    return isFlow(list) && order.some((n, i) => i > 0 && n < order[i - 1]);
  });
  if (outOfOrder.length) problems.push({ code: 'order', count: outOfOrder.length, detail: '' });
  figma.commitUndo();
  return { code: 'updated', changed, removed: lost.length, problems };
}

/** Copies the chosen pages to a new Figma page. The original is only read. */
export async function createVersion(name: string, off: string[], onProgress: (done: number, total: number) => void): Promise<BookNotice> {
  const source = figma.currentPage;
  const book = openBook();
  if (!book) return { code: 'no-toc' };
  const state = describe(book);
  const excluded = new Set(off);
  const kept = keptEntries(state.entries, excluded);
  if (!kept.some(Boolean)) return { code: 'empty' };

  const chosen = book.pages.slice(0, state.front);
  let at = state.front;
  state.entries.forEach((e, i) => {
    if (kept[i]) chosen.push(...book.pages.slice(at, at + e.pages));
    at += e.pages;
  });
  chosen.push(...book.pages.slice(at));
  const targets = new Set(state.entries.filter((_, i) => kept[i]).map((e) => e.key));

  const [a, b] = book.pages;
  const gap = b && b.x > a.x + a.width ? b.x - a.x - a.width : 100;
  const columns = Math.max(1, book.pages.filter((p) => Math.abs(p.y - a.y) < a.height / 2).length);
  const target = figma.createPage();
  try {
    target.name = name;
    await figma.setCurrentPageAsync(target);
    const copies: FrameNode[] = [];
    for (const page of chosen) {
      const copy = page.clone();
      target.appendChild(copy);
      copy.x = (copies.length % columns) * (a.width + gap);
      copy.y = Math.floor(copies.length / columns) * (a.height + gap);
      copies.push(copy);
      onProgress(copies.length, chosen.length);
      await pause();
    }
    for (const page of copies) {
      const rows = marked(page).flatMap((t) => { const m = markOf(t)!; return m.kind === 'toc' ? [{ box: t.parent as FrameNode, stay: targets.has(m.target) }] : []; });
      dropRows(page, rows.filter((r) => r.stay).map((r) => r.box), rows.filter((r) => !r.stay).map((r) => r.box));
    }
    const { problems } = await writeNumbers(openBook()!);
    const on = state.entries.filter((e, i) => kept[i]).map((e) => e.key);
    const versions = JSON.parse(source.getSharedPluginData(NS, 'versions') || '[]') as BookVersion[];
    source.setSharedPluginData(NS, 'versions', JSON.stringify([{ name, on }, ...versions.filter((v) => v.name !== name)].slice(0, 50)));
    target.selection = copies;
    figma.viewport.scrollAndZoomIntoView(copies);
    figma.commitUndo();
    return { code: 'created', name, pages: copies.length, problems };
  } catch (e) {
    await figma.setCurrentPageAsync(source);
    target.remove();
    throw e;
  }
}
