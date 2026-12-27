import assert from 'node:assert/strict';
import { test, beforeEach } from 'node:test';
import { build } from 'esbuild';
const load = async (file) => {
  const out = await build({ entryPoints: [`packages/figma-plugin/src/${file}`], bundle: true, write: false, platform: 'node', format: 'esm' });
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].text).toString('base64'));
};
const { linkBook, readBook, createVersion, updateBook } = await load('book.ts');
const { planBook, readingOrder } = await load('book-plan.ts');

let ids = 0;
class Node {
  constructor(type, props = {}, children = []) {
    Object.assign(this, { id: `n${++ids}`, type, name: type, x: 0, y: 0, width: 100, h: 20, visible: true, removed: false, parent: null, data: {}, children: [] }, props);
    if (type === 'FRAME') this.layoutMode ??= 'NONE';
    children.forEach((c) => this.appendChild(c));
  }
  get height() {
    if (this.layoutMode !== 'VERTICAL') return this.h;
    const shown = this.children.filter((c) => c.visible);
    return shown.reduce((sum, c) => sum + c.height, 0) + Math.max(0, shown.length - 1) * (this.gap ?? 0);
  }
  get absoluteTransform() {
    const up = this.parent && this.parent.type !== 'PAGE' ? this.parent.absoluteTransform : [[1, 0, 0], [0, 1, 0]];
    return [[1, 0, up[0][2] + this.x], [0, 1, up[1][2] + this.y]];
  }
  appendChild(c) { c.detach(); c.parent = this; this.children.push(c); }
  detach() { if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this); }
  remove() { this.detach(); this.parent = null; const kill = (n) => { n.removed = true; n.children.forEach(kill); }; kill(this); }
  findAllWithCriteria({ types, sharedPluginData }) {
    return this.children.flatMap((c) => [...(types.includes(c.type) && (!sharedPluginData || c.data[sharedPluginData.keys[0]]) ? [c] : []), ...c.findAllWithCriteria({ types, sharedPluginData })]);
  }
  getSharedPluginData(_, key) { return this.data[key] ?? ''; }
  setSharedPluginData(_, key, value) { if (value) this.data[key] = value; else delete this.data[key]; }
  clone() {
    const { id, parent, children, data, ...props } = this;
    const copy = new Node(this.type, { ...props, data: { ...data } }, children.map((c) => c.clone()));
    figma.currentPage.appendChild(copy);
    return copy;
  }
  getRangeAllFontNames() { return [{ family: 'Kanit', style: 'Light' }]; }
}
const text = (characters, props) => new Node('TEXT', { characters, fontSize: 12, hasMissingFont: false, ...props });
const row = (title, n, fontSize) => new Node('FRAME', { layoutMode: 'HORIZONTAL' }, [text(title, { fontSize }), text(String(n))]);
const line = () => new Node('LINE', { h: 0 });
const block = (x, y, rows) => new Node('FRAME', { layoutMode: 'VERTICAL', gap: 5, x, y }, rows);
const sheet = (i, number, children = []) => new Node('FRAME', { name: `p${i}`, x: i * 1300, width: 1190, h: 842 },
  [text(`Heading ${i}`, { y: 200 }), ...(number ? [text(number, { name: 'xx', x: 1131, y: 798 })] : []), ...children]);
const numberOf = (p) => p.children.find((c) => c.name === 'xx')?.characters ?? null;
const contents = (page) => page.children.flatMap((p) => p.findAllWithCriteria({ types: ['TEXT'] })).filter((t) => t.parent.layoutMode === 'HORIZONTAL').map((t) => t.characters);

let page, sheets;
beforeEach(() => {
  // Cover, contents, section A (project of two pages, project of one), section B (one project), closing page.
  const toc = [block(50, 100, [row('SECTION A', 3, 11), row('A one', 4, 12), row('A two', 6, 12)]), block(50, 300, [row('SECTION B', 7, 11), row('B one', 8, 12)])];
  sheets = [sheet(0), sheet(1, '02', toc), sheet(2, '03'), sheet(3, '04'), sheet(4, '05'), sheet(5, '06'), sheet(6, '07'), sheet(7, '08'), sheet(8)];
  page = new Node('PAGE', { name: 'Master', selection: [] }, [sheets[5], ...sheets.filter((_, i) => i !== 5)]);
  const pages = [page];
  globalThis.figma = {
    mixed: Symbol(), currentPage: page, commitUndo() {}, loadFontAsync: async () => {}, viewport: { scrollAndZoomIntoView() {} },
    createPage() { const p = new Node('PAGE', { selection: [] }); pages.push(p); return p; },
    setCurrentPageAsync: async (p) => { figma.currentPage = p; },
  };
});

