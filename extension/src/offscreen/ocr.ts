import { createWorker, type Worker } from "tesseract.js";
import type { Box } from "../shared/types";

/** OCR fallback (Tesseract.js, local files): only for <img>/<canvas> regions, since normal text is read from the DOM. */

export interface OcrWord {
  text: string;
  bbox: Box; // screenshot px
}

export interface OcrLine {
  text: string; // words joined by single spaces
  words: (OcrWord & { start: number; end: number })[]; // offsets into `text`
}

let worker: Worker | null = null;
let starting: Promise<void> | null = null;
const OCR_TIMEOUT_MS = 20_000;
const cache = new Map<string, OcrLine[] | "failed">(); // pixel hash -> lines (unchanged images are not re-read)

export function initOcr(base: string): Promise<void> {
  starting ??= (async () => {
    worker = await createWorker("eng", 1, {
      workerPath: `${base}tesseract/worker.min.js`,
      corePath: `${base}tesseract`,
      langPath: `${base}tesseract`,
      workerBlobURL: false, // blob: workers are blocked by the extension CSP
      cacheMethod: "none",
      gzip: true,
    });
  })();
  return starting;
}

/** Hash of every pixel (plus size) for the cache: two cards that differ only in a few digits must not share an entry. */
function fingerprint(c: OffscreenCanvas): string {
  const px = new Uint32Array(c.getContext("2d")!.getImageData(0, 0, c.width, c.height).data.buffer);
  let a = 0x811c9dc5, b = 0x9e3779b9;
  for (let i = 0; i < px.length; i++) {
    a = Math.imul(a ^ px[i], 0x01000193);
    b = Math.imul(b ^ px[i], 0x85ebca6b) ^ (b >>> 13);
  }
  return `${c.width}x${c.height}:${a >>> 0}:${b >>> 0}`;
}

function collectLines(blocks: any[] | null | undefined): any[] {
  const lines: any[] = [];
  for (const b of blocks ?? []) for (const p of b.paragraphs ?? []) lines.push(...(p.lines ?? []));
  return lines;
}

/**
 * Lines of text found inside each box (screenshot px). At most `budget` new images are read per call (OCR is slow); cached
 * ones are free. `unread`: boxes left over, which the caller must hide because nobody knows what they say.
 */
export async function ocrBoxes(shot: ImageBitmap, boxes: Box[], budget: number): Promise<{ lines: OcrLine[]; unread: Box[] }> {
  await initOcr(chrome.runtime.getURL(""));
  const out: OcrLine[] = [];
  const unread: Box[] = [];
  for (const [bx, by, bw, bh] of boxes) {
    const up = bh < 80 ? 2 : 1; // small text reads better enlarged
    const c = new OffscreenCanvas(Math.max(1, Math.round(bw * up)), Math.max(1, Math.round(bh * up)));
    c.getContext("2d")!.drawImage(shot, bx, by, bw, bh, 0, 0, c.width, c.height);
    const key = fingerprint(c);
    let lines = cache.get(key);
    if (lines === "failed") {
      unread.push([bx, by, bw, bh]);
      continue;
    }
    if (!lines) {
      if (budget-- <= 0) {
        unread.push([bx, by, bw, bh]);
        continue;
      }
      const blob = await c.convertToBlob({ type: "image/png" });
      let res: Awaited<ReturnType<Worker["recognize"]>>;
      try {
        await initOcr(chrome.runtime.getURL("")); // again: an earlier image may have crashed the reader
        res = await Promise.race([
          worker!.recognize(blob, {}, { blocks: true }),
          new Promise<never>((_, no) => setTimeout(() => no(new Error("timeout")), OCR_TIMEOUT_MS)),
        ]);
      } catch (e) {
        // Some images crash the WebAssembly reader, and a crashed reader never answers again: start a new one, and keep
        // this image hidden for good because nobody knows what it says.
        console.warn("[ocr] could not read an image", c.width, c.height, e);
        void worker?.terminate().catch(() => {});
        starting = null;
        cache.set(key, "failed");
        unread.push([bx, by, bw, bh]);
        continue;
      }
      lines = collectLines((res.data as any).blocks).flatMap((ln: any): OcrLine[] => {
        const words = (ln.words ?? []).filter((w: any) => w.text?.trim() && w.confidence > 30);
        if (!words.length) return [];
        let text = "";
        const placed = words.map((w: any) => {
          const start = text.length + (text ? 1 : 0);
          text += (text ? " " : "") + w.text.trim();
          return { text: w.text.trim(), start, end: text.length, bbox: [w.bbox.x0, w.bbox.y0, w.bbox.x1 - w.bbox.x0, w.bbox.y1 - w.bbox.y0] as Box };
        });
        return [{ text, words: placed }];
      });
      cache.set(key, lines);
      if (cache.size > 100) cache.delete(cache.keys().next().value!);
    }
    for (const ln of lines) {
      out.push({
        text: ln.text,
        words: ln.words.map((w) => ({ ...w, bbox: [bx + w.bbox[0] / up, by + w.bbox[1] / up, w.bbox[2] / up, w.bbox[3] / up] as Box })),
      });
    }
  }
  return { lines: out, unread };
}
