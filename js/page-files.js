// What the sync server gets for a page: its picture, and its ink as a backup.
// Encoding a picture takes long enough to hold up the Pencil, so page-worker.js
// does it in the background. Where that doesn't work it's done here instead.

import { PAGE_W, PAGE_H, pageTop, paintPage, packStrokes, unpackStrokes } from './ink.js';

const GIVE_UP_MS = 20000;
let worker = null, workerFailed = false, lastJob = 0;
const waiting = new Map();   // job number → {resolve, reject}

/**
 * strokes: those on the page. own: those to back up with it, each as true or false.
 * texts: a picture of the page's text (see renderPageTexts), or null. Returns {png, ink}: two blobs.
 */
export async function pageFiles({ strokes, own, paper, index, scale, texts }) {
  const job = { strokes: packStrokes(strokes), own, paper, index, scale };
  if (!workerFailed) {
    try {
      return await inWorker({ ...job, texts: texts && await createImageBitmap(texts) });
    } catch (err) {
      console.warn('page worker', err);
      dropWorker(err);
    }
  }
  return makePageFiles({ ...job, texts });
}

function inWorker(job) {
  if (!worker) {
    worker = new Worker(new URL('./page-worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = ({ data: { id, files, error } }) => {
      const w = waiting.get(id);
      if (files) w?.resolve(files); else w?.reject(new Error(error));
    };
    worker.onerror = e => dropWorker(new Error(e.message || 'it did not start'));
  }
  const id = ++lastJob;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no answer')), GIVE_UP_MS);
    const settle = done => value => { clearTimeout(timer); waiting.delete(id); done(value); };
    waiting.set(id, { resolve: settle(resolve), reject: settle(reject) });
    worker.postMessage({ id, job }, job.texts ? [job.texts] : []);
  });
}

function dropWorker(err) {
  workerFailed = true;
  worker?.terminate();
  worker = null;
  for (const w of [...waiting.values()]) w.reject(err);
}

/** The work itself, in the worker or on the page. */
export async function makePageFiles({ strokes, own, paper, index, scale, texts }) {
  const w = Math.round(PAGE_W * scale), h = Math.round(PAGE_H * scale);
  const canvas = globalThis.document ? Object.assign(document.createElement('canvas'), { width: w, height: h }) : new OffscreenCanvas(w, h);
  paintPage(canvas.getContext('2d'), { strokes: unpackStrokes(strokes), paper, index, scale },
    ctx => { if (texts) ctx.drawImage(texts, 0, pageTop(index), PAGE_W, PAGE_H); });
  const png = await (canvas.convertToBlob ? canvas.convertToBlob({ type: 'image/png' }) : new Promise(r => canvas.toBlob(r, 'image/png')));
  canvas.width = canvas.height = 0;   // frees its memory now, not whenever Safari gets to it
  return { png, ink: await gzip(JSON.stringify(strokes.filter((_, i) => own[i]))) };
}

async function gzip(text) {
  if (!globalThis.CompressionStream) return new Blob([text]);
  return new Response(new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'))).blob();
}
