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

/** A year: from the first visit over https, a browser asks over nothing else. */
const HTTPS_ONLY = 'max-age=31536000';

const isApi = (req) => /^\/api(\/|$)/i.test(req.path);

/**
 * Call before any route or static middleware, so every answer gets these.
 *
 * Everything gets the application's policy here. The run frame's own is put
 * on by `serveBuild`, when that file is the one being sent: it used to be
 * chosen here by comparing the address, and `//run-frame.html` is the same
 * file at an address that did not compare equal. It was then served with the
 * application's policy, which has no sandbox in it.
 */
function attach(app) {
  // Which framework this is, is nobody's business but an attacker's.
  app.disable('x-powered-by');

  app.use((req, res, next) => {
    res.setHeader('Content-Security-Policy', APP_POLICY);
    // A file is what the server says it is, not what a browser guesses from its contents.
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // The address of an interview is the way into it, and goes to no other site.
    res.setHeader('Referrer-Policy', 'no-referrer');
    // `secure` is the proxy's word for it, and is believed only as far as `trust proxy` says.
    if (req.secure) res.setHeader('Strict-Transport-Security', HTTPS_ONLY);
    // Code, notes and recordings: kept by the server, and by nothing between it and the page.
    if (isApi(req)) res.setHeader('Cache-Control', 'no-store');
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
 * One that is not there is a 404. The catch-all used to answer with the page
 * itself, as a 200: a script whose contents were HTML, which is what a
 * browser holding last week's page gets after a deploy.
 *
 * So is any other file that is not there: see `namesAFile`.
 *
 * Call after every route: any other address is the page, which works out
 * for itself what is at it, and whatever went wrong on the way is answered
 * last of all.
 */
function serveBuild(app, dir) {
  app.use('/static', express.static(path.join(dir, 'static'), { immutable: true, maxAge: '1y' }));
  app.use('/static', (req, res) => res.status(404).end());
  app.use(express.static(dir, { setHeaders: wallInTheFrame }));
  app.get('*', (req, res) => {
    if (namesAFile(req.path)) res.status(404).end();
    else res.sendFile(path.join(dir, 'index.html'));
  });
  app.use(refuseQuietly);
}

/**
 * Whether an address is a file's and not a page's: it ends in a name with an
 * extension, or is under /.well-known, where every address is a file's.
 *
 * Whatever reads such an address is a program, and was being sent the page
 * as a 200. One that went looking for /llms.txt or /.well-known/ard.json
 * was told it had found it, and then that what it found was broken. No page
 * has an address like these: an interview's is a UUID.
 */
const namesAFile = (address) => /\.[^/]+\/*$/.test(address) || /^\/\.well-known(\/|$)/i.test(address);

const REFUSALS = { 404: 'There is nothing at this address.', 413: 'That request is too large.' };

/**
 * In place of Express's own way with an error nobody handled, which is to
 * print it. An error made out of a request quotes the request: a body that
 * would not parse is printed as far as the parser got, and an address that
 * would not decode is printed whole. So the kind of error is logged, for
 * the ones that are this server's fault, and never what it says.
 */
// Four arguments, used or not: that is how Express knows this one is for errors.
function refuseQuietly(error, req, res, next) {
  const status = Number.isInteger(error?.status) && error.status >= 400 && error.status < 600 ? error.status : 500;
  if (status >= 500) console.error(`[http] ${req.method} failed (${error?.name ?? 'unknown'})`);
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const message = status >= 500 ? 'Something went wrong.' : REFUSALS[status] ?? 'That request could not be read.';
  res.status(status).json({ success: false, message });
}

/**
 * By the file being sent, not by the address it was asked for at: there is
 * more than one way to spell an address, and on some disks more than one way
 * to spell a file.
 */
function wallInTheFrame(res, file) {
  if (path.basename(file).toLowerCase() === 'run-frame.html') {
    res.setHeader('Content-Security-Policy', FRAME_POLICY);
  }
}

module.exports = { attach, serveBuild };
