/**
 * Whose allowance a request comes out of, from the address it came from.
 *
 * An IPv4 address is one caller. An IPv6 address is not: a home or a phone is
 * handed a whole /64, eighteen million million million addresses, and a
 * program can use a different one for every request. Counted by the full
 * address, a limit of 120 an hour was no limit at all to anybody on IPv6.
 * Counted by the /64, it is one caller again.
 *
 * Shared between both servers' limits, and the count of sockets.
 */

const net = require('net');

/** What stands for an address that is not one. All of them share an allowance. */
const UNKNOWN = 'unknown';

/**
 * @param {unknown} address as Express or a socket gives it
 * @returns {string} the IPv4 address, the IPv6 /64 it is in, or `unknown`
 */
function addressKey(address) {
  if (typeof address !== 'string') return UNKNOWN;
  // An interface name after a `%`, and an IPv4 address written as an IPv6 one.
  const plain = address.split('%')[0].replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '');
  if (net.isIPv4(plain)) return plain;
  if (!net.isIPv6(plain)) return UNKNOWN;

  const [head, tail] = plain.split('::');
  const leading = head ? head.split(':') : [];
  if (tail === undefined) return network(leading);
  const trailing = tail ? tail.split(':') : [];
  // A dotted quad at the end stands for two groups.
  const written = leading.length + trailing.length + (tail.includes('.') ? 1 : 0);
  return network([...leading, ...Array(8 - written).fill('0'), ...trailing]);
}

/** The first four groups, each written one way: `2001:db8:0:1::/64`. */
const network = (groups) => `${groups.slice(0, 4).map((group) => parseInt(group, 16).toString(16)).join(':')}::/64`;

/** The key a rate limit counts a request under: its caller's. */
const callerKey = (req) => addressKey(req.ip);

module.exports = { addressKey, callerKey, UNKNOWN };
