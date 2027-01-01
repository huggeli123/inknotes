// A minimal PDF writer: one JPEG image per page, nothing else.

const enc = new TextEncoder();

/** render(i) draws page i as a canvas. One at a time, as each takes 15 MB and Safari limits how much canvases may use. */
export async function pagesToPdf(pages, render) {
  const images = [];
  for (let i = 0; i < pages; i++) {
    const c = render(i);
    const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.92));
    images.push({ bytes: new Uint8Array(await blob.arrayBuffer()), w: c.width, h: c.height });
    c.width = c.height = 0;   // frees its memory now, not whenever Safari gets to it
  }

  const parts = [];
  let length = 0;
  const offsets = [];
  const add = chunk => {
    const bytes = typeof chunk === 'string' ? enc.encode(chunk) : chunk;
    parts.push(bytes);
    length += bytes.length;
  };
  const object = (num, ...chunks) => {
    offsets[num] = length;
    add(`${num} 0 obj\n`);
    chunks.forEach(add);
    add('\nendobj\n');
  };

  // Page size in points: A4 width, height matching the page's proportions.
  const W = 595.28;
  const n = images.length;
  add('%PDF-1.4\n%âãÏÓ\n');
  object(1, '<< /Type /Catalog /Pages 2 0 R >>');
  const kids = images.map((_, k) => `${3 + 3 * k} 0 R`).join(' ');
  object(2, `<< /Type /Pages /Kids [${kids}] /Count ${n} >>`);
  images.forEach((img, k) => {
    const page = 3 + 3 * k, content = page + 1, image = page + 2;
    const H = +(W * img.h / img.w).toFixed(2);
    object(page, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] ` +
      `/Resources << /XObject << /Im0 ${image} 0 R >> >> /Contents ${content} 0 R >>`);
    const draw = `q ${W} 0 0 ${H} 0 0 cm /Im0 Do Q`;
    object(content, `<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`);
    object(image, `<< /Type /XObject /Subtype /Image /Width ${img.w} /Height ${img.h} ` +
      `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${img.bytes.length} >>\nstream\n`,
      img.bytes, '\nendstream');
  });

  const xref = length;
  const count = 3 + 3 * n;
  let table = `xref\n0 ${count}\n0000000000 65535 f \n`;
  for (let i = 1; i < count; i++) table += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  add(table);
  add(`trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return new Blob(parts, { type: 'application/pdf' });
}
