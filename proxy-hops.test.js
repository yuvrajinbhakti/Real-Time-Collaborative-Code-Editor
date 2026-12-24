/**
 * Whether the proxies trusted are the proxies there are: what is noticed,
 * what is said about it, and when a caller stops being taken for a visitor.
 *
 * Run with `npm run test:server`.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { proxyHops } = require('./proxy-hops');

const through = (forwarded) => ({ headers: forwarded === undefined ? {} : { 'x-forwarded-for': forwarded } });

function watching(trusted) {
  const said = [];
  return { said, ...proxyHops(trusted, (line) => said.push(line)) };
}

test('more proxies in front than are trusted is said, with the figure to set, and callers are then not visitors', () => {
  const { saw, callersAreVisitors, said } = watching(1);
  assert.equal(callersAreVisitors(), true, 'before anything has been seen');

  saw(through('203.0.113.7, 198.51.100.9, 192.0.2.44'));
  assert.equal(callersAreVisitors(), false);
  assert.equal(said.length, 1);
  assert.match(said[0], /carried 3 address\(es\), and 1 hop\(s\) are trusted/);
  assert.match(said[0], /set TRUST_PROXY=3/);
  assert.match(said[0], /sockets per caller is not applied/);

  // The same again, and one that somebody added to, say nothing new.
  saw(through('203.0.113.8, 198.51.100.9, 192.0.2.44'));
  saw(through('10.0.0.1, 203.0.113.8, 198.51.100.9, 192.0.2.44'));
  assert.equal(said.length, 1);
  for (const address of ['203.0.113', '198.51.100', '192.0.2']) assert.ok(!said.join('\n').includes(address), 'an address was said');
});

test('the fewest carried is what counts: one request that was added to does not stand for the rest', () => {
  const { saw, callersAreVisitors, said } = watching(1);
  saw(through('192.0.2.1, 203.0.113.7'));
  assert.equal(callersAreVisitors(), false);
  saw(through('203.0.113.7'));
  assert.equal(callersAreVisitors(), true);
  assert.equal(said.length, 2);
  assert.match(said[1], /carried 1 address\(es\), and 1 hop\(s\) are trusted.*They agree/);
});

test('more trusted than there are is said too, and a caller is still held to the limits', () => {
  const { saw, callersAreVisitors, said } = watching(3);
  saw(through('203.0.113.7'));
  assert.equal(callersAreVisitors(), true);
  assert.match(said[0], /a client can state its own address\. Set TRUST_PROXY=1/);
});

test('a request with no such header says nothing, and with no proxy trusted the header is nobody\'s word', () => {
  const behind = watching(1);
  behind.saw(through(undefined));
  assert.equal(behind.said.length, 0);
  assert.equal(behind.callersAreVisitors(), true);

  // Sent by a client to a server that trusts none: it does not get the limits lifted by it.
  const direct = watching(0);
  direct.saw(through('203.0.113.7, 198.51.100.9'));
  assert.equal(direct.callersAreVisitors(), true);
  assert.doesNotMatch(direct.said[0], /not applied/);
});