test('links rows to pages by their numbers, whatever the layer order', () => {
  assert.equal(readBook(), null);
  assert.deepEqual(linkBook(), { code: 'linked', rows: 5, pages: 9 });
  const book = readBook();
  assert.deepEqual(book.entries.map((e) => [e.title, e.level, e.pages]), [['SECTION A', 0, 1], ['A one', 1, 2], ['A two', 1, 1], ['SECTION B', 0, 1], ['B one', 1, 1]]);
  assert.deepEqual([book.front, book.back, book.offset], [2, 1, 0]);
});

test('refuses to link when printed numbers do not match the page order', () => {
  sheets.slice(3, 8).forEach((s, i) => { s.children.find((c) => c.name === 'xx').characters = String(40 + i * 3); });
  assert.equal(linkBook().code, 'stale');
});

test('a client version keeps whole projects, drops empty sections and leaves the original alone', async () => {
  linkBook();
  const before = JSON.stringify([page.children.map(numberOf), contents(page)]);
  const off = [sheets[7].id];
  const plan = planBook(readBook(), new Set(off));
  const result = await createVersion('Client', off, () => {});
  assert.deepEqual([result.code, result.pages, result.problems], ['created', plan.total, []]);
  const made = figma.currentPage;
  assert.notEqual(made, page);
  assert.deepEqual(made.children.map(numberOf), [null, '02', '03', '04', '05', '06', null]);
  assert.deepEqual(contents(made), ['SECTION A', '3', 'A one', '4', 'A two', '6']);
  assert.equal(JSON.stringify([page.children.map(numberOf), contents(page)]), before);
  figma.currentPage = page;
  assert.deepEqual(readBook().versions, [{ name: 'Client', on: [sheets[2].id, sheets[3].id, sheets[5].id] }]);
});

test('dropping the first section renumbers the rest and moves its rows up', async () => {
  linkBook();
  await createVersion('Client', [sheets[3].id, sheets[5].id], () => {});
  const made = figma.currentPage;
  assert.deepEqual(made.children.map(numberOf), [null, '02', '03', '04', null]);
  assert.deepEqual(contents(made), ['SECTION B', '3', 'B one', '4']);
  assert.equal(made.children[1].children.find((c) => c.layoutMode === 'VERTICAL').y, 100);
  // The version can be read and cut down again.
  assert.deepEqual(readBook().entries.map((e) => e.title), ['SECTION B', 'B one']);
});

test('a dropped row takes its divider line with it', async () => {
  const kinds = (p) => p.children.find((c) => c.layoutMode === 'VERTICAL').children.map((c) => (c.type === 'LINE' ? '-' : c.children[0].characters));
  const list = sheets[1].children.find((c) => c.layoutMode === 'VERTICAL');
  const [head, one, two] = list.children;
  [head, line(), one, line(), two].forEach((c) => list.appendChild(c));
  linkBook();
  await createVersion('Without the last', [sheets[5].id], () => {});
  assert.deepEqual(kinds(figma.currentPage.children[1]), ['SECTION A', '-', 'A one']);
  figma.currentPage = page;
  await createVersion('Without the middle', [sheets[3].id], () => {});
  assert.deepEqual(kinds(figma.currentPage.children[1]), ['SECTION A', '-', 'A two']);
});

test('update numbers follows pages that were deleted and moved by hand', async () => {
  linkBook();
  sheets[5].remove();
  const copy = sheets[7].clone();
  copy.x = 7.5 * 1300;
  const result = await updateBook();
  assert.equal(result.removed, 1);
  assert.deepEqual(result.problems, [{ code: 'no-row', count: 1, detail: '8' }]);
  const sorted = [...page.children].sort((a, b) => a.x - b.x);
  assert.deepEqual(sorted.map(numberOf), [null, '02', '03', '04', '05', '06', '07', '08', null]);
  assert.deepEqual(contents(page), ['SECTION A', '3', 'A one', '4', 'SECTION B', '6', 'B one', '7']);
});

test('a missing font is reported instead of leaving a silent wrong number', async () => {
  linkBook();
  sheets[7].children.find((c) => c.name === 'xx').hasMissingFont = true;
  const result = await createVersion('Client', [sheets[5].id], () => {});
  assert.deepEqual(result.problems, [{ code: 'font', count: 1, detail: '07' }]);
});

test('reading order tolerates pages slightly out of line', () => {
  const at = (id, x, y) => ({ id, x, y, width: 100, height: 100 });
  const order = readingOrder([at('d', 0, 200), at('b', 150, 0), at('a', 0, 8), at('c', 300, 5)], (i) => i);
  assert.deepEqual(order.map((i) => i.id), ['a', 'b', 'c', 'd']);
});
