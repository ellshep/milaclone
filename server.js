'use strict';

const express = require('express');
const path = require('path');
const { DB_FILE } = require('./db');

const PORT = process.env.PORT || 4321;
const HOST = process.env.HOST || '0.0.0.0';

// Bundle the TipTap editor (public/js/editor.js + its npm deps) into
// public/vendor/editor.js. Cards import() it the first time a note is edited.
require('esbuild').buildSync({
  entryPoints: [path.join(__dirname, 'public/js/editor.js')],
  outfile: path.join(__dirname, 'public/vendor/editor.js'),
  bundle: true,
  format: 'esm',
  minify: true,
  logLevel: 'warning',
});
// The editor is the last boot bundle; the server does not need the build service anymore.
require('esbuild').stop();

const app = express();
// The generic handler can also reach public/uploads (e.g. via an encoded URL), so
// it applies the same upload safety headers to anything it resolves in there.
const routes = require('./routes');
app.use(routes);
// The service worker is re-checked on every launch so an update lands right away.
app.get('/sw.js', (req, res) => {
  res.set('Cache-Control', 'no-cache');
  res.sendFile(path.join(__dirname, 'public', 'sw.js'));
});
// The full-screen focus page at a clean URL, for an app-mode window on a second screen.
app.get('/focus', (req, res) => res.sendFile(path.join(__dirname, 'public', 'focus.html')));
app.use(express.static(path.join(__dirname, 'public'), { setHeaders: routes.setUploadHeaders }));

app.listen(PORT, HOST, () => {
  console.log(`\n  Canvas board running at http://${HOST}:${PORT}`);
  console.log(`  Data stored in ${DB_FILE}\n`);
});
