'use strict';

// Bundles the pages (src/web/client) with the Brightspace UI components into src/web/public/build.
// `npm run build`; add --watch to rebuild while you edit.

const path = require('node:path');
const { readFileSync, rmSync } = require('node:fs');
const esbuild = require('esbuild');

const root = path.join(__dirname, '..'), outdir = path.join(root, 'src/web/public/build');
// esbuild puts this module inside a function that is not async, where its top-level "await" is not
// allowed. The page waits for the language data itself instead (client/app.js).
const languageData = { name: 'language-data', setup: build => build.onLoad({ filter: /intl[\\/]lib[\\/]locale-data[\\/]current\.js$/ }, args => {
  const source = readFileSync(args.path, 'utf8'), contents = source.replace(/^await updateLocaleData\(\);\s*Object\.preventExtensions\(localeDataTarget\);/m, 'updateLocaleData().finally(() => Object.preventExtensions(localeDataTarget));');
  if (contents === source) throw new Error('@brightspace-ui/intl changed: check the language-data plugin in scripts/build-web.js.');
  return { contents };
}) };
const options = {
  entryPoints: { app: path.join(root, 'src/web/client/app.js') }, outdir, bundle: true, splitting: true, format: 'esm', target: 'es2024',
  minify: true, chunkNames: '[name]-[hash]', legalComments: 'linked', logLevel: 'info', plugins: [languageData],
};

(async () => {
  rmSync(outdir, { recursive: true, force: true });
  if (process.argv.includes('--watch')) return (await esbuild.context(options)).watch();
  await esbuild.build({ ...options, logLevel: 'warning' });
})().catch(() => process.exit(1));
