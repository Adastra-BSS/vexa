#!/usr/bin/env node
/** Bundle the call page, SDKs included, into dist/page.bundle.js. The page is served from memory by
 *  call-page.ts, so everything it runs has to be in this one file. */
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
await build({
  entryPoints: [path.join(here, 'src', 'page', 'main.ts')],
  outfile: path.join(here, 'dist', 'page.bundle.js'),
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'chrome120',
  minify: true,
  // The SDK's licence requires its notices to stay.
  legalComments: 'eof',
  define: { global: 'globalThis', 'process.env.NODE_ENV': '"production"' },
});
console.log('[acs-join] built dist/page.bundle.js');
