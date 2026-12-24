/**
 * Whether the number of proxies this server was told to trust is the number
 * that are in front of it.
 *
 * Whose address a request is from is read off `X-Forwarded-For`, counting
 * back as many proxies as TRUST_PROXY says. Too few, and the address read is
 * a proxy's: everybody is a handful of callers, every limit counted per
 * caller is shared by all of them, and a limit on how much one caller may
 * hold at once is a limit on the whole site. Too many, and a client states
 * its own address. Either is quiet, and the first was how this ran where it
 * is deployed: seventeen requests from one machine were counted under three
 * callers, none of them that machine.
 *
 * The process cannot know the right figure, but it can see the wrong one. A
 * client can add addresses to the header and cannot take any away, so the
 * fewest any request has carried is what an honest one carries, which is the
 * number of proxies. That is compared with what is trusted, and said in the
 * log each time it comes down. The counts and nothing else: the addresses
 * are the visitors'.
 *
 * A request with no such header says nothing here. The host's own health
 * check is one, and comes round the proxies.
 */

/**
 * @param {number} trusted how many proxies the app was told to trust
 * @param {(line: string) => void} [say] where what is noticed is written
 */
function proxyHops(trusted, say = console.warn) {
  let fewest = Infinity;

  /** Take note of a request, or of a socket's handshake. */
  function saw(req) {
    const forwarded = req.headers['x-forwarded-for'];
    if (forwarded === undefined) return;
    const carried = String(forwarded).split(',').filter((each) => each.trim()).length;
    if (carried >= fewest) return;
    fewest = carried;

    const counted = `X-Forwarded-For carried ${carried} address(es), and ${trusted} hop(s) are trusted (TRUST_PROXY).`;
    if (carried > trusted && trusted > 0) {
      say(
        `⚠️  ${counted} The address read off it is a proxy's, so every limit counted per caller is counted per proxy, ` +
          `and the limit on sockets per caller is not applied. If ${carried} is how many proxies are in front, set TRUST_PROXY=${carried}.`
      );
    } else if (carried < trusted) {
      say(`⚠️  ${counted} More are trusted than are in front, so a client can state its own address. Set TRUST_PROXY=${carried}.`);
    } else {
      say(`🧭 ${counted}${carried === trusted ? ' They agree.' : ''}`);
    }
  }

  /**
   * False while every request so far has come through more proxies than are
   * trusted, which is when a caller is a proxy and not a visitor.
   *
   * With none trusted the address is the one the connection came from, which
   * is nobody's to state: the header is then only what a client chose to
   * send, and says nothing.
   */
  const callersAreVisitors = () => trusted === 0 || fewest === Infinity || fewest <= trusted;

  return { saw, callersAreVisitors };
}

module.exports = { proxyHops };
