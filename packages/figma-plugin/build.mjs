import * as esbuild from 'esbuild';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';

const watch = process.argv.includes('--watch');

const codeOptions = {
  entryPoints: ['src/code.ts'],
  bundle: true,
  outfile: 'dist/code.js',
  target: 'es2017',
  format: 'iife',
  logLevel: 'info',
};

const uiOptions = {
  entryPoints: ['src/ui/main.tsx'],
  bundle: true,
  write: false,
  target: 'es2020',
  format: 'iife',
  jsx: 'automatic',
  loader: { '.png': 'dataurl', '.jsx': 'text' },
  minify: !watch,
  define: { 'process.env.NODE_ENV': watch ? '"development"' : '"production"' },
  logLevel: 'info',
};

async function writeUi(result) {
  const worker = await esbuild.build({ entryPoints: ['src/ui/press-worker.js'], bundle: true,
    write: false, minify: true, format: 'iife', define: { 'import.meta.url': 'self.location.href' } });
  const wasm = new URL('wghostscript.wasm', import.meta.resolve('@wasmedia/wghostscript/wasm'));
  const { version } = JSON.parse(await readFile(new URL('../package.json', wasm), 'utf8'));
  const embedded = {
    'press-worker': worker.outputFiles[0].text.replace(/<\/script/gi, '<\\/script'),
    'press-runtime': JSON.stringify({
      url: `https://cdn.jsdelivr.net/npm/@wasmedia/wghostscript@${version}/dist/wghostscript.wasm`,
      integrity: 'sha256-' + createHash('sha256').update(await readFile(wasm)).digest('base64'),
    }),
    'press-profile': gzipSync(await readFile('profiles/PSOcoated_v3.icc')).toString('base64'),
  };
  const resources = Object.entries(embedded).map(([id, data]) =>
    `<script type="application/octet-stream" id="${id}">${data}</script>`).join('');
  const js = result.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
  const css = await readFile('src/ui/style.css', 'utf8');
  await mkdir('dist', { recursive: true });
  await writeFile(
    'dist/ui.html',
    `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body><div id="root"></div>${resources}<script>${js}</script></body></html>`,
  );
}

if (watch) {
  const code = await esbuild.context(codeOptions);
  const ui = await esbuild.context({
    ...uiOptions,
    plugins: [{ name: 'inline-html', setup: (b) => b.onEnd((r) => r.outputFiles && writeUi(r)) }],
  });
  await Promise.all([code.watch(), ui.watch()]);
} else {
  await esbuild.build(codeOptions);
  await writeUi(await esbuild.build(uiOptions));
  const files = await Promise.all(['dist/code.js', 'dist/ui.html', 'manifest.json'].map(file => readFile(file)));
  const bytes = files.reduce((total, file) => total + file.length, 0);
  if (bytes > 15_000_000) throw new Error(`Figma plugin exceeds 15 MB: ${bytes} bytes`);
  console.log(`Figma plugin: ${bytes.toLocaleString('en-US')} bytes`);
}
