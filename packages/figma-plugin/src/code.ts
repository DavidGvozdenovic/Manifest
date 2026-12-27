import type { BuildOptions } from '@f2a/schema';
import { detectPaper, mmToPt, paperById, ptToMm, type PageMeasure } from './paper';
import { serializeSelection, type ExportFrame } from './serialize';
import { createVersion, linkBook, readBook, updateBook } from './book';
import { readingOrder, type BookNotice } from './book-plan';

figma.showUI(__html__, { width: 460, height: 720, themeColors: true });

const SETTINGS_KEY = 'manifest.settings';
const TRIMBOX = /^trim\s*box$/i;

type UIMessage =
  | { type: 'create-frame'; paper: string; landscape: boolean; bleed: number; size?: {w: number; h: number; name: string} }
  | { type: 'ready' }
  | { type: 'book-read' | 'book-link' | 'book-update' }
  | { type: 'book-create'; name: string; off: string[] }
  | { type: 'export-pdf'; press: boolean }
  | { type: 'export'; options: BuildOptions }
  | { type: 'save-settings'; settings: unknown }
  | { type: 'open-site'; url: string };

import { RELEASES, SITE } from './links';

function selectedFrames(): ExportFrame[] {
  return readingOrder(figma.currentPage.selection.filter(
    (n): n is ExportFrame => n.type === 'FRAME' || n.type === 'COMPONENT' || n.type === 'INSTANCE',
  ), (f) => f.absoluteBoundingBox);
}


function measureFrame(frame: ExportFrame): PageMeasure {
  const slice = frame.children.find((c) => c.type === 'SLICE' && TRIMBOX.test(c.name));
  const use = slice ?? null;
  const w = use ? use.width : frame.width;
  const h = use ? use.height : frame.height;
  const wMm = ptToMm(w);
  const hMm = ptToMm(h);
  const f = frame.absoluteBoundingBox;
  const t = use?.absoluteBoundingBox;
  const bleedMm = f && t ? [
    t.y - f.y, f.x + f.width - t.x - t.width,
    f.y + f.height - t.y - t.height, t.x - f.x,
  ].map(ptToMm) : null;
  return { id: frame.id, name: frame.name, wMm, hMm, bleedMm, fromTrim: !!use, paper: detectPaper(wMm, hMm)?.id ?? null };
}

function postSelection() {
  const frames = selectedFrames();
  figma.ui.postMessage({
    type: 'selection',
    count: frames.length,
    names: frames.slice(0, 5).map((f) => f.name),
    pages: frames.slice(0, 8).map(measureFrame),
  });
}

figma.on('selectionchange', postSelection);

/** The UI asks for the document only once its section is open, so other work stays fast. */
let bookOpen = false;
function postBook(notice: BookNotice | null) {
  let book = null;
  try { book = readBook(); } catch (e) { notice ??= { code: 'error', detail: e instanceof Error ? e.message : String(e) }; }
  figma.ui.postMessage({ type: 'book', book, notice });
}
let bookBusy = false;
figma.on('currentpagechange', () => { if (bookOpen && !bookBusy) postBook(null); });

let preparedFrames: ExportFrame[] = [];

