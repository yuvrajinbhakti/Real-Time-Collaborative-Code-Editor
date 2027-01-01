/**
 * The step after the build that puts the page's styles in the page.
 *
 * Run with `npm run test:server`. A directory made here stands in for the
 * build, so this needs no build to have been made.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { inlineStyles } = require('./inline-styles');

const LINK = '<link href="/static/css/main.0a1b2c3d.css" rel="stylesheet">';

/** A build with this page and this stylesheet in it. */
function built(t, html, css) {
  const build = mkdtempSync(path.join(os.tmpdir(), 'build-'));
  mkdirSync(path.join(build, 'static', 'css'), { recursive: true });
  writeFileSync(path.join(build, 'index.html'), html);
  writeFileSync(path.join(build, 'static', 'css', 'main.0a1b2c3d.css'), css);
  t.after(() => rmSync(build, { recursive: true, force: true }));
  return { build, page: () => readFileSync(path.join(build, 'index.html'), 'utf8') };
}

test('the stylesheet the page links to is put in the page, as it is written, and the rest of the page is left alone', (t) => {
  // What a replacement would take for an instruction, and the note a build with source maps leaves at the end.
  const css = 'a::after{content:"$& $1 $$"}.b{background:url(/static/media/x.png)}';
  const { build, page } = built(t, `<!doctype html><head><script defer="defer" src="/static/js/main.js"></script>${LINK}</head><body><div id="root"></div></body>`, `${css}\n/*# sourceMappingURL=main.0a1b2c3d.css.map*/`);

  assert.deepEqual(inlineStyles(build), { address: '/static/css/main.0a1b2c3d.css', bytes: css.length });
  assert.equal(page(), `<!doctype html><head><script defer="defer" src="/static/js/main.js"></script><style>${css}</style></head><body><div id="root"></div></body>`);

  // Done once. Asked again there is no link left, and that is said, not passed over.
  assert.throws(() => inlineStyles(build), /found 0/);
});

test('a page or a stylesheet that is not as expected stops the build, and the page is left as it was', (t) => {
  const unlinked = built(t, '<!doctype html><head></head>', 'a{}');
  assert.throws(() => inlineStyles(unlinked.build), /found 0/);

  const twice = built(t, `<head>${LINK}${LINK}</head>`, 'a{}');
  assert.throws(() => inlineStyles(twice.build), /found 2/);

  for (const css of ['a::after{content:"</style><script>"}', 'a::after{content:"</STYLE"}', 'a{background:url(../media/x.png)}', 'a{background:url("x.png")}', "a{background:url( 'https://elsewhere.example/x.png')}"]) {
    const { build, page } = built(t, `<head>${LINK}</head>`, css);
    assert.throws(() => inlineStyles(build), /has "<\/style" in it|relative to its own/, css);
    assert.equal(page(), `<head>${LINK}</head>`, css);
  }

  // What is not an address relative to the stylesheet is let through.
  const fine = built(t, `<head>${LINK}</head>`, 'a{background:url(data:image/png;base64,AAAA)}b{fill:url(#shade)}c{background:url("/static/media/x.png")}');
  assert.equal(inlineStyles(fine.build).address, '/static/css/main.0a1b2c3d.css');
});
