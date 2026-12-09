import {
  cpSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename } from 'node:path';
import * as esbuild from 'esbuild';

rmSync('dist', { recursive: true, force: true });
mkdirSync('dist', { recursive: true });

// Static assets that don't need hashing: favicon (stable icon), styles.css
// (not part of the JS graph; see note below about CSS cache-busting).
cpSync('app/favicon.svg', 'dist/favicon.svg');
cpSync('app/styles.css', 'dist/styles.css');

// Bundle the whole module graph into ONE content-hashed file so returning
// visitors never run stale code after a deploy: every rebuild changes the
// hash, hence the filename, hence the URL.
const result = await esbuild.build({
  entryPoints: ['app/js/ui.js'],
  bundle: true,
  format: 'esm',
  minify: true,
  outbase: 'app/js',
  outdir: 'dist/js',
  entryNames: 'ui.[hash]',
  write: true,
  metafile: true,
});

const emitted = Object.keys(result.metafile.outputs).filter((f) =>
  f.startsWith('dist/js/'),
);
if (emitted.length !== 1) {
  throw new Error(`expected exactly one bundle output, got: ${emitted}`);
}
const bundleName = basename(emitted[0]); // e.g. ui.4Fq3k9x2.js

// Rewrite the HTML's module import to the hashed filename. Fail loudly if
// the expected reference isn't found — silent drift here means a blank page.
const htmlPath = 'app/index.html';
const html = readFileSync(htmlPath, 'utf8');
const needle = `'./js/ui.js'`;
if (!html.includes(needle)) {
  throw new Error(`${htmlPath}: expected import of ${needle} not found`);
}
writeFileSync(
  'dist/index.html',
  html.replace(needle, `'./js/${bundleName}'`),
);

console.log(`built dist/index.html → ./js/${bundleName}`);