figma.ui.onmessage = async (msg: UIMessage) => {
  if (msg.type === 'create-frame') {
    const p = msg.size ?? paperById(msg.paper);
    if (!p || !Number.isFinite(msg.bleed) || msg.bleed < 0 || msg.bleed > 100) return;
    if (![p.w,p.h].every(v => Number.isFinite(v) && mmToPt(v) >= 0.01 && mmToPt(v + 2*msg.bleed) <= 100000)) {
      figma.notify('Invalid frame dimensions'); return;
    }
    const previous = figma.currentPage.selection[0]?.absoluteBoundingBox;
    const w = mmToPt(msg.size ? p.w : msg.landscape ? Math.max(p.w,p.h) : Math.min(p.w,p.h));
    const h = mmToPt(msg.size ? p.h : msg.landscape ? Math.min(p.w,p.h) : Math.max(p.w,p.h));
    const b = mmToPt(msg.bleed);
    const frame = figma.createFrame();
    frame.name = msg.size?.name || msg.paper;
    frame.resize(w + 2 * b, h + 2 * b);
    frame.x = previous ? previous.x + previous.width + 60 : figma.viewport.center.x - frame.width / 2;
    frame.y = previous ? previous.y : figma.viewport.center.y - frame.height / 2;
    const trim = figma.createSlice();
    frame.appendChild(trim);
    trim.name = 'Trimbox';
    trim.resize(w, h);
    trim.x = trim.y = b;
    figma.currentPage.selection = [frame];
    figma.viewport.scrollAndZoomIntoView([frame]);
    postSelection();
    return;
  }
  if (msg.type === 'book-read' || msg.type === 'book-link' || msg.type === 'book-update' || msg.type === 'book-create') {
    if (bookBusy) return;
    bookOpen = bookBusy = true;
    let notice: BookNotice | null = null;
    try {
      if (msg.type === 'book-link') { notice = linkBook(); figma.commitUndo(); }
      else if (msg.type === 'book-update') notice = await updateBook();
      else if (msg.type === 'book-create') {
        notice = await createVersion(msg.name, msg.off, (done, total) => figma.ui.postMessage({ type: 'progress', phase: 'version', done, total }));
      }
    } catch (e) {
      notice = { code: 'error', detail: e instanceof Error ? e.message : String(e) };
    }
    bookBusy = false;
    postBook(notice);
    return;
  }
  if (msg.type === 'ready') {
    const stored = (await figma.clientStorage.getAsync(SETTINGS_KEY)) ?? null;
    figma.ui.postMessage({ type: 'settings', settings: stored });
    postSelection();
    return;
  }
  if (msg.type === 'open-site') {
    if (msg.url === SITE || msg.url === RELEASES) figma.openExternal(msg.url);
    return;
  }
  if (msg.type === 'save-settings') {
    await figma.clientStorage.setAsync(SETTINGS_KEY, msg.settings);
    postSelection();
    return;
  }
  if (msg.type !== 'export' && msg.type !== 'export-pdf') return;
  const frames = msg.type === 'export-pdf' ? preparedFrames : selectedFrames();
  if (!frames.length) {
    figma.ui.postMessage({ type: 'error', message: 'Select at least one frame.' });
    return;
  }
  try {
    const reportFrames = (done: number) => figma.ui.postMessage({
      type: 'progress', phase: msg.type === 'export-pdf' ? 'pages' : 'frames', done, total: frames.length,
    });
    reportFrames(0);
    if (msg.type === 'export-pdf') {
      const name = frames.length === 1 ? frames[0].name : figma.root.name;
      const pages = [];
      for (const frame of frames) {
        const bounds = frame.absoluteBoundingBox;
        const bleed = measureFrame(frame).bleedMm;
        const insets = bounds && bleed ? bleed.map((mm, i) =>
          mmToPt(mm) / (i % 2 ? bounds.width : bounds.height)) : null;
        if (insets && (!insets.every(v => Number.isFinite(v) && v >= -0.000001)
          || insets[0] + insets[2] >= 1 || insets[1] + insets[3] >= 1)) {
          throw new Error(`Invalid Trimbox: ${frame.name}`);
        }
        pages.push({ bytes: await frame.exportAsync({ format: 'PDF', useAbsoluteBounds: true, colorProfile: 'DOCUMENT' }),
          trimInsets: insets?.map(v => Math.max(0, v)) ?? null });
        reportFrames(pages.length);
      }
      figma.ui.postMessage({ type: 'pdf', name, pages, press: msg.press });
      return;
    }
    const { doc, assets } = await serializeSelection(frames, { ...msg.options, trimboxFromSlice: true }, reportFrames);
    preparedFrames = frames;
    figma.ui.postMessage({ type: 'payload', doc, assets });
  } catch (e) {
    figma.ui.postMessage({ type: 'error', message: e instanceof Error ? e.message : String(e) });
  }
};
