import { cpSync, mkdirSync, rmSync } from 'node:fs';
import * as esbuild from 'esbuild';

rmSync('dist', { recursive: true, force: true });
mkdirSync('dist', { recursive: true });

// Static assets from app/ (index.html, styles.css, favicon.svg)
cpSync('app/index.html', 'dist/index.html');
cpSync('app/styles.css', 'dist/styles.css');
cpSync('app/favicon.svg', 'dist/favicon.svg');

await esbuild.build({
  entryPoints: ['app/js/ui.js'],
  bundle: true,
  format: 'esm',
  minify: true,
  outbase: 'app/js',
  outdir: 'dist/js',
});