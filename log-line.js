/**
 * What an error says, as one line of a log.
 *
 * An error's message is not always this server's own words. A store's quotes
 * the reply it could not use, a parser's quotes what it was parsing, and
 * either can be something a browser sent. Written to a log as it comes, text
 * with a line break in it is a second log line that this server never wrote,
 * and one with a megabyte in it is a megabyte. So it is put on one line,
 * with nothing in it a terminal would act on, and cut to a length somebody
 * reads.
 */

const MOST = 200;

/**
 * @param {unknown} error an Error, or whatever was thrown in place of one
 * @returns {string}
 */
function said(error) {
  const message = typeof error?.message === 'string' ? error.message : String(error);
  // Control characters, and the two that end a line without being one.
  const plain = message.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim();
  return plain.length > MOST ? `${plain.slice(0, MOST)}…` : plain;
}

module.exports = { said, MOST };
