import { PDFDocument } from 'pdf-lib';

export interface FramePdf {
  bytes: Uint8Array;
  /** Insets as fractions of the exported bounds, top/right/bottom/left. */
  trimInsets: number[] | null;
}

export async function assemblePdf(frames: FramePdf[], onPage?: (completed: number) => void) {
  if (frames.length === 1 && !frames[0].trimInsets) return frames[0].bytes;
  const output = await PDFDocument.create();
  for (const frame of frames) {
    const source = await PDFDocument.load(frame.bytes);
    const [page] = await output.copyPages(source, [0]);
    output.addPage(page);
    if (frame.trimInsets) {
      const [top, right, bottom, left] = frame.trimInsets;
      const { x, y, width, height } = page.getMediaBox();
      page.setTrimBox(x + left * width, y + bottom * height,
        (1 - left - right) * width, (1 - top - bottom) * height);
      page.setBleedBox(x, y, width, height);
    }
    onPage?.(output.getPageCount());
  }
  return output.save();
}
