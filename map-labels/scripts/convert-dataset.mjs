/**
 * Converts the playground's W3C AnnotationPages into Annotorious' internal
 * annotation format, re-chunked into files of a fixed number of annotations,
 * plus a manifest.json listing the chunks with annotation counts and sizes.
 *
 * Usage:
 *   npm run convert-dataset -- [--in playground/data] [--out playground/data-internal] [--chunk 10000]
 *
 * Parsing reuses the W3C adapter from @annotorious/core-image (built dist: run
 * `npm run build` in packages/annotorious-core-image first if it's missing).
 * The SVG selector parser needs DOMParser, which jsdom provides. Node must
 * run with `--conditions=browser`, otherwise Solid resolves to its server
 * build and throws on import (the npm script sets the flag).
 */
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('');
globalThis.DOMParser = window.DOMParser;
globalThis.XMLSerializer = window.XMLSerializer;

const { W3CImageFormat } = await import('@annotorious/core-image');

const { values: args } = parseArgs({
  options: {
    in: { type: 'string', default: 'playground/data' },
    out: { type: 'string', default: 'playground/data-internal' },
    chunk: { type: 'string', default: '10000' },
    // The pages carry no target.source. It's only used when serializing back to W3C.
    source: { type: 'string', default: 'https://www.davidrumsey.com/luna/servlet/iiif/RUMSEY~8~1~201922~3000980/info.json' }
  }
});

const inDir = resolve(args.in);
const outDir = resolve(args.out);
const chunkSize = Number.parseInt(args.chunk, 10);

if (!Number.isInteger(chunkSize) || chunkSize < 1)
  throw new Error(`Invalid --chunk: ${args.chunk}`);

const pageNumber = name => Number.parseInt(name.match(/\d+/)?.[0] ?? '0', 10);

const files = (await readdir(inDir))
  .filter(name => name.endsWith('.json'))
  .sort((a, b) => pageNumber(a) - pageNumber(b));

if (files.length === 0)
  throw new Error(`No JSON files in ${inDir}`);

const adapter = W3CImageFormat(args.source);

const annotations = [];
const errors = [];

let jsonTime = 0;
let parseTime = 0;

for (const file of files) {
  let t0 = performance.now();
  const page = JSON.parse(await readFile(join(inDir, file), 'utf8'));
  jsonTime += performance.now() - t0;

  const items = page.type === 'AnnotationPage' ? page.items : page;
  if (!Array.isArray(items))
    throw new Error(`${file}: not an AnnotationPage or array`);

  t0 = performance.now();
  for (const item of items) {
    const { parsed, error } = adapter.parse(item);
    if (parsed)
      annotations.push(parsed);
    else
      errors.push({ file, id: item.id, message: error?.message });
  }
  parseTime += performance.now() - t0;
}

// Duplicate IDs across pages would silently overwrite each other in the store
const ids = new Set(annotations.map(a => a.id));
if (ids.size !== annotations.length)
  console.warn(`Warning: ${annotations.length - ids.size} duplicate annotation IDs`);

// Replace previous output, but leave any other files in the folder alone
await mkdir(outDir, { recursive: true });
await Promise.all((await readdir(outDir))
  .filter(name => /^chunk-\d+\.json$/.test(name) || name === 'manifest.json')
  .map(name => rm(join(outDir, name))));

const chunks = Math.ceil(annotations.length / chunkSize);
const digits = String(chunks).length;

let bytes = 0;

const manifest = { total: annotations.length, chunks: [] };

for (let i = 0; i < chunks; i++) {
  const items = annotations.slice(i * chunkSize, (i + 1) * chunkSize);
  const json = JSON.stringify(items);
  const file = `chunk-${String(i + 1).padStart(digits, '0')}.json`;

  // Uncompressed size: lets a loader report progress from the bytes it has 
  // received, regardless of transfer encoding
  const size = Buffer.byteLength(json);
  bytes += size;

  manifest.chunks.push({ file, count: items.length, bytes: size });
  await writeFile(join(outDir, file), json);
}

await writeFile(join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2));

console.log([
  `Read ${files.length} pages from ${inDir}`,
  `  JSON.parse:   ${jsonTime.toFixed(0)} ms`,
  `  W3C parse:    ${parseTime.toFixed(0)} ms`,
  `Converted ${annotations.length.toLocaleString()} annotations (${errors.length} failed)`,
  `Wrote ${chunks} chunks of up to ${chunkSize.toLocaleString()} to ${outDir} (${(bytes / 1e6).toFixed(1)} MB)`
].join('\n'));

if (errors.length > 0) {
  console.warn('First failures:');
  errors.slice(0, 10).forEach(e => console.warn(`  ${e.file} ${e.id}: ${e.message}`));
  process.exitCode = 1;
}
