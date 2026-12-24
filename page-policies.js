/**
 * What a browser is allowed to do with the pages this server sends.
 *
 * Two policies, because there are two kinds of page.
 *
 * The application gets the ordinary one: load from here, talk to here, no
 * inline script, no eval, and nobody may frame it.
 *
 * The run frame is where a participant's code executes, and its policy is the
 * wall around that. `sandbox allow-scripts` gives it an origin of its own, so
 * it has no cookies, no storage and no standing with this server's API even if
 * it asks. `connect-src 'none'` keeps it off the network altogether, which is
 * the difference between running somebody's code and giving them a browser to
 * drive. It may load its own script, and scripts it is handed as blobs: the
 * program, and the Python runtime, which the application fetches and passes in
 * because a frame with no origin gets no HTTP cache and would otherwise
 * download thirteen megabytes on every run. The directive is in the header
 * rather than only on the <iframe>, so the page is sandboxed however it is
 * opened.
 *
 * Every Python run logs one refused `data:` script in the frame's console.
 * That is Pyodide asking what kind of worker it is in, and it copes with the
 * answer being no; allowing `data:` to quiet it would widen the policy for
 * nothing.
 *
 * Shared between both servers for the usual reason.
 */

const express = require('express');
const path = require('path');

const APP_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  // CodeMirror and the toast library position things with inline styles.
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "frame-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
].join('; ');

const FRAME_POLICY = [
  "default-src 'none'",
  "script-src 'self' blob: 'wasm-unsafe-eval'",
  'worker-src blob:',
  "connect-src 'none'",
  "frame-ancestors 'self'",
  'sandbox allow-scripts',
].join('; ');

const PYODIDE_DIR = path.dirname(require.resolve('pyodide'));

/**
 * The only files of the runtime a browser needs. Named, so the route serves
 * these five and cannot be talked into serving anything else from the package.
 */
const PYODIDE_FILES = new Set([
  'pyodide.mjs',
  'pyodide.asm.mjs',
  'pyodide.asm.wasm',
  'python_stdlib.zip',
  'pyodide-lock.json',
]);

/** Call before any route or static middleware, so every page gets a policy. */
function attach(app) {
  app.use((req, res, next) => {
    res.setHeader(
      'Content-Security-Policy',
      req.path === '/run-frame.html' ? FRAME_POLICY : APP_POLICY
    );
    next();
  });

  app.get('/vendor/pyodide/:file', (req, res) => {
    if (!PYODIDE_FILES.has(req.params.file)) {
      res.status(404).end();
      return;
    }
    // A week, because the version is pinned: these bytes change when
    // package.json does.
    res.sendFile(req.params.file, { root: PYODIDE_DIR, maxAge: '7d' });
  });
}

/**
 * The built page.
 *
 * Everything under /static has a hash of its contents in its name, so a
 * browser may keep it for good: a changed file is a different name. They
 * were sent with `max-age=0`, and every visit asked for all of them again.
 * index.html names them, has no hash of its own, and is asked for each time.
 *
 * One that is not there is a 404. The catch-all after this used to answer
 * with the page itself, as a 200: a script whose contents were HTML, which
 * is what a browser holding last week's page gets after a deploy.
 */
function serveBuild(app, dir) {
  app.use('/static', express.static(path.join(dir, 'static'), { immutable: true, maxAge: '1y' }));
  app.use('/static', (req, res) => res.status(404).end());
  app.use(express.static(dir));
}

module.exports = { attach, serveBuild };
