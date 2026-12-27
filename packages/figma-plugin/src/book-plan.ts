/** Page arithmetic shared by the plugin and its UI. No Figma calls here. */
export interface BookEntry {
  /** Key of the page this table of contents row leads to. */
  key: string;
  title: string;
  /** 0 is the top level; a deeper row belongs to the nearest higher row above it. */
  level: number;
  /** The page itself and the pages after it, up to the next row. */
  pages: number;
}

export interface BookVersion { name: string; on: string[] }

export interface BookState {
  entries: BookEntry[];
  /** Pages before the first row, such as the cover and the table of contents. Always kept. */
  front: number;
  /** Closing pages without a page number, such as "Thank you". Always kept. */
  back: number;
  /** Printed number minus position, for books that do not count the cover. */
  offset: number;
  versions: BookVersion[];
}

export type BookNotice =
  | { code: 'linked'; rows: number; pages: number }
  | { code: 'no-toc' | 'stale' | 'empty' | 'error'; detail?: string }
  | { code: 'created'; name: string; pages: number; problems: BookProblem[] }
  | { code: 'updated'; changed: number; removed: number; problems: BookProblem[] };

export interface BookProblem { code: 'font' | 'no-row' | 'order'; count: number; detail: string }

/** Rows under entry i. */
export function childrenOf(entries: readonly BookEntry[], i: number): number[] {
  const out: number[] = [];
  for (let k = i + 1; k < entries.length && entries[k].level > entries[i].level; k++) out.push(k);
  return out;
}

export const isLeaf = (entries: readonly BookEntry[], i: number) => !(entries[i + 1]?.level > entries[i].level);

/** A project stays unless it is switched off; a heading stays while something under it stays. */
export function keptEntries(entries: readonly BookEntry[], off: ReadonlySet<string>): boolean[] {
  const leaf = entries.map((e, i) => isLeaf(entries, i) && !off.has(e.key));
  return entries.map((_, i) => leaf[i] || childrenOf(entries, i).some((k) => leaf[k]));
}

/** Printed page number for every kept row (null when dropped), and the page count. */
export function planBook(book: Pick<BookState, 'entries' | 'front' | 'back' | 'offset'>, off: ReadonlySet<string>) {
  const kept = keptEntries(book.entries, off);
  let position = book.front + 1;
  const numbers = book.entries.map((e, i) => {
    if (!kept[i]) return null;
    const n = position + book.offset;
    position += e.pages;
    return n;
  });
  return { kept, numbers, total: position - 1 + book.back };
}

interface Box { x: number; y: number; width: number; height: number }

/** Left to right, then down. Pages that are only slightly out of line still count as one row. */
export function readingOrder<T>(items: readonly T[], box: (item: T) => Box | null): T[] {
  const all = items.map((item) => ({ item, b: box(item) ?? { x: 0, y: 0, width: 0, height: 0 } })).sort((a, b) => a.b.y - b.b.y);
  const rows: (typeof all)[] = [];
  for (const one of all) {
    const row = rows[rows.length - 1];
    if (row && one.b.y - row[0].b.y < Math.min(one.b.height, row[0].b.height) / 2) row.push(one);
    else rows.push([one]);
  }
  return rows.flatMap((row) => row.sort((a, b) => a.b.x - b.b.x).map((r) => r.item));
}
