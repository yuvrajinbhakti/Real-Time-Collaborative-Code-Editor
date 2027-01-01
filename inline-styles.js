/**
 * Puts the page's stylesheet inside the page. Run after the build.
 *
 * The build leaves it as a file of its own that the page links to, and a
 * browser draws nothing until a linked stylesheet is back: a second request,
 * there and back, before the first paint. It is six kilobytes on the wire,
 * so it goes in the page it would otherwise hold up.
 *
 * Only the first stylesheet, the one the page links to. The room's is
 * fetched with the room, by script, and holds nothing up.
 *
 * The server's policy for the page already allows styles written in it
 * (`style-src 'unsafe-inline'` in page-policies.js), which the editor needs.
 *
 * Here, beside the server, and not in scripts/: the image is built without
 * that directory (.dockerignore), and the build cannot do without this.
 */
const fs = require('node:fs');
const path = require('node:path');

const LINK = /<link href="(\/static\/css\/main\.[0-9a-f]+\.css)" rel="stylesheet">/g;

/**
 * @param {string} build  the directory the build was written to
 * @returns {{address: string, bytes: number}} the stylesheet that was put in the page
 * @throws if the page is not as the build leaves it, or the styles would
 *   mean something else once they are in it. A page quietly left as it was
 *   is how this would stop working with nobody noticing.
 */
function inlineStyles(build) {
  const page = path.join(build, 'index.html');
  const html = fs.readFileSync(page, 'utf8');
  const links = [...html.matchAll(LINK)];
  if (links.length !== 1) throw new Error(`expected index.html to link to one stylesheet, and found ${links.length}.`);

  const [link, address] = links[0];
  const css = fs.readFileSync(path.join(build, address), 'utf8').replace(/\s*\/\*# sourceMappingURL=[^*]*\*\/\s*$/, '');
  // The first would end the styles early. The second is an address read
  // from the stylesheet's own, which is no longer where it is read from.
  if (/<\/style/i.test(css)) throw new Error(`${address} has "</style" in it.`);
  if (/url\(\s*(?!["']?(?:\/|data:|#))/i.test(css)) throw new Error(`${address} names a file by an address relative to its own.`);

  // A function, so that a `$` in the styles is a `$`.
  fs.writeFileSync(page, html.replace(link, () => `<style>${css}</style>`));
  return { address, bytes: Buffer.byteLength(css) };
}

if (require.main === module) {
  try {
    const { address, bytes } = inlineStyles(path.join(__dirname, 'build'));
    console.log(`The page's styles are in the page: ${address}, ${(bytes / 1024).toFixed(1)} kB.`);
  } catch (error) {
    console.error(`inline-styles.js: ${error.message}`);
    process.exit(1);
  }
}

module.exports = { inlineStyles };